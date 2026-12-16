#!/usr/bin/env python3
"""Recover Bambu Studio's command-signing key from the Bambu Studio installed on this computer.

Bambu printers accept pause, resume and stop only when the command is signed with a Bambu
application certificate that the printer trusts. Bambu Studio holds such a certificate and key,
and this script copies them from the Studio installed here, so that the MCP server can sign
commands itself instead of starting Bambu Studio for every command.

How it works:
  1. start a hidden copy of Bambu Studio once (nothing appears on the desktop);
  2. wait until it has fetched its certificate, then save an image of its memory to a private
     temporary folder;
  3. recover the key, the certificate chain and the revocation list from that image
     (code from the open-bamboo-networking project, see open-bamboo-networking/);
  4. store them in ~/.bambu-mcp/signing, readable only by you, and delete the memory image.

No key is shipped with this repository. The memory image and everything taken from it stay on
this computer. Nothing is printed except progress messages.

Licence: AGPL-3.0, because it runs code from ClusterM/open-bamboo-networking (AGPL-3.0).
"""
from __future__ import annotations

import argparse
import os
import platform
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

APP_ID = "com.bambulab.BambuStudio"
HERE = Path(__file__).resolve().parent
EXTRACTOR = HERE / "open-bamboo-networking" / "extract_key_from_dump.py"
TARGET = Path(os.environ.get("BAMBU_SIGNING_DIR") or Path.home() / ".bambu-mcp" / "signing")
DISPLAYS = [f":{n}" for n in range(99, 111)]
WAIT_SECONDS = 25          # Studio fetches its certificate shortly after it starts
MAX_REGION = 512 * 1024 * 1024


