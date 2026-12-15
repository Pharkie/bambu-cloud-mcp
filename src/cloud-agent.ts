import { spawn, ChildProcess } from "child_process";
import { Writable } from "stream";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Talks to `agent/bambu_agent`, a small C++ bridge that loads Bambu Lab's own networking plugin
 * (the one Bambu Studio uses) inside the Bambu Studio Flatpak. This gives cloud-mode printers the
 * same command path Bambu Studio has, without LAN-only or Developer Mode.
 */
export class CloudAgentStartupError extends Error {
  constructor(cause: unknown) {
    super("Bambu agent could not start. Check that Flatpak and Bambu Studio are installed and that Studio is signed in.", { cause });
  }
}

export interface AgentReply {
  id: number;
  ok: boolean;
  [k: string]: any;
}

const STUDIO_CONFIG = path.join(os.homedir(), ".var/app/com.bambulab.BambuStudio/config/BambuStudio");

export function defaultAgentPath(): string {
  if (process.env.BAMBU_AGENT_BIN) return process.env.BAMBU_AGENT_BIN;
  // dist/cloud-agent.js -> ../agent/bambu_agent
  return path.resolve(__dirname, "..", "agent", "bambu_agent");
}

function slicerUuid(): string {
  try {
    const raw = fs.readFileSync(path.join(STUDIO_CONFIG, "BambuStudio.conf"), "utf8");
    const json = JSON.parse(raw.slice(raw.indexOf("{")));
    return json?.app?.slicer_uuid || "";
  } catch {
    return "";
  }
}

export class CloudAgent {
  private proc?: ChildProcess;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, (r: AgentReply) => void>();
  private ready?: Promise<AgentReply>;
  private accessCode = "";

  constructor(private bin = defaultAgentPath()) {}

  static available(): boolean {
    return fs.existsSync(defaultAgentPath()) &&
      fs.existsSync(path.join(STUDIO_CONFIG, "plugins", "libbambu_networking.so"));
  }

  setAccessCode(code: string) {
    if (code && code !== this.accessCode) {
      this.accessCode = code;
      this.stop(); // restart with the new environment on next use
    }
  }

  private start(): Promise<AgentReply> {
    if (this.ready) return this.ready;
    const args = [
      "run",
      `--command=${this.bin}`,
      `--filesystem=${path.dirname(this.bin)}`,
      `--filesystem=${os.homedir()}`,
      `--env=BAMBU_SLICER_UUID=${slicerUuid()}`,
      // the access code goes in through a pipe (--env-fd), never on a command line other users can see in `ps`
      ...(this.accessCode ? ["--env-fd=3"] : []),
      ...(process.env.BAMBU_AGENT_LOG ? ["--env=BAMBU_AGENT_DEBUG=1"] : []),
      "com.bambulab.BambuStudio",
    ];
    this.buf = "";
    this.proc = spawn("flatpak", args, { stdio: ["pipe", "pipe", "pipe", "pipe"] });
    const proc = this.proc;
    if (this.accessCode) {
      const envPipe = proc.stdio[3] as Writable;
      envPipe.end(`BAMBU_ACCESS_CODE=${this.accessCode}\0`);
    }
    let stderrTail = "";
    const logFile = process.env.BAMBU_AGENT_LOG;
    proc.stderr!.on("data", (d: Buffer) => {
      stderrTail = (stderrTail + d.toString()).slice(-2000);
      if (logFile) fs.appendFileSync(logFile, d);
    });
    proc.on("error", (e) => { stderrTail += `\nspawn failed: ${e.message}`; });
    this.ready = new Promise((resolve, reject) => {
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
    this.ready.catch(() => this.stop());
    return this.ready;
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
