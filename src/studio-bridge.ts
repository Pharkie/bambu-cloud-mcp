// Pause / resume / stop for a printer in cloud mode, sent through Bambu Studio's own networking plugin.
//
// In cloud mode a Bambu printer only accepts these commands when they carry protection that Bambu's
// networking plugin adds only while running inside Bambu's signed Studio. This module therefore hands
// the command to Studio's plugin instead of talking to the printer directly:
//
//   1. if no Studio with the bridge add-on is connected, start one on a hidden virtual screen
//      (nothing appears on the user's desktop and nothing about how Studio normally starts changes);
//   2. wait for its cloud connection with harmless status requests;
//   3. send the command and confirm the new state by asking the printer directly.
//
// The hidden Studio is closed again once the printer is idle. A Studio the user started is never touched.
import { execFileSync, spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import type { PrinterConnection } from "./fleet-manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

export const BRIDGE_LIB = path.join(ROOT, "scripts", "studio-bridge", "bridge.so");
// the Studio settings folder as seen from outside the Flatpak (the same path is used inside it)
export const BRIDGE_DIR = process.env.BAMBU_BRIDGE_DIR ||
  path.join(os.homedir(), ".var/app/com.bambulab.BambuStudio/config/BambuStudio/bridge");
const PIPE = path.join(BRIDGE_DIR, "bridge.in");
const REPLIES = path.join(BRIDGE_DIR, "bridge.replies");
const APP_ID = "com.bambulab.BambuStudio";
const START_TIMEOUT_MS = 90_000;
const REPLY_WAIT_MS = 8_000;
const STATUS_REQUEST = /^\{"pushing":\{"sequence_id":"\d+","command":"pushall","version":1,"push_target":1\}\}$/;
const CONTROL_REQUEST = /^\{"print":\{"sequence_id":"\d+","command":"(pause|resume|stop)","param":""\}\}$/;
// the virtual screens this server may use for the hidden Studio (never the user's own display)
const DISPLAYS = Array.from({ length: 12 }, (_, i) => `:${99 + i}`);

export type ControlCommand = "pause" | "resume" | "stop";
export type SendResult = number | "no-bridge" | "timeout" | "no-answer";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The exact message the plugin is asked to send. Only these shapes pass the add-on's allow list. */
export function payloadFor(command: ControlCommand | "status", sequenceId: string): string {
  if (command === "status") {
    return JSON.stringify({ pushing: { sequence_id: sequenceId, command: "pushall", version: 1, push_target: 1 } });
  }
  return JSON.stringify({ print: { sequence_id: sequenceId, command, param: "" } });
}

/** Mirror of the allow list in bridge.cpp: the add-on refuses anything else. */
export function isAllowedRequest(json: string): boolean {
  return STATUS_REQUEST.test(json) || CONTROL_REQUEST.test(json);
}

export function formatRequest(id: string, deviceId: string, qos: number, flag: number, json: string): string {
  return [id, deviceId, String(qos), String(flag), json].join("\t") + "\n";
}

/** Parse one line of the replies file: "<id>\tSENT rc=<number>". Returns null for anything else. */
export function parseReply(line: string): { id: string; rc: number } | null {
  const m = /^([^\t]+)\tSENT rc=(-?\d+)$/.exec(line);
  return m ? { id: m[1], rc: Number(m[2]) } : null;
}

let counter = 0;

/** Hand one message to the bridge. "no-bridge" means no Studio with the add-on is running. */
export async function sendThroughBridge(deviceId: string, json: string, qos = 0, waitMs = REPLY_WAIT_MS): Promise<SendResult> {
  if (!fs.existsSync(PIPE)) return "no-bridge";
  const id = `${process.pid}-${Date.now()}-${++counter}`;
  let offset = 0;
  try {
    const size = fs.statSync(REPLIES).size;
    if (size > 1_000_000) fs.truncateSync(REPLIES, 0);   // keep the file from growing without end
    else offset = size;
  } catch {
    offset = 0;                                            // no replies file yet
  }
  // A non-blocking open fails at once when no bridge is listening, instead of waiting on the pipe
  // and perhaps delivering the request later, after the caller has given up on it.
  let fd: number | null = null;
  for (let i = 0; i < 12 && fd === null; i++) {
    try {
      fd = fs.openSync(PIPE, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (e: any) {
      if (e?.code === "ENOENT") return "no-bridge";            // no pipe: nothing is running
      if (e?.code !== "ENXIO") return "timeout";
      await sleep(250);                                        // nobody listening right now: try again
    }
  }
  if (fd === null) return "no-bridge";
  try {
    fs.writeFileSync(fd, formatRequest(id, deviceId, qos, 0, json));   // short line: written in one piece
  } catch {
    return "no-bridge";                                     // the listener went away: nothing was delivered
  } finally {
    fs.closeSync(fd);
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(200);
    let text: string;
    try {
      text = fs.readFileSync(REPLIES, "utf8").slice(offset);
    } catch {
      continue;                                            // not written yet
    }
    for (const line of text.split("\n")) {
      const r = parseReply(line);
      if (r && r.id === id) return r.rc;
    }
  }
  return "timeout";
}

/** Wait for Studio's cloud connection. Status requests are harmless, so they are used as the probe. */
export async function waitUntilConnected(deviceId: string, limitMs: number): Promise<{ ok: boolean; reason?: SendResult; waitedMs: number }> {
  const t0 = Date.now();
  for (;;) {
    const rc = await sendThroughBridge(deviceId, payloadFor("status", String(Date.now() % 100000)));
    if (rc === 0) return { ok: true, waitedMs: Date.now() - t0 };
    const waited = Date.now() - t0;
    if (rc === "no-bridge" || rc === "timeout") return { ok: false, reason: rc, waitedMs: waited };
    if (waited >= limitMs) return { ok: false, waitedMs: waited };   // any other code: still connecting
    await sleep(1000);
  }
}

function onPath(cmd: string): boolean {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      // not in this folder
    }
  }
  return false;
}

/** Things that must be true on this computer before the Studio route can be used. */
export function missingPrerequisites(): string[] {
  const problems: string[] = [];
  if (process.platform !== "linux") problems.push("this route only works on Linux");
  if (!fs.existsSync(BRIDGE_LIB)) problems.push("the Bambu Studio add-on is not built (run `npm run build:bridge`)");
  if (!onPath("flatpak")) {
    problems.push("Flatpak is not installed");
  } else {
    try {
      execFileSync("flatpak", ["info", APP_ID], { stdio: "ignore" });
    } catch {
      problems.push("Bambu Studio from Flathub is not installed");
    }
  }
  if (!onPath("Xvfb")) problems.push("Xvfb is not installed (on Debian or Ubuntu: `sudo apt install xvfb`)");
  return problems;
}

function xSocket(display: string): string {
  return `/tmp/.X11-unix/X${display.slice(1)}`;
}

/** Start a screen server of our own on a free display number. Returns null when none could be started. */
async function startXvfb(): Promise<{ display: string; child: ChildProcess } | null> {
  for (const display of DISPLAYS) {
    if (fs.existsSync(`/tmp/.X${display.slice(1)}-lock`)) continue;   // in use, or left behind by a crash
    try {
      // a socket left behind by a crashed screen server would look like a running one
      if (fs.statSync(xSocket(display)).uid === process.getuid?.()) fs.unlinkSync(xSocket(display));
      else continue;                                                  // someone else's: leave it alone
    } catch {
      // no socket: nothing to remove
    }
    const child = spawn("Xvfb", [display, "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], { stdio: "ignore" });
    let exited = false;
    child.on("error", () => { exited = true; });
    child.on("exit", () => { exited = true; });
    for (let i = 0; i < 40 && !exited && !fs.existsSync(xSocket(display)); i++) await sleep(250);
    await sleep(250);
    if (!exited && fs.existsSync(xSocket(display))) return { display, child };
    try {
      child.kill("SIGKILL");
    } catch { /* already gone */ }
  }
  return null;
}

/**
 * The Studio process started for this server: it runs on one of our hidden screens with our add-on
 * loaded. A Studio the user started matches neither, so it can never be picked here.
 * `procRoot` exists so tests can supply a made-up process table.
 */
export function findHiddenStudioPid(display: string | null, procRoot = "/proc"): number | null {
  let pids: string[] = [];
  try {
    pids = fs.readdirSync(procRoot).filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  for (const pid of pids) {
    try {
      if (!fs.readFileSync(`${procRoot}/${pid}/comm`, "utf8").startsWith("bambu")) continue;
      if (!fs.readFileSync(`${procRoot}/${pid}/maps`, "utf8").includes(BRIDGE_LIB)) continue;
      const env = /(?:^|\0)DISPLAY=([^\0]+)/.exec(fs.readFileSync(`${procRoot}/${pid}/environ`, "utf8"))?.[1] || "";
      if (display === null ? DISPLAYS.includes(env) : env === display) return Number(pid);
    } catch {
      // process gone or not ours to inspect: not a candidate
    }
  }
  return null;
}

/** The screen server on a hidden display. Only this server starts those, so they are ours to close. */
export function findXvfbPid(display: string, procRoot = "/proc"): number | null {
  let pids: string[] = [];
  try {
    pids = fs.readdirSync(procRoot).filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  for (const pid of pids) {
    try {
      const args = fs.readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").split("\0");
      if (args[0] === "Xvfb" && args[1] === display) return Number(pid);
    } catch {
      // process gone or not ours to inspect: not a candidate
    }
  }
  return null;
}

const started: { display: string | null; xvfb: ChildProcess | null } = { display: null, xvfb: null };
let starting: Promise<void> | null = null;

/** Start the hidden Studio with the add-on. Safe to call when one is already running. */
export function startHiddenStudio(): Promise<void> {
  if (starting) return starting;
  starting = (async () => {
    if (findHiddenStudioPid(null) !== null) return;
    // a pipe left behind by a crashed copy would otherwise look like a running bridge
    for (const stale of [PIPE, REPLIES]) {
      try {
        fs.unlinkSync(stale);
      } catch {
        // nothing to remove
      }
    }
    fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
    const screen = await startXvfb();
    if (!screen) throw new Error("no free virtual display for the hidden Bambu Studio");
    started.xvfb = screen.child;
    const display = screen.display;
    const child = spawn("flatpak", ["run", "--command=/app/bin/entrypoint", `--env=LD_PRELOAD=${BRIDGE_LIB}`, APP_ID],
      { stdio: "ignore", detached: true, env: { ...process.env, DISPLAY: display } });
    child.on("error", () => { /* reported through the readiness wait */ });
    child.unref();
  })().finally(() => { starting = null; });
  return starting;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Close the Studio that was started for this server (never one the user started), and our screen. */
export async function closeHiddenStudio(): Promise<void> {
  // A copy left behind by an earlier server process has no record here, so look for it on our screens.
  const display = started.display ?? DISPLAYS.find((d) => findHiddenStudioPid(d) !== null) ?? null;
  const pid = display === null ? null : findHiddenStudioPid(display);
  if (pid !== null) {
    try {
      process.kill(pid, "SIGTERM");
    } catch { /* already gone */ }
    for (let i = 0; i < 40 && alive(pid); i++) await sleep(250);
    if (alive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch { /* already gone */ }
    }
  }
  const screenPid = display === null ? null : findXvfbPid(display);
  if (screenPid !== null) {
    try {
      process.kill(screenPid, "SIGTERM");
    } catch { /* already gone */ }
  }
  started.xvfb = null;
  started.display = null;
}

/** Ask the hidden copy and its screen to quit. Synchronous, so it also works while the process exits. */
function stopHiddenStudioNow(): void {
  const pid = findHiddenStudioPid(started.display ?? null);
  if (pid !== null) {
    try {
      process.kill(pid, "SIGTERM");
    } catch { /* already gone */ }
  }
  const display = started.display ?? (pid === null ? null : DISPLAYS.find((d) => findXvfbPid(d) !== null) ?? null);
  const screenPid = display === null ? null : findXvfbPid(display);
  if (screenPid !== null) {
    try {
      process.kill(screenPid, "SIGTERM");
    } catch { /* already gone */ }
  }
}

let watchers = 0;
/** Close the hidden Studio once the printer has been idle for a couple of checks. */
function closeWhenIdle(state: () => string | undefined): void {
  if (watchers >= 4) return;                  // a few watchers are enough, however many commands follow
  watchers++;
  let idle = 0;
  const timer = setInterval(() => {
    const s = state();
    if (s === "RUNNING" || s === "PAUSE") idle = 0;
    else if (++idle >= 2) {
      clearInterval(timer);
      watchers--;
      void closeHiddenStudio();
    }
  }, 30_000);
  timer.unref();
}

process.once("exit", stopHiddenStudioNow);
// An assistant stops its tools with a signal; without a handler nothing would be cleaned up then.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    stopHiddenStudioNow();
    process.exit(128 + (os.constants.signals[signal] as number));
  });
}

/** One command at a time: the bridge handles requests strictly in order. */
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

export interface StudioControlResult {
  command: ControlCommand;
  confirmed: boolean;
  state: string | undefined;
  startedStudio: boolean;
  waitedMs: number;
}

/** Send pause / resume / stop through Bambu Studio's plugin and confirm it with the printer. */
export function controlPrintViaStudio(conn: PrinterConnection, command: ControlCommand): Promise<StudioControlResult> {
  return serialized(async () => {
    const problems = missingPrerequisites();
    if (problems.length) {
      throw new Error(`Pausing, resuming and stopping in cloud mode needs Bambu Studio on this computer. Missing: ${problems.join("; ")}. ` +
        "Until then, use Bambu Handy, Bambu Studio or the printer screen.");
    }
    const deviceId = conn.config.serialNumber;
    const state = () => (conn.mqtt.getCachedStatus() as any)?.gcode_state as string | undefined;
    let ready = await waitUntilConnected(deviceId, 5_000);
    let startedStudio = false;
    const startedAt = Date.now();
    if (!ready.ok) {
      await startHiddenStudio();
      startedStudio = true;
      // the copy needs a few seconds before it creates its command pipe
      const t0 = Date.now();
      while (!fs.existsSync(PIPE) && Date.now() - t0 < START_TIMEOUT_MS) await sleep(500);
      const deadline = Date.now() + START_TIMEOUT_MS;
      do {
        ready = await waitUntilConnected(deviceId, START_TIMEOUT_MS);
        if (ready.ok) break;
        await sleep(1000);                      // not listening yet: it may still be starting up
      } while (Date.now() < deadline);
      if (!ready.ok) ready = { ...ready, reason: fs.existsSync(PIPE) ? "no-answer" : "no-bridge" };
    }
    if (!ready.ok) {
      const why = ready.reason === "no-bridge" ? "the hidden Bambu Studio did not start"
        : ready.reason === "no-answer" ? "the hidden Bambu Studio started but is not answering" : "timeout";
      throw new Error(`Bambu Studio's connection to Bambu did not come up (${why}). ` +
        "Check that Bambu Studio is installed and signed in.");
    }
    let rc: SendResult = "timeout";
    for (let attempt = 0; attempt < 15; attempt++) {        // -2 means the plugin could not send yet: safe to retry
      rc = await sendThroughBridge(deviceId, payloadFor(command, String(Date.now() % 1000000)), 1);
      if (rc !== -2) break;
      await sleep(1000);
    }
    if (rc !== 0) {
      if (rc === "timeout") {
        throw new Error(`Bambu Studio's plugin did not answer for the ${command} command, so it may or may not have reached ` +
          "the printer. Check the printer before retrying.");
      }
      throw new Error(`Bambu Studio's plugin did not send the ${command} command (${rc === "no-bridge" ? "the hidden Bambu Studio stopped" : `result ${rc}`}).`);
    }
    const want = command === "pause" ? ["PAUSE"] : command === "resume" ? ["RUNNING"] : ["FAILED", "FINISH", "IDLE"];
    const sentAt = Date.now();
    // Only a status the printer reported AFTER the command counts as evidence; the cached one may be old.
    const latest = () => {
      const st = conn.mqtt.getCachedStatus() as any;
      return { state: st?.gcode_state as string | undefined, at: st?._cached_at ? Date.parse(st._cached_at) : 0 };
    };
    let now: string | undefined;
    let sawFresh = false;
    for (let i = 0; i < 15 && !want.includes(now || ""); i++) {
      await sleep(1000);
      let st = latest();
      if (st.at < sentAt) {
        try {
          await conn.mqtt.requestStatus();
        } catch {
          break;                                          // keep the last state we did read
        }
        st = latest();
      }
      if (st.at >= sentAt) {
        sawFresh = true;
        now = st.state;
      }
    }
    const confirmed = sawFresh && want.includes(now || "");
    if (confirmed && command === "stop") {
      await sleep(2_000);
      void closeHiddenStudio();
    } else if (confirmed || startedStudio) {
      closeWhenIdle(state);
    }
    return { command, confirmed, state: now, startedStudio, waitedMs: startedStudio ? Date.now() - startedAt : ready.waitedMs };
  });
}

/** Printers whose direct route refused the command before: go straight to the Studio route next time. */
const studioOnly = new Set<string>();
export function prefersStudioRoute(printerId: string): boolean {
  return studioOnly.has(printerId);
}
export function rememberStudioRoute(printerId: string): void {
  studioOnly.add(printerId);
}
