#!/usr/bin/env python3
"""Capture one live X2D or X1C keyframe over LAN Only Liveview using Studio’s printer CA."""

import base64
import hashlib
import ipaddress
import json
import os
import re
import secrets
import socket
import ssl
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import parse_http_list, parse_keqv_list

CA = "/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer"


def camera_context(ip, serial):
    # The camera omits the issuer chain. Pin the same printer's verified MQTT leaf.
    # Python 3.13+ default contexts require keyUsage, absent on the legacy X1C
    # issuer. Keep CERT_REQUIRED and trust only Studio's printer CA bundle.
    ca = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ca.load_verify_locations(cafile=CA)
    ca.check_hostname = False
    with (
        socket.create_connection((ip, 8883), timeout=3) as tcp,
        ca.wrap_socket(tcp, server_hostname=serial) as tls,
    ):
        if (("commonName", serial),) not in tls.getpeercert()["subject"]:
            raise ValueError("Wrong printer")
        leaf = tls.getpeercert(True)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    context.load_verify_locations(cadata=leaf)
    return context, leaf


def authenticate(challenge, code, method, uri):
    if challenge.lower().startswith("basic "):
        return "Basic " + base64.b64encode(("bblp:" + code).encode()).decode()
    if not challenge.lower().startswith("digest "):
        raise ValueError("Unsupported authentication")
    fields = parse_keqv_list(parse_http_list(challenge[7:]))
    nonce, realm = fields["nonce"], fields["realm"]
    if fields.get("algorithm", "MD5").upper() != "MD5":
        raise ValueError("Unsupported digest")

    def md5(text):
        return hashlib.md5(text.encode(), usedforsecurity=False).hexdigest()

    prefix = f'Digest username="bblp", realm="{realm}", nonce="{nonce}", uri="{uri}"'
    salt = nonce
    if "qop" in fields:
        if fields["qop"] != "auth":
            raise ValueError("Unsupported qop")
        cnonce = secrets.token_hex(12)
        salt += f":00000001:{cnonce}:auth"
        prefix += f', qop=auth, nc=00000001, cnonce="{cnonce}"'
    digest = md5(md5(f"bblp:{realm}:{code}") + ":" + salt + ":" + md5(method + ":" + uri))
    return prefix + f', response="{digest}"'


def unpack(payload, fragmented):
    if not payload:
        raise ValueError("Empty packet")
    kind = payload[0] & 31
    if fragmented and (kind != 28 or len(payload) < 2 or payload[1] & 128):
        raise ValueError("Interrupted frame")
    if 1 <= kind <= 23:
        yield payload
    elif kind == 24:
        pos = 1
        while pos + 2 <= len(payload):
            size = int.from_bytes(payload[pos : pos + 2], "big")
            pos += 2
            if not size or pos + size > len(payload):
                raise ValueError("Invalid aggregation")
            yield payload[pos : pos + size]
            pos += size
    elif kind == 28:
        if len(payload) < 3:
            raise ValueError("Truncated fragment")
        if payload[1] & 128:
            fragmented.clear()
            fragmented.append((payload[0] & 224) | (payload[1] & 31))
        if fragmented:
            fragmented.extend(payload[2:])
            if len(fragmented) > 5_000_000:
                raise ValueError("Oversize fragment")
            if payload[1] & 64:
                yield bytes(fragmented)
                fragmented.clear()


def decode(stream, sdp, deadline):
    have_key = False
    expected = None
    fragment, unit = bytearray(), bytearray()
    params = re.search(r"sprop-parameter-sets=([^;\s]+)", sdp)
    start = b"\0\0\0\1"
    if params:
        for value in params[1].split(","):
            unit.extend(start + base64.b64decode(value))
    while time.monotonic() < deadline:
        header = stream.read(4)
        if len(header) != 4 or header[0] != 36:
            raise ValueError("Missing interleaved packet")
        length = int.from_bytes(header[2:4], "big")
        packet = stream.read(length)
        if len(packet) != length:
            raise ValueError("Truncated packet")
        if header[1] != 0:
            continue
        if len(packet) < 12 or packet[0] >> 6 != 2:
            raise ValueError("Invalid RTP")
        seq = int.from_bytes(packet[2:4], "big")
        if expected is not None and seq != expected:
            raise ValueError("Interrupted stream")
        expected = (seq + 1) & 65535
        offset = 12 + 4 * (packet[0] & 15)
        if packet[0] & 16:
            offset += 4 + 4 * int.from_bytes(packet[offset + 2 : offset + 4], "big")
        end = -packet[-1] if packet[0] & 32 else None
        for nal in unpack(packet[offset:end], fragment):
            kind = nal[0] & 31
            if kind == 5:
                have_key = True
            if have_key or kind in (7, 8):
                unit.extend(start + nal)
        if len(unit) > 8_000_000:
            raise ValueError("Oversize frame")
        if packet[1] & 128 and fragment:
            raise ValueError("Incomplete frame")
        if packet[1] & 128 and have_key:
            # Only compressed video crosses the pipe. No camera URL or password in argv.
            result = subprocess.run(
                [
                    "ffmpeg",
                    "-loglevel",
                    "error",
                    "-f",
                    "h264",
                    "-i",
                    "pipe:0",
                    "-frames:v",
                    "1",
                    "-q:v",
                    "3",
                    "-f",
                    "image2pipe",
                    "-vcodec",
                    "mjpeg",
                    "pipe:1",
                ],
                input=unit,
                capture_output=True,
                timeout=3,
                check=True,
            )
            jpeg = result.stdout
            if not jpeg.startswith(b"\xff\xd8") or not jpeg.endswith(b"\xff\xd9"):
                raise ValueError("Invalid frame")
            return jpeg
    raise TimeoutError()


