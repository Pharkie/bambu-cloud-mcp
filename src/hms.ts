import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";

/**
 * Turns the printer's HMS (health management) codes and print_error numbers into Bambu's own
 * wording, e.g. "Micro Lidar lens seems to be dirty". The text comes from Bambu's public code list
 * (the one their wiki and app use), cached for a week in ~/.bambu-mcp/hms_en.json.
 */
const URL = "https://e.bambulab.com/query.php?lang=en";
const CACHE = path.join(os.homedir(), ".bambu-mcp", "hms_en.json");
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

type Table = { hms: Map<string, string>; errors: Map<string, string> };
let table: Table | undefined;
let loading: Promise<Table> | undefined;

function parse(raw: string): Table {
  const d = JSON.parse(raw)?.data ?? {};
  const hms = new Map<string, string>();
  const errors = new Map<string, string>();
  for (const it of d?.device_hms?.en ?? []) if (it?.ecode) hms.set(String(it.ecode).toUpperCase(), String(it.intro ?? ""));
  for (const it of d?.device_error?.en ?? []) if (it?.ecode) errors.set(String(it.ecode).toUpperCase(), String(it.intro ?? ""));
  return { hms, errors };
}

function download(): Promise<string> {
  // curl: the endpoint sits behind the same bot protection as MakerWorld, which blocks Node's fetch
  return new Promise((resolve, reject) =>
    execFile("curl", ["-s", "-L", "-m", "30", "-A", "Mozilla/5.0", URL], { maxBuffer: 64 * 1024 * 1024 },
      (e, out) => (e || !out.trim().startsWith("{") ? reject(e ?? new Error("bad HMS list")) : resolve(out))));
}

async function load(): Promise<Table> {
  if (table) return table;
  if (loading) return loading;
  loading = (async () => {
    let raw = "";
    try {
      const st = fs.statSync(CACHE);
      if (Date.now() - st.mtimeMs < MAX_AGE_MS) raw = fs.readFileSync(CACHE, "utf8");
    } catch { /* no cache yet */ }
    if (!raw) {
      try {
        raw = await download();
        fs.mkdirSync(path.dirname(CACHE), { recursive: true });
        fs.writeFileSync(CACHE, raw);
      } catch {
        try { raw = fs.readFileSync(CACHE, "utf8"); } catch { raw = "{}"; } // stale cache beats nothing
      }
    }
    try { table = parse(raw); } catch { table = { hms: new Map(), errors: new Map() }; }
    return table;
  })();
  try { return await loading; } finally { loading = undefined; }
}

const hex8 = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");

/** "0C00_0100_0001_0004"-style code for an HMS entry ({attr, code}). */
export function hmsCode(attr: number, code: number): string {
  const h = hex8(attr) + hex8(code);
  return `${h.slice(0, 4)}_${h.slice(4, 8)}_${h.slice(8, 12)}_${h.slice(12, 16)}`;
}

/** Human-readable lines for the printer's active HMS alerts and print error. */
export async function describeAlerts(status: { hms?: Array<{ attr: number; code: number }>; print_error?: number }): Promise<string[]> {
  const out: string[] = [];
  const hms = Array.isArray(status?.hms) ? status.hms : [];
  const err = Number(status?.print_error ?? 0);
  if (!hms.length && !err) return out;
  const t = await load();
  for (const h of hms) {
    const code = hmsCode(Number(h.attr), Number(h.code));
    const text = t.hms.get(code.replace(/_/g, ""));
    out.push(`${code}: ${text || "(no description in Bambu's list)"}`);
  }
  if (err) {
    const code = hex8(err);
    const text = t.errors.get(code);
    out.push(`print error ${code.slice(0, 4)}_${code.slice(4)}: ${text || "(no description in Bambu's list)"}`);
  }
  return out;
}
