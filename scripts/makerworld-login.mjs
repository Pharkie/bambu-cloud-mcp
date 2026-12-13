#!/usr/bin/env node
// One-time MakerWorld / Bambu account login for makerworld_download.
// Stores the access token in ~/.bambu-mcp/makerworld_token (mode 600). Nothing is sent anywhere else.
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const API = process.env.BAMBU_API || "https://api.bambulab.com/v1/user-service";
const rl = readline.createInterface({ input, output });

async function post(url, body) {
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

const account = (await rl.question("Bambu account email: ")).trim();
const password = await rl.question("Password (leave empty to log in with an email code): ");
let res;
if (password) res = await post(`${API}/user/login`, { account, password, apiError: "" });

if (!password || res?.json?.loginType === "verifyCode") {
  await post(`${API}/user/sendemail/code`, { email: account, type: "codeLogin" });
  const code = (await rl.question("Code from the email Bambu Lab just sent: ")).trim();
  res = await post(`${API}/user/login`, { account, code });
}
rl.close();

const token = res?.json?.accessToken;
if (!token) {
  console.error(`Login failed (HTTP ${res?.status}): ${res?.json?.message || res?.json?.error || "no token returned"}`);
  process.exit(1);
}
const dir = path.join(os.homedir(), ".bambu-mcp");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, "makerworld_token");
fs.writeFileSync(file, token, { mode: 0o600 });
console.log(`Saved token to ${file}`);
