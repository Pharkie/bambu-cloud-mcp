import { spawn, ChildProcess } from "child_process";
import { Writable } from "stream";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { caBundleEnv, resolveStudio, studioResources } from "./studio.js";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Talks to `agent/bambu_agent`, a small C++ bridge that loads Bambu Lab's own networking plugin
 * (the one Bambu Studio uses) from a native or Flatpak install. This gives cloud-mode printers the
 * same command path Bambu Studio has, without LAN-only or Developer Mode.
 */
export class CloudAgentStartupError extends Error {
  constructor(cause: unknown) {
    super("Bambu agent could not start. Check the Bambu Studio installation, networking plugin and sign-in.", { cause });
  }
}

export interface AgentReply {
  id: number;
  ok: boolean;
  [k: string]: any;
}

export function defaultAgentPath(platform: NodeJS.Platform = process.platform): string {
  if (process.env.BAMBU_AGENT_BIN) return process.env.BAMBU_AGENT_BIN;
  // dist/cloud-agent.js -> ../agent/bambu_agent
  return path.resolve(__dirname, "..", "agent", platform === "win32" ? "bambu_agent.exe" : "bambu_agent");
}

function slicerUuid(): string {
  try {
    const raw = fs.readFileSync(path.join(resolveStudio().configDir, "BambuStudio.conf"), "utf8");
    const json = JSON.parse(raw.slice(raw.indexOf("{")));
    return json?.app?.slicer_uuid || "";
  } catch {
    return "";
  }
}

export function flatpakAgentArgs(bin: string, env: NodeJS.ProcessEnv, o: { home: string; uuid: string; accessCode: string }): string[] {
  return [
    "run",
    `--command=${bin}`,
    `--filesystem=${path.dirname(bin)}`,
    `--filesystem=${o.home}`,
    `--env=BAMBU_SLICER_UUID=${o.uuid}`,
    // the access code goes in through a pipe (--env-fd), never on a command line other users can see in `ps`
    ...(o.accessCode ? ["--env-fd=3"] : []),
    ...(env.BAMBU_AGENT_LOG ? ["--env=BAMBU_AGENT_DEBUG=1"] : []),
    ...(env.BAMBU_STUDIO_CONFIG ? [`--filesystem=${env.BAMBU_STUDIO_CONFIG}`, `--env=BAMBU_CFG=${env.BAMBU_STUDIO_CONFIG}`] : []),
    ...(env.BAMBU_STUDIO_RESOURCES ? [`--filesystem=${env.BAMBU_STUDIO_RESOURCES}`, `--env=BAMBU_RES=${env.BAMBU_STUDIO_RESOURCES}`] : []),
    "com.bambulab.BambuStudio",
  ];
}

export class CloudAgent {
  private proc?: ChildProcess;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, (r: AgentReply) => void>();
  private ready?: Promise<AgentReply>;
  private accessCode = "";

  // args: the agent takes none; tests run a Node fixture through process.execPath
  constructor(private bin = defaultAgentPath(), private resources: typeof studioResources = studioResources, private args: string[] = []) {}

  static available(platform: NodeJS.Platform = process.platform): boolean {
    // Installing a Mac build must not silently switch an existing LAN setup to cloud.
    if (platform === "darwin" && process.env.BAMBU_MAC_AGENT !== "1") return false;
    if (platform === "win32" && process.env.BAMBU_WIN_AGENT !== "1") return false;
    const plugin = platform === "darwin" ? "libbambu_networking.dylib"
      : platform === "win32" ? "bambu_networking.dll" : "libbambu_networking.so";
    return fs.existsSync(defaultAgentPath(platform)) &&
      fs.existsSync(path.join(resolveStudio().configDir, "plugins", plugin));
  }

  setAccessCode(code: string) {
    if (code && code !== this.accessCode) {
      this.accessCode = code;
      this.stop(); // restart with the new environment on next use
    }
  }

