import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { inspectionProfile } from "./bed-inspection-models.js";
import { resolveStudio } from "./studio.js";
import type { PrinterConfig } from "./types.js";

export const helperPath = (platform: NodeJS.Platform = process.platform) =>
  fileURLToPath(new URL(platform === "win32" ? "../agent/bambu_preview.exe" : "../agent/bambu_preview", import.meta.url));
const maxBytes = 8 * 1024 * 1024;

export function previewTarget(config: PrinterConfig): boolean {
  return inspectionProfile(config.serialNumber).model === "X2D" && isIPv4(config.host) &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(config.host) &&
    typeof config.accessCode === "string" && /^[A-Za-z0-9]{1,64}$/.test(config.accessCode);
}

// Port 6000 omits the chain. Compare its leaf with the printer's CA-verified MQTT
// certificate before passing a LAN code to the plugin's separate connection.
async function verify(config: PrinterConfig, ca: Buffer): Promise<void> {
  const peer = (port: number, pin?: Buffer) => new Promise<Buffer>((resolve, reject) => {
    const socket = connect({
      host: config.host, port, ca, rejectUnauthorized: !pin,
      checkServerIdentity: (_, cert) => cert.subject.CN === config.serialNumber ? undefined : new Error(),
    }, () => {
      const raw = socket.getPeerCertificate().raw;
      if (raw && (!pin || pin.equals(raw))) resolve(raw);
      else reject(new Error());
      socket.destroy();
    });
    const timer = setTimeout(() => socket.destroy(new Error()), 4000);
    socket.once("error", reject);
    socket.once("close", () => { clearTimeout(timer); reject(new Error()); });
  });
  await peer(6000, await peer(8883));
}

/** The networking plugin the helper loads and the printer CA, or null where unsupported or unsafe. */
export function previewPaths(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home = homedir()): { plugin: string; ca: string } | null {
  let plugin = env.BAMBU_PREVIEW_PLUGIN, ca = env.BAMBU_PREVIEW_CA;
  if (platform === "win32") {
    const studio = resolveStudio(env, home, undefined, existsSync, platform);
    plugin ||= win32.join(studio.configDir, "plugins", "bambu_networking.dll");
    ca ||= win32.join(win32.dirname(studio.bin), "resources", "cert", "printer.cer");
    // LoadLibraryExW needs a full drive or UNC path; ';' would split the child's PATH
    return /^([a-z]:[\\/]|\\\\)/i.test(plugin) && !plugin.includes(";") && win32.isAbsolute(ca) ? { plugin, ca } : null;
  }
  const mac = platform === "darwin";
  if (!mac && platform !== "linux") return null;
  plugin ||= mac
    ? posix.join(home, "Library/Application Support/BambuStudio/plugins/libbambu_networking.dylib")
    : posix.join(home, ".var/app/com.bambulab.BambuStudio/config/BambuStudio/plugins/libbambu_networking.so");
  ca ||= mac ? "/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer" : "";
  // ':' would split LD_LIBRARY_PATH
  return posix.isAbsolute(plugin) && !plugin.includes(":") && posix.isAbsolute(ca) ? { plugin, ca } : null;
}

/** The helper's whole environment: a throwaway profile, and the plugin's folder for its dependencies. */
export function previewEnv(plugin: string, profile: string, platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (platform !== "win32") return { HOME: profile, LD_LIBRARY_PATH: posix.dirname(plugin) };
  const root = env.SystemRoot || "C:\\Windows";
  return { USERPROFILE: profile, HOME: profile, TEMP: profile, TMP: profile, SystemRoot: root,
    PATH: `${win32.dirname(plugin)};${win32.join(root, "System32")}` };
}

export function readPreview(config: PrinterConfig, plugin: string, profile: string, helper = helperPath()): Promise<Buffer | null> {
  return new Promise(resolve => {
    const env = previewEnv(plugin, profile);
    const child = execFile(helper, [plugin, profile], {
      cwd: profile, env, timeout: 22000, killSignal: "SIGKILL", maxBuffer: maxBytes, encoding: "buffer",
    }, (err, data) => resolve(err ? null : data));
    child.stdin?.on("error", () => { child.kill("SIGKILL"); });
    child.stdin?.end(config.host + "\n" + config.accessCode + "\n");
  });
}

export function validPreview(data: Buffer | null): boolean {
  return !!data && data.length >= 100 && data.length <= maxBytes &&
    data.readUInt16BE(0) === 0xffd8 && data.readUInt16BE(data.length - 2) === 0xffd9;
}

export async function capturePreview(config: PrinterConfig): Promise<Buffer | null> {
  const paths = previewTarget(config) ? previewPaths() : null;
  if (!paths) return null;
  const { plugin, ca } = paths;
  await verify(config, readFileSync(ca));
  const profile = mkdtempSync(join(tmpdir(), "bambu-preview-"));
  try {
    const data = await readPreview(config, plugin, profile);
    return validPreview(data) ? data : null;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
