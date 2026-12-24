import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { err, type EngineError, NOT_COMMITTED } from "./errors.js";

// Inspect executable names only. Command-line arguments may contain secrets
// and would also match the MCP server or a file named "Engine DJ".
export function engineStatus(
  platform = process.platform,
  run: (file: string, args: string[], options: { encoding: "utf8"; timeout: number; maxBuffer: number; windowsHide: boolean }) => string = execFileSync,
): EngineError | undefined {
  const unknown = err("engine_status_unknown",
    "Cannot verify whether Engine DJ is running. Check process-list access before retrying.",
    { detail: NOT_COMMITTED });
  try {
    let names: string[];
    const options = { encoding: "utf8", timeout: 3000, maxBuffer: 8 * 1024 * 1024, windowsHide: true } as const;
    if (platform === "win32") {
      const result = run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe"), ["/FO", "CSV", "/NH"], options);
      names = result.trim().split(/\r?\n/).map(line => /^"([^"]+)","\d+",/.exec(line)?.[1] ?? "");
    } else if (platform === "darwin" || platform === "linux") {
      const result = run("/bin/ps", ["-axww", "-o", "comm="], options);
      names = result.trim().split("\n").map(line => line.trim().split("/").pop() ?? "");
    } else return unknown;
    if (names.some(name => /^(engine ?dj|offlineanalyzer)(\.exe)?$/i.test(name))) {
      return err("engine_running", "Quit Engine DJ and wait for its analyzers to stop before writing.",
        { detail: NOT_COMMITTED });
    }
    if (names.some(name => !name)) return unknown;
  } catch {
    return unknown;
  }
}
