#!/usr/bin/env python3
"""Grab a recent chamber-camera frame from a Bambu printer without LAN Only Liveview.

X1-series printers record the chamber camera to the SD card (/ipcam/ipcam-record.*.mp4) while
"ipcam_record" is enabled, which is the default and works in cloud mode. The file being written
has no MP4 index yet, but its mdat is plain length-prefixed H.264 with SPS/PPS repeated before
every keyframe (about once a second). This reads the last few MB of the newest recording over
FTPS, finds the last complete keyframe group and decodes one frame with ffmpeg.

usage: camera_frame.py HOST OUT.jpg            (access code in env BAMBU_ACCESS_CODE)
prints JSON: {"ok":..., "file":..., "recording_age_s":..., "live":...}
"""
import ftplib, json, os, re, socket, ssl, struct, subprocess, sys, tempfile, time
from datetime import datetime, timezone

TAIL = 6_000_000


class FTPS(ftplib.FTP_TLS):
    """Implicit FTPS (port 990) with TLS session reuse on the data channel, as the printer needs."""

    def connect(self, host, port=990, timeout=20):
        self.host, self.port, self.timeout = host, port, timeout
        self.sock = socket.create_connection((host, port), timeout)
        self.af = self.sock.family
        self.sock = self.context.wrap_socket(self.sock, server_hostname=host)
        self.file = self.sock.makefile("r", encoding=self.encoding)
        self.welcome = self.getresp()
        return self.welcome

    def ntransfercmd(self, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        return self.context.wrap_socket(conn, server_hostname=self.host, session=self.sock.session), size


def connect(host, code):
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    f = FTPS(context=ctx)
    f.connect(host, 990)
    f.login("bblp", code)
    f.prot_p()
    return f


def newest_recording(f):
    names = [n for n in f.nlst("/ipcam") if n.endswith(".mp4")]
    names = [n if n.startswith("/") else "/ipcam/" + n.split("/")[-1] for n in names]
    if not names:
        return None
    # ipcam-record.YYYY-MM-DD_HH-MM-SS.N.mp4: the timestamp orders them (the index N wraps around)
    def key(n):
        m = re.search(r"(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})", n)
        return m.group(1) if m else ""
    return sorted(names, key=key)[-1]


def read_tail(f, path, size):
    start = max(0, size - TAIL)
    buf = bytearray()
    f.voidcmd("TYPE I")
    conn, _ = f.ntransfercmd(f"RETR {path}", rest=start)
    try:
        while len(buf) < size - start:
            chunk = conn.recv(65536)
            if not chunk:
                break
            buf.extend(chunk)
    finally:
        conn.close()
        try:
            f.voidresp()
        except Exception:
            pass
    return bytes(buf)


def last_gop(data):
    """Find the last SPS(7)+PPS(8)+IDR(5) run of length-prefixed NAL units and return it as Annex B."""
    candidates = [m.start() - 4 for m in re.finditer(rb"\x67", data) if m.start() >= 4]
    for pos in reversed(candidates):
        n = struct.unpack(">I", data[pos:pos + 4])[0]
        if not (4 <= n <= 64) or pos + 4 + n > len(data):
            continue
        out, p, seen = bytearray(), pos, []
        while p + 4 <= len(data):
            ln = struct.unpack(">I", data[p:p + 4])[0]
            if ln <= 0 or p + 4 + ln > len(data) or ln > 3_000_000:
                break
            t = data[p + 4] & 0x1F
            if seen and t == 7:  # next keyframe group starts; one group is enough
                break
            seen.append(t)
            out += b"\x00\x00\x00\x01" + data[p + 4:p + 4 + ln]
            p += 4 + ln
        if seen[:3] == [7, 8, 5]:
            return bytes(out)
    return None


def main():
    host, out = sys.argv[1], sys.argv[2]
    code = os.environ.get("BAMBU_ACCESS_CODE", "")
    f = connect(host, code)
    path = newest_recording(f)
    if not path:
        print(json.dumps({"ok": False, "error": "no camera recordings on the SD card (/ipcam)"}))
        return 1
    size = f.size(path)
    mdtm = f.sendcmd(f"MDTM {path}").split()[-1]
    t1 = size
    time.sleep(2)
    t2 = f.size(path)
    live = (t2 or 0) > (t1 or 0)
    data = read_tail(f, path, t2)
    f.quit()
    gop = last_gop(data)
    if not gop:
        print(json.dumps({"ok": False, "error": "no complete keyframe in the recording tail", "file": path}))
        return 1
    with tempfile.NamedTemporaryFile(suffix=".h264", delete=False) as tmp:
        tmp.write(gop)
    r = subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "h264", "-i", tmp.name,
                        "-frames:v", "1", "-q:v", "3", out], capture_output=True, text=True)
    os.unlink(tmp.name)
    if r.returncode != 0 or not os.path.exists(out):
        print(json.dumps({"ok": False, "error": "decode failed: " + r.stderr[-300:]}))
        return 1
    try:
        written = datetime.strptime(mdtm, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
        age = int((datetime.now(timezone.utc) - written).total_seconds())
    except Exception:
        age = None
    print(json.dumps({"ok": True, "out": out, "file": path, "live": live, "recording_age_s": 0 if live else age}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
