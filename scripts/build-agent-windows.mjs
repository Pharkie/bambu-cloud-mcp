// Builds agent\bambu_agent.exe and agent\bambu_preview.exe with MSVC x64, /MD Release. The plugin ABI passes
// std::string, std::function and containers, so the helpers must use the same runtime as Bambu Studio.
// Finds vcvars64.bat through vswhere. Usage: npm run build:agent:win
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const agent = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agent");
const vswhere = path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
const fail = (msg) => { console.error(msg); process.exit(1); };

if (process.platform !== "win32") fail("build:agent:win builds with MSVC on Windows; use npm run build:agent elsewhere.");
if (!existsSync(vswhere)) fail(`vswhere not found at ${vswhere}. Install the Visual Studio C++ build tools.`);
const vs = execFileSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
  "-property", "installationPath"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
const vcvars = vs && path.join(vs, "VC", "Auxiliary", "Build", "vcvars64.bat");
if (!vcvars || !existsSync(vcvars)) fail("MSVC x64 tools not found. Install the Visual Studio C++ build tools.");

// same sources as the Makefile targets
for (const name of ["bambu_agent", "bambu_preview"]) {
  const cl = `cl /nologo /std:c++17 /O2 /MD /EHsc /DNDEBUG /D_CRT_SECURE_NO_WARNINGS /utf-8 /W3 ${name}.cpp /Fe:${name}.exe /link ws2_32.lib`;
  // cmd /s strips the outer quotes and keeps the quoted vcvars path intact
  execFileSync("cmd.exe", ["/d", "/s", "/c", `""${vcvars}" >nul && ${cl}"`], { cwd: agent, stdio: "inherit", windowsVerbatimArguments: true });
}
