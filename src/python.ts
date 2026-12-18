import { execFileSync } from "child_process";

let cached: string | undefined;

/**
 * The Python used for the helper scripts. MCP clients often put their own bundled Python first on
 * PATH (without Pillow), so pick the first candidate that can import PIL. BAMBU_PYTHON overrides.
 */
export function pythonBin(): string {
  if (cached) return cached;
  const candidates = [process.env.BAMBU_PYTHON, "python3", "/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"]
    .filter((c): c is string => !!c);
  for (const c of candidates) {
    try {
      execFileSync(c, ["-c", "import PIL"], { stdio: "ignore", timeout: 10000 });
      return (cached = c);
    } catch {
      // try the next one
    }
  }
  return (cached = process.env.BAMBU_PYTHON || "python3");
}