def read_status(stream):
    # The X2D can send interleaved RTCP before the PLAY response.
    for _ in range(64):
        first = stream.read(1)
        if first == b"$":
            header = stream.read(3)
            length = int.from_bytes(header[1:], "big")
            if len(header) != 3 or len(stream.read(length)) != length:
                raise ValueError("Truncated interleaved packet")
            continue
        fields = (first + stream.readline(2048)).split()
        if len(fields) < 2 or fields[0] != b"RTSP/1.0" or not fields[1].isdigit():
            raise ValueError("Invalid RTSP response")
        return fields[1]
    raise ValueError("Missing RTSP response")


def snapshot(ip, serial, code):
    context, leaf = camera_context(ip, serial)
    uri = f"rtsps://{ip}:322/streaming/live/1"
    with (
        socket.create_connection((ip, 322), timeout=4) as tcp,
        context.wrap_socket(tcp, server_hostname=ip) as tls,
        tls.makefile("rb") as stream,
    ):
        if tls.getpeercert(True) != leaf:
            raise ValueError("Camera certificate mismatch")
        seq, challenge = 0, None

        def request(method, target, extra):
            nonlocal seq, challenge
            for _ in range(2):
                seq += 1
                headers = [f"{method} {target} RTSP/1.0", f"CSeq: {seq}", extra]
                if challenge:
                    headers.append(
                        "Authorization: " + authenticate(challenge, code, method, target)
                    )
                tls.sendall(("\r\n".join(headers) + "\r\n\r\n").encode())
                status = read_status(stream)
                reply = {}
                for _ in range(64):
                    line = stream.readline(8192).decode().strip()
                    if not line:
                        break
                    key, val = line.split(":", 1)
                    reply[key.lower()] = val.strip()
                length = int(reply.get("content-length", 0))
                if not 0 <= length <= 65536:
                    raise ValueError("Invalid length")
                body = stream.read(length).decode()
                if status == b"200":
                    return reply, body
                if status != b"401":
                    break
                challenge = reply["www-authenticate"]
            raise ValueError("Stream refused")

        _, sdp = request("DESCRIBE", uri, "Accept: application/sdp")
        video = sdp.split("m=video ", 1)[1].split("\nm=", 1)[0]
        if "H264" not in video.upper():
            raise ValueError("Expected H264")
        track = re.search(r"a=control:([^\s]+)", video)[1]
        target = track if track.startswith("rtsps://") else uri.rstrip("/") + "/" + track
        if not target.startswith(f"rtsps://{ip}:322/"):
            raise ValueError("Unexpected stream host")
        headers, _ = request("SETUP", target, "Transport: RTP/AVP/TCP;unicast;interleaved=0-1")
        session = headers["session"].split(";")[0]
        request("PLAY", uri, "Session: " + session)
        try:
            return decode(stream, video, time.monotonic() + 6)
        finally:
            # Release our viewer slot before closing. Other interleaved video may
            # still be arriving, so don't wait for a text reply on this socket.
            headers = ["TEARDOWN " + uri + " RTSP/1.0", f"CSeq: {seq + 1}", "Session: " + session]
            if challenge:
                headers.append("Authorization: " + authenticate(challenge, code, "TEARDOWN", uri))
            try:
                tls.sendall(("\r\n".join(headers) + "\r\n\r\n").encode())
            except OSError:
                pass


def capture(studio):
    ip = ipaddress.IPv4Address(os.environ["BAMBU_CAMERA_HOST"])
    if not any(
        ip in ipaddress.ip_network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
    ):
        raise ValueError("Expected a private printer IP")
    serial = os.environ["BAMBU_CAMERA_EXPECTED_SERIAL"]
    config = json.loads((studio / "BambuStudio.conf").read_text())
    if not serial or config["app"]["user_last_selected_machine"] != serial:
        raise ValueError("Wrong printer")
    code = config["access_code"][serial]
    if not code:
        raise ValueError("Missing access code")
    return snapshot(str(ip), serial, code)


if __name__ == "__main__":
    try:
        frame = capture(Path.home() / "Library/Application Support/BambuStudio")
        fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as out:
            out.write(frame)
    except (
        OSError,
        ValueError,
        TypeError,
        LookupError,
        AttributeError,
        subprocess.SubprocessError,
    ):
        sys.exit(
            "No live frame. Check LAN Only Liveview, Studio printer selection, Python 3.10+ and ffmpeg."
        )
