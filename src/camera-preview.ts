import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { inspectionProfile } from "./bed-inspection-models.js";
import type { PrinterConfig } from "./types.js";

const helper = fileURLToPath(new URL("../agent/bambu_preview", import.meta.url));
const mac = process.platform === "darwin";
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

function readPreview(config: PrinterConfig, plugin: string, profile: string): Promise<Buffer | null> {
  return new Promise(resolve => {
    const env = { HOME: profile, LD_LIBRARY_PATH: dirname(plugin) };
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
  if (!previewTarget(config) || (!mac && process.platform !== "linux")) return null;
  const plugin = process.env.BAMBU_PREVIEW_PLUGIN || (mac
    ? join(homedir(), "Library/Application Support/BambuStudio/plugins/libbambu_networking.dylib")
    : join(homedir(), ".var/app/com.bambulab.BambuStudio/config/BambuStudio/plugins/libbambu_networking.so"));
  const ca = process.env.BAMBU_PREVIEW_CA || (mac
    ? "/Applications/BambuStudio.app/Contents/Resources/cert/printer.cer" : "");
  if (!isAbsolute(plugin) || plugin.includes(":") || !isAbsolute(ca)) return null;
  await verify(config, readFileSync(ca));
  const profile = mkdtempSync(join(tmpdir(), "bambu-preview-"));
  try {
    const data = await readPreview(config, plugin, profile);
    return validPreview(data) ? data : null;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