def missing_prerequisites() -> list[str]:
    problems: list[str] = []
    if platform.system() != "Linux":
        problems.append("this setup only works on Linux")
    if shutil.which("flatpak") is None:
        problems.append("Flatpak is not installed")
    elif subprocess.run(["flatpak", "info", APP_ID], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
        problems.append("Bambu Studio from Flathub is not installed")
    if shutil.which("Xvfb") is None:
        problems.append("Xvfb is not installed (on Debian or Ubuntu: `sudo apt install xvfb`)")
    try:
        import cryptography  # noqa: F401  (needed by the recovery tool)
    except ImportError:
        problems.append("the Python package `cryptography` is not installed "
                        "(on Debian or Ubuntu: `sudo apt install python3-cryptography`)")
    return problems


def free_display() -> str | None:
    for display in DISPLAYS:
        if not Path(f"/tmp/.X{display[1:]}-lock").exists():
            return display
    return None


def start(processes: list, command: list[str], env: dict | None = None) -> subprocess.Popen:
    proc = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
    processes.append(proc)
    return proc


def studio_pids(display: str) -> list[int]:
    """Bambu Studio itself runs in the Flatpak sandbox, not as the process that was started."""
    pids: list[int] = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            if not Path(f"/proc/{entry}/comm").read_text().startswith("bambustu"):
                continue
            if f"DISPLAY={display}".encode() in Path(f"/proc/{entry}/environ").read_bytes():
                pids.append(int(entry))
        except OSError:
            continue
    return pids


def save_memory_image(pid: int, out: Path) -> int:
    """Write Studio's readable private memory regions to one file, one after another."""
    total = 0
    mem = os.open(f"/proc/{pid}/mem", os.O_RDONLY)
    try:
        with open(out, "wb") as fh:
            for line in Path(f"/proc/{pid}/maps").read_text().splitlines():
                parts = line.split()
                address, perms = parts[0], parts[1]
                name = parts[5] if len(parts) > 5 else ""
                # code and read-only library pages hold no plugin state
                if "r" not in perms or not ("w" in perms or name.startswith("[heap")):
                    continue
                start, end = (int(x, 16) for x in address.split("-"))
                if end - start > MAX_REGION:
                    continue
                try:
                    data = os.pread(mem, end - start, start)
                except OSError:
                    continue
                fh.write(data)
                total += len(data)
    finally:
        os.close(mem)
    return total


def stop(processes: list, pids: list[int]) -> None:
    """End everything this script started, Bambu Studio included.

    Studio holds the printer's only connection slot while it runs, so it must not outlive the
    setup even when the Flatpak launcher does not pass the signal on.
    """
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for proc in reversed(processes):
        if proc.poll() is None:
            proc.terminate()

    def running() -> bool:
        for pid in pids:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                continue
            return True
        return any(proc.poll() is None for proc in processes)

    for _ in range(40):
        if not running():
            return
        time.sleep(0.25)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    for proc in processes:
        if proc.poll() is None:
            proc.kill()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Recover Bambu Studio's command-signing key on this computer.")
    ap.add_argument("--force", action="store_true", help="run again even if the key was recovered before")
    args = ap.parse_args(argv)

    if (TARGET / "key.pem").exists() and not args.force:
        print(f"Signing is already set up: {TARGET} (use --force to recover the key again).")
        return 0
    problems = missing_prerequisites()
    if problems:
        for problem in problems:
            print(f"Missing: {problem}")
        return 1
    display = free_display()
    if display is None:
        print("No free virtual display for the hidden Bambu Studio.")
        return 1

    TARGET.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    work = Path(tempfile.mkdtemp(prefix=".setup-", dir=TARGET.parent))    # private: mode 0700
    processes: list[subprocess.Popen] = []
    pids: list[int] = []
    try:
        start(processes, ["Xvfb", display, "-screen", "0", "1280x1024x24", "-nolisten", "tcp"])
        for _ in range(40):
            if Path(f"/tmp/.X11-unix/X{display[1:]}").exists():
                break
            time.sleep(0.25)
        start(processes, ["flatpak", "run", "--command=/app/bin/entrypoint", APP_ID],
              env={**os.environ, "DISPLAY": display})
        print("Hidden Bambu Studio started; waiting for it to fetch its certificate...")
        time.sleep(WAIT_SECONDS)
        pids = studio_pids(display)
        if not pids:
            print("Bambu Studio did not start. Is it installed from Flathub?")
            return 1
        image = work / "studio.bin"
        size = save_memory_image(pids[0], image)
        print(f"Saved a {size // 1024 // 1024} MB memory image; recovering the key...")
        stop(processes, pids)                               # Studio is not needed from here on

        out = work / "out"
        result = subprocess.run([sys.executable, str(EXTRACTOR), str(image), "--out-dir", str(out)],
                                capture_output=True, text=True)
        if result.returncode != 0 or not (out / "slicer_key.pem").exists():
            print("The signing key could not be found in this copy of Bambu Studio.")
            for line in (result.stderr or result.stdout).strip().splitlines()[-3:]:
                print(f"  {line}")
            return 1
        needed = {"slicer_key.pem": "key.pem", "slicer_cert.pem": "chain.pem",
                  "slicer_crl.pem": "crl.pem", "slicer_cert_id.txt": "cert_id.txt"}
        missing = [src for src in needed if not (out / src).exists()]
        if missing:
            print("Bambu Studio had not finished loading its certificate. Please run this again.")
            return 1
        staging = work / "signing"
        staging.mkdir(mode=0o700)
        for src, dst in needed.items():
            shutil.copyfile(out / src, staging / dst)
            os.chmod(staging / dst, 0o600)
        # Swap the new folder in without a moment in between: keep the old one until the new one is in place.
        backup: Path | None = None
        if TARGET.exists():
            backup = TARGET.with_name(TARGET.name + ".previous")
            if backup.exists():
                shutil.rmtree(backup)
            TARGET.rename(backup)
        try:
            staging.rename(TARGET)
        except OSError:
            if backup is not None:
                backup.rename(TARGET)
            raise
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)
        print(f"Done. The signing key, certificate chain and revocation list are saved in {TARGET},")
        print("readable only by you. Restart the MCP server to use them.")
        return 0
    finally:
        stop(processes, pids)
        shutil.rmtree(work, ignore_errors=True)             # removes the memory image


def _on_signal(_signum, _frame):  # pragma: no cover
    raise KeyboardInterrupt


for _name in ("SIGINT", "SIGTERM", "SIGHUP"):
    if hasattr(signal, _name):
        signal.signal(getattr(signal, _name), _on_signal)

if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\nStopped; nothing was saved.")
        raise SystemExit(130)
