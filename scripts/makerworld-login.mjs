#!/usr/bin/env node
// One-time MakerWorld / Bambu account login for makerworld_download.
// Stores the access token in ~/.bambu-mcp/makerworld_token (mode 600). Nothing is sent anywhere
// except Bambu Lab's own login API. The password is never echoed, logged or stored.
//
// BAMBU_LOGIN_DEMO=1 renders the screens with fake input and no network (used for the README image).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stdin, stdout } from "node:process";

const API = process.env.BAMBU_API || "https://api.bambulab.com/v1/user-service";
const TOKEN_FILE = path.join(os.homedir(), ".bambu-mcp", "makerworld_token");
const DEMO = !!process.env.BAMBU_LOGIN_DEMO;
const color = (stdout.isTTY || DEMO) && !process.env.NO_COLOR;

// ---------------------------------------------------------------- tiny ANSI kit (no dependencies)
const esc = (c) => (s) => (color ? `\x1b[${c}m${s}\x1b[0m` : s);
const green = esc("38;5;42"), dim = esc("2"), bold = esc("1"), red = esc("38;5;203");
const amber = esc("38;5;214"), cyan = esc("38;5;80");
const grad = (s) => {
  if (!color) return s;
  const stops = [42, 43, 44, 45, 81, 117];
  return [...s].map((ch, i) => `\x1b[38;5;${stops[Math.floor((i / s.length) * stops.length)]}m${ch}`).join("") + "\x1b[0m";
};
const W = 60;
const visible = (s) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
const row = (s = "") => dim("│ ") + s + " ".repeat(Math.max(0, W - 4 - visible(s))) + dim(" │");

function banner() {
  const art = [
    "█▄▄ ▄▀█ █▀▄▀█ █▄▄ █ █   █▀▀ █   █▀█ █ █ █▀▄",
    "█▄█ █▀█ █ ▀ █ █▄█ █▄█   █▄▄ █▄▄ █▄█ █▄█ █▄▀",
  ];
  console.log("");
  console.log(dim("╭" + "─".repeat(W - 2) + "╮"));
  console.log(row());
  for (const a of art) console.log(row(" " + grad(a)));
  console.log(row());
  console.log(row(" " + bold("MakerWorld sign-in") + dim("  ·  once, about 30 seconds")));
  console.log(row(" " + dim("Lets your assistant download models for you.")));
  console.log(row());
  console.log(dim("╰" + "─".repeat(W - 2) + "╯"));
  console.log("");
}
const step = (n, total, text) => console.log(`${cyan(`[${n}/${total}]`)} ${bold(text)}`);
const ok = (text) => console.log(`  ${green("✔")} ${text}`);
const fail = (text) => console.log(`  ${red("✘")} ${text}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function spinner(text) {
  if (!stdout.isTTY) return () => {};
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const t = setInterval(() => stdout.write(`\r  ${cyan(frames[i++ % frames.length])} ${text}`), 80);
  return () => { clearInterval(t); stdout.write("\r\x1b[2K"); };
}

// ---------------------------------------------------------------- prompts
function ask(question, { secret = false, demo = "" } = {}) {
  return new Promise((resolve) => {
    stdout.write(`  ${amber("›")} ${question} `);
    if (DEMO) {
      stdout.write((secret ? dim("•".repeat(demo.length)) : demo) + "\n");
      return resolve(demo);
    }
    if (!stdin.isTTY) {
      // piped input: read one line
      let buf = "";
      const onData = (d) => {
        buf += d.toString();
        const nl = buf.indexOf("\n");
        if (nl >= 0) { stdin.off("data", onData); stdin.pause(); stdout.write("\n"); resolve(buf.slice(0, nl).replace(/\r$/, "")); }
      };
      stdin.on("data", onData); stdin.resume();
      return;
    }
    let value = "";
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding("utf8");
    const onKey = (key) => {
      for (const ch of key) {
        if (ch === "\u0003") { stdout.write("\n"); process.exit(130); }      // Ctrl-C
        if (ch === "\r" || ch === "\n") {
          stdin.off("data", onKey); stdin.setRawMode(false); stdin.pause(); stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u007f" || ch === "\b") {                                // backspace
          if (value.length) { value = value.slice(0, -1); stdout.write("\b \b"); }
          continue;
        }
        if (ch < " ") continue;
        value += ch;
        stdout.write(secret ? dim("•") : ch);
      }
    };
    stdin.on("data", onKey);
  });
}

async function post(url, body) {
  if (DEMO) {
    await sleep(10);
    return url.endsWith("/sendemail/code") ? { status: 200, json: {} }
      : body.code ? { status: 200, json: { accessToken: "demo" } } : { status: 200, json: { loginType: "verifyCode" } };
  }
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "bambu-cloud-mcp" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json };
}

// ---------------------------------------------------------------- flow
banner();
if (!DEMO && fs.existsSync(TOKEN_FILE)) console.log(`  ${dim("A token is already saved; signing in again replaces it.")}\n`);

step(1, 3, "Your Bambu Lab account");
const account = (await ask("Email:", { demo: "maker@example.com" })).trim();
const password = await ask(`Password ${dim("(or Enter for an email code)")}:`, { secret: true, demo: "correcthorse" });
console.log("");

step(2, 3, "Signing in");
let res;
if (password) {
  const stop = spinner("Checking with Bambu Lab…");
  res = await post(`${API}/user/login`, { account, password, apiError: "" });
  stop();
}
if (!password || res?.json?.loginType === "verifyCode") {
  const stop = spinner("Sending a sign-in code to your email…");
  await post(`${API}/user/sendemail/code`, { email: account, type: "codeLogin" });
  stop();
  ok(`Code sent to ${bold(account)}`);
  const code = (await ask("6-digit code from the email:", { demo: "482913" })).trim();
  const stop2 = spinner("Verifying the code…");
  res = await post(`${API}/user/login`, { account, code });
  stop2();
}

const token = res?.json?.accessToken;
if (!token) {
  fail(`Sign-in failed ${dim(`(HTTP ${res?.status})`)}: ${res?.json?.message || res?.json?.error || "no token returned"}`);
  console.log(dim("    Check the email and password, or press Enter at the password prompt to use an email code.\n"));
  process.exit(1);
}
ok("Signed in");
console.log("");

step(3, 3, "Saving");
if (!DEMO) {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
}
ok(`Token saved to ${cyan("~/.bambu-mcp/makerworld_token")} ${dim("(only you can read it)")}`);
console.log("");
console.log(`  ${green("●")} ${bold("All set.")} Try: ${cyan("\"find a cable organiser on MakerWorld\"")}`);
console.log("");
