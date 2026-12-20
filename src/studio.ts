import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface Studio {
  kind: "flatpak" | "native";
  bin: string;
  configDir: string;
}

// The Windows executable. bambu-studio.exe is a GUI-subsystem exe, so its stdout and stderr are empty even when redirected; callers rely on the exit code and result.json, never on parsing stdout.
const WIN_EXE = "bambu-studio.exe";

export function whichOnPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const win = platform === "win32";
  // Windows: try each PATHEXT extension unless the name already has one; existing is enough, there is no X_OK
  const exts = win ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const names = win && exts.some((e) => name.toLowerCase().endsWith(e.toLowerCase())) ? [name] : exts.map((e) => name + e);
  for (const d of (env.PATH ?? "").split(win ? ";" : path.delimiter)) {
    if (!d || (win && !path.win32.isAbsolute(d))) continue; // Windows: a relative entry means the current directory
    for (const n of names) {
      const p = path.resolve(d, n);
      try { if (!win) fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return undefined;
}

export function resolveStudio(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  which: (name: string) => string | undefined = (n) => whichOnPath(n, env, platform),
  exists: (p: string) => boolean = fs.existsSync,
  platform: NodeJS.Platform = process.platform,
): Studio {
  const win = platform === "win32";
  // explicit flavours so tests can resolve any platform's paths on any host
  const p = win ? path.win32 : path.posix;
  let kind: Studio["kind"] = "flatpak";
  let bin = "flatpak";
  if (env.BAMBU_STUDIO_BIN) {
    const v = env.BAMBU_STUDIO_BIN;
    kind = "native";
    bin = (win ? /[\\/]|^[a-z]:/i.test(v) : v.includes("/")) ? p.resolve(v) : which(v) ?? v;
  } else if (win) {
    kind = "native";
    const local = env.LOCALAPPDATA || p.join(home, "AppData", "Local");
    const roots = [env.ProgramFiles || "C:\\Program Files", env["ProgramFiles(x86)"], p.join(local, "Programs")];
    const installed = roots.filter((r): r is string => !!r).map((r) => p.join(r, "Bambu Studio", WIN_EXE));
    bin = installed.find(exists) ?? which(WIN_EXE) ?? installed[0];
  } else if (platform === "darwin") {
    kind = "native";
    const binIn = (root: string) => p.join(root, "BambuStudio.app", "Contents", "MacOS", "BambuStudio");
    const bundled = [binIn("/Applications"), binIn(p.join(home, "Applications"))];
    bin = bundled.find(exists) ?? which("bambu-studio") ?? bundled[0];
  } else if (!which("flatpak") || !exists(p.join(home, ".var/app/com.bambulab.BambuStudio"))) {
    const native = which("bambu-studio");
    if (native) { kind = "native"; bin = native; }
  }
  const configPath = kind === "flatpak" ? ".var/app/com.bambulab.BambuStudio/config/BambuStudio"
    : platform === "darwin" ? "Library/Application Support/BambuStudio" : ".config/BambuStudio";
  const configDir = env.BAMBU_STUDIO_CONFIG
    || (win ? p.join(env.APPDATA || p.join(home, "AppData", "Roaming"), "BambuStudio") : p.join(home, configPath));
  return { kind, bin, configDir };
}

export function slicerCommand(studio: Studio, args: string[], home = os.homedir(), env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  return studio.kind === "flatpak"
    ? ["flatpak", ["run", "--command=bambu-studio", `--filesystem=${home}`, "com.bambulab.BambuStudio", ...args]]
    : [studio.bin, env.BAMBU_STUDIO_DATA_DIR ? ["--datadir", env.BAMBU_STUDIO_DATA_DIR, ...args] : args];
}

// Bambu's networking plugin bundles an OpenSSL that can't find the distro's CA store, so cloud HTTPS fails
// outside the Flatpak runtime unless it is pointed at one.
const CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Arch
  "/etc/pki/tls/certs/ca-bundle.crt", // Fedora, RHEL
  "/etc/ssl/ca-bundle.pem", // openSUSE
  "/etc/ssl/cert.pem", // Alpine
];

export function caBundleEnv(env: NodeJS.ProcessEnv = process.env, exists: (f: string) => boolean = fs.existsSync): Record<string, string> {
  if (env.SSL_CERT_FILE || env.SSL_CERT_DIR) return {};
  const f = CA_BUNDLES.find(exists);
  return f ? { SSL_CERT_FILE: f } : {};
}

const CERT = path.join("cert", "slicer_base64.cer");

function isAppImage(bin: string): boolean {
  const fd = fs.openSync(bin, "r");
  try {
    const b = Buffer.alloc(11);
    fs.readSync(fd, b, 0, 11, 0);
    return b[8] === 0x41 && b[9] === 0x49 && b[10] === 0x02;
  } finally { fs.closeSync(fd); }
}

const defaultExec = (bin: string, args: string[], cwd: string) =>
  new Promise<void>((resolve, reject) =>
    execFile(bin, args, { cwd, timeout: 120000 }, (e, _o, err) => (e ? reject(new Error(`${e.message} ${err}`.trim())) : resolve())));

// The agent's BAMBU_RES: the Bambu Studio resources dir holding cert/slicer_base64.cer.
export async function studioResources(
  studio: Studio,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  exec: (bin: string, args: string[], cwd: string) => Promise<void> = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (env.BAMBU_STUDIO_RESOURCES) return env.BAMBU_STUDIO_RESOURCES;
  if (studio.kind === "flatpak") return "/app/share/BambuStudio";
  const hint = "Set BAMBU_STUDIO_RESOURCES to the Bambu Studio resources folder (the one containing cert/slicer_base64.cer).";
  let st: fs.Stats;
  const notFound = new Error(`Bambu Studio binary not found: ${studio.bin}. ${hint}`);
  try { st = fs.statSync(studio.bin); } catch { throw notFound; }
  if (!st.isFile()) throw notFound;
  const dir = path.dirname(fs.realpathSync(studio.bin));
  const macResources = path.resolve(dir, "..", "Resources");
  if (path.basename(dir) === "MacOS" && fs.existsSync(path.join(macResources, CERT))) return macResources;
  let appImage: boolean;
  try { appImage = isAppImage(studio.bin); } catch (e) { throw new Error(`Cannot read Bambu Studio binary ${studio.bin}: ${(e as Error).message}. ${hint}`); }
  if (appImage) {
    const cache = path.join(home, ".bambu-mcp", "studio-res", `${st.size}-${Math.floor(st.mtimeMs)}`);
    const res = path.join(cache, "squashfs-root", "resources");
    if (!fs.existsSync(path.join(res, CERT))) {
      // extract beside the cache and rename into place, so a crash or a concurrent run never leaves a half-filled cache
      fs.mkdirSync(path.dirname(cache), { recursive: true, mode: 0o700 });
      const tmp = fs.mkdtempSync(cache + ".tmp-");
      try {
        await exec(studio.bin, ["--appimage-extract", "resources/cert/*"], tmp);
        if (!fs.existsSync(path.join(tmp, "squashfs-root", "resources", CERT))) throw new Error(`Could not extract certificates from ${studio.bin}. ${hint}`);
        fs.renameSync(tmp, cache);
      } catch (e) {
        fs.rmSync(tmp, { recursive: true, force: true });
        if (!fs.existsSync(path.join(res, CERT))) throw e; // else another process won the race
      }
    }
    return res;
  }
  // Windows installs keep resources beside the exe
  const found = [...(platform === "win32" ? [path.join(dir, "resources")] : []), path.join(dir, "..", "resources"), path.join(dir, "..", "share", "BambuStudio"), "/usr/share/BambuStudio"]
    .find((c) => fs.existsSync(path.join(c, CERT)));
  if (!found) throw new Error(`Could not find Bambu Studio's resources next to ${studio.bin}. ${hint}`);
  return found;
}