  private start(): Promise<AgentReply> {
    if (this.ready) return this.ready;
    const studio = resolveStudio();
    this.buf = "";
    if (studio.kind === "flatpak") {
      const args = flatpakAgentArgs(this.bin, process.env, { home: os.homedir(), uuid: slicerUuid(), accessCode: this.accessCode });
      this.proc = spawn("flatpak", args, { stdio: ["pipe", "pipe", "pipe", "pipe"] });
      if (this.accessCode) (this.proc.stdio[3] as Writable).end(`BAMBU_ACCESS_CODE=${this.accessCode}\0`);
      return (this.ready = this.attach(this.proc));
    }
    const accessCode = this.accessCode;
    let p!: Promise<AgentReply>; // read inside, after the first await
    p = (async () => {
      try {
        const res = await this.resources(studio);
        // stop() or a newer start while resources were pending: don't spawn an orphan
        if (this.ready !== p) throw new Error("bambu_agent start superseded");
        // the access code goes in the child's environment (owner-only /proc), never on a command line
        const proc = (this.proc = spawn(this.bin, this.args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            ...caBundleEnv(),
            BAMBU_CFG: studio.configDir,
            BAMBU_RES: res,
            BAMBU_SLICER_UUID: slicerUuid(),
            ...(accessCode ? { BAMBU_ACCESS_CODE: accessCode } : {}),
            ...(process.env.BAMBU_AGENT_LOG ? { BAMBU_AGENT_DEBUG: "1" } : {}),
          },
        }));
        return await this.attach(proc);
      } catch (e) {
        if (this.ready === p) this.ready = undefined;
        throw e;
      }
    })();
    return (this.ready = p);
  }

  private attach(proc: ChildProcess): Promise<AgentReply> {
    let stderrTail = "";
    const logFile = process.env.BAMBU_AGENT_LOG;
    proc.stderr!.on("data", (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
      if (logFile) fs.appendFileSync(logFile, d);
    });
    proc.on("error", (e) => { stderrTail += `\nspawn failed: ${e.message}`; });
    const ready: Promise<AgentReply> = new Promise((resolve, reject) => {
      let started = false;
      let lastError = "";
      const timer = setTimeout(() => reject(new Error("bambu_agent did not start within 60 s")), 60000);
      proc.stdout!.on("data", (d: Buffer) => {
        this.buf += d.toString();
        let nl;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line.startsWith("{")) continue;
          let msg: any;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === undefined && msg.ok === false && msg.error) lastError = String(msg.error);
          if (msg.ready !== undefined) {
            started = true;
            clearTimeout(timer);
            if (!msg.logged_in) reject(new Error("Bambu Studio is not logged in on this computer. Open Bambu Studio and sign in once."));
            else resolve(msg);
          } else if (typeof msg.id === "number" && this.pending.has(msg.id)) {
            this.pending.get(msg.id)!(msg);
            this.pending.delete(msg.id);
          }
        }
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        const why = lastError || stderrTail.trim().split("\n").slice(-3).join(" | ") || `exit code ${code}`;
        // an agent that dies during start-up (missing plugin symbol, flatpak error) must not leave callers waiting
        if (!started) reject(new Error(`bambu_agent exited during start-up: ${why}`));
        for (const cb of this.pending.values()) cb({ id: -1, ok: false, error: `bambu_agent exited: ${why}` });
        this.pending.clear();
        if (this.proc === proc) {
          this.ready = undefined;
          this.proc = undefined;
        }
      });
    });
    ready.catch(() => { if (this.proc === proc) this.stop(); });
    return ready;
  }

  stop() {
    this.proc?.kill();
    this.proc = undefined;
    this.ready = undefined;
  }

  async call(cmd: string, params: Record<string, any> = {}, timeoutMs = 30000): Promise<AgentReply> {
    try {
      await this.start();
    } catch (cause) {
      throw new CloudAgentStartupError(cause);
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ id, ok: false, error: `bambu_agent '${cmd}' timed out` });
      }, timeoutMs);
      this.pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
      if (!this.proc) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ id, ok: false, error: "bambu_agent is not running" });
        return;
      }
      this.proc.stdin!.write(JSON.stringify({ id, cmd, ...params }) + "\n");
    });
  }
}

let shared: CloudAgent | undefined;
export function getCloudAgent(): CloudAgent | undefined {
  if (process.env.BAMBU_TRANSPORT === "lan") return undefined;
  if (!CloudAgent.available()) return undefined;
  if (!shared) shared = new CloudAgent();
  return shared;
}
