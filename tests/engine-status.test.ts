import { describe, expect, it, vi } from "vitest";
import { engineStatus } from "../src/engine-status.js";

describe("process detection", () => {
  it.each([
    ["darwin", "/Applications/Engine DJ.app/Contents/MacOS/Engine DJ"],
    ["linux", "node\nEngine DJ"],
    ["win32", '"Engine DJ.exe","124","Console","1","1,500 K"'],
    ["darwin", "/Applications/Engine DJ.app/Contents/MacOS/OfflineAnalyzer"],
  ] as const)("blocks %s when Engine or its analyzer is running", (os, output) => {
    expect(engineStatus(os, vi.fn(() => output))).toMatchObject({ error: "engine_running", detail: "not_committed" });
  });
  it("does not mistake the server or crash reporter for the application", () => {
    expect(engineStatus("darwin", vi.fn(() => "engine-dj-mcp\n/Engine DJ.app/Contents/crashpad_handler"))).toBeUndefined();
    expect(engineStatus("win32", vi.fn(() => '"node.exe","120","Console","1","2 K"'))).toBeUndefined();
  });
  it("fails closed when the check is unavailable", () => {
    for (const result of [
      engineStatus("darwin", vi.fn(() => { throw Error("permission denied"); })),
      engineStatus("linux", vi.fn(() => "")),
      engineStatus("win32", vi.fn(() => "ACCESS DENIED")),
      engineStatus("freebsd"),
    ]) expect(result?.error).toBe("engine_status_unknown");
  });
});
