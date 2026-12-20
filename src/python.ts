import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { whichOnPath } from "./studio.js";

let cached: string | undefined;

const run = (bin: string, args: string[]) =>
  execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });

// The Microsoft Store "python.exe" in WindowsApps only opens the Store; it is never a usable interpreter.
const STORE_STUB = /[\\/]Microsoft[\\/]WindowsApps[\\/]python[^\\/]*\.exe$/i;

/** Real Windows interpreters: the py launcher's, then PATH, then per-user installs (newest first). */
function windowsPythons(env: NodeJS.ProcessEnv, exec: typeof run): string[] {
  // never run a bare "py": Windows looks in the current directory before PATH
  const launcher = whichOnPath("py", env, "win32") ?? [path.win32.join(env.SystemRoot || "C:\\Windows", "py.exe")].find(fs.existsSync);
  let py: string | undefined;
  try { py = launcher && exec(launcher, ["-3", "-c", "import sys;print(sys.executable)"]).trim(); } catch {}
  if (py && !(path.win32.isAbsolute(py) && /[\\/]python[^\\/]*\.exe$/i.test(py) && fs.existsSync(py))) py = undefined;
  let installs: string[] = [];
  if (env.LOCALAPPDATA) {
    const dir = path.join(env.LOCALAPPDATA, "Programs", "Python");
    try {
      installs = fs.readdirSync(dir).filter((n) => /^Python3/i.test(n))
        .sort((a, b) => (parseInt(b.slice(7)) || 0) - (parseInt(a.slice(7)) || 0))
        .map((n) => path.join(dir, n, "python.exe")).filter((f) => fs.existsSync(f));
    } catch {}
  }
  return [py, whichOnPath("python", env, "win32"), whichOnPath("python3", env, "win32"), ...installs]
    .filter((c): c is string => !!c && !STORE_STUB.test(c));
}

/**
 * The Python used for the helper scripts. MCP clients often put their own bundled Python first on
 * PATH (without Pillow), so pick the first candidate that can import PIL. BAMBU_PYTHON overrides.
 */
export function findPython(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exec = run): string {
  // a working override never pays for the py launcher
  if (platform === "win32" && env.BAMBU_PYTHON) try { exec(env.BAMBU_PYTHON, ["-c", "import PIL"]); return env.BAMBU_PYTHON; } catch {}
  const found = platform === "win32" ? windowsPythons(env, exec)
    : ["python3", "/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"];
  for (const c of [env.BAMBU_PYTHON, ...found].filter((c): c is string => !!c)) {
    try {
      exec(c, ["-c", "import PIL"]);
      return c;
    } catch {
      // try the next one
    }
  }
  if (env.BAMBU_PYTHON) return env.BAMBU_PYTHON;
  if (platform !== "win32") return "python3";
  // never a bare "python": execFile would look in the current directory first
  if (found[0]) return found[0];
  throw new Error("Python 3 not found. Install it from python.org or set BAMBU_PYTHON to python.exe.");
}

export function pythonBin(): string {
  return (cached ??= findPython());
}
