import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { makeLibrary, addPlaylists } from "./fixtures/gen-library.js";
import { engineStatus } from "../src/engine-status.js";
import { writePlaylists } from "../src/store/playlist-batch.js";

vi.mock("../src/engine-status.js", () => ({ engineStatus: vi.fn() }));

let dir: string, path: string, backupDir: string, client: Client;
let server: Awaited<ReturnType<typeof createServer>>;
function sql(statement: string) {
  const db = new DatabaseSync(path);
  try { db.exec(statement); } finally { db.close(); }
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.structuredContent, JSON.stringify(result.content).slice(0, 300)).toBeDefined();
  return result.structuredContent as any;
}
const read = (playlist_id = 1, extra = {}) => call("get_playlist_tracks", { playlist_id, ...extra });
const create = { action: "create" as const, title: "Test", track_ids: [4, 3] };
beforeEach(async () => {
  vi.mocked(engineStatus).mockReset();
  dir = mkdtempSync(join(tmpdir(), "playlist-test-"));
  backupDir = join(dir, "backups");
  path = makeLibrary(dir, { schema: [3, 0, 3], tracks: 6, uuid: "fixture" });
  addPlaylists(path, [
    { id: 1, title: "Original", nextListId: 2, entries: [
      { id: 10, trackId: 2, next: 7 }, { id: 7, trackId: 1, next: 0 },
    ] },
    { id: 2, title: "Other", nextListId: 0 },
  ]);
  server = await createServer({ roots: [dir], sidecarBaseDir: join(dir, "index"), backupBaseDir: backupDir, allowWrites: true });
  client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterEach(async () => {
  await client.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

it("uses the full chain on every page, preserves identity, and returns a replayable inverse", async () => {
  const first = await read(1, { limit: 1 });
  const second = await read(1, { cursor: first.next_cursor });
  expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(second.revision).toBe(first.revision);
  const op = { playlist_id: 1, revision: first.revision, track_ids: [3, 1, 2] };
  const replaced = await call("replace_playlist", op);
  expect(replaced).toMatchObject({ undo_complete: true, changes: [{ playlist_id: 1, before: 2, after: 3 }] });
  expect(existsSync(replaced.backup_path)).toBe(true);
  expect((await read()).tracks.map(t => t.id)).toEqual([3, 1, 2]);
  expect((await call("get_playlists")).playlists.map(p => p.name)).toEqual(["Original", "Other"]);
  expect(await call("replace_playlist", op)).toMatchObject({ error: "playlist_changed", detail: "not_committed" });
  const [undo] = replaced.undo;
  expect(undo.arguments).toMatchObject({ library: path, expect_library_uuid: "fixture", track_ids: [2, 1] });
  expect((await call(undo.tool, undo.arguments)).undo_complete).toBe(true);
  expect((await read()).revision).toBe(first.revision);
});

it("simulates all six operations without writing to the source or consuming a backup", async () => {
  const revision = (await read()).revision;
  const before = readFileSync(path);
  const replace = { playlist_id: 1, revision, track_ids: [] };
  for (const [name, args] of [
    ["create_playlist", { title: "New", track_ids: [2] }],
    ["add_tracks_to_playlist", { playlist_id: 1, track_ids: [3] }],
    ["remove_tracks_from_playlist", { playlist_id: 1, positions: [1] }],
    ["reorder_playlist", { playlist_id: 1, order: [2, 1] }],
    ["replace_playlist", replace],
    ["batch_write_playlists", { operations: [create, { action: "replace", ...replace }] }],
  ] as const) {
    const preview = await call(name, { ...args, dry_run: true });
    expect(preview, name).toMatchObject({ dry_run: true, ready: true });
    for (const key of ["undo", "backup_path", "playlist_id"]) expect(preview).not.toHaveProperty(key);
    expect(readFileSync(path).equals(before)).toBe(true);
  }
  expect(existsSync(backupDir)).toBe(false);
});

it("commits a mixed batch and supports the four original playlist commands on 3.0.3", async () => {
  const replace = { action: "replace", playlist_id: 1, revision: (await read()).revision, track_ids: [] };
  const result = await call("batch_write_playlists", { operations: [create, replace] });
  expect(result).toMatchObject({ undo_complete: false, changes: [{ after: 2 }, { after: 0 }] });
  expect((await read()).tracks).toEqual([]);
  const { playlist_id } = await call("create_playlist", { title: "Third", track_ids: [1] });
  expect((await call("add_tracks_to_playlist", { playlist_id, track_ids: [3] })).tracks_added).toBe(1);
  expect((await call("reorder_playlist", { playlist_id, order: [2, 1] })).undo_complete).toBe(true);
  expect((await call("remove_tracks_from_playlist", { playlist_id, positions: [2] })).tracks_removed).toBe(1);
  expect((await read(playlist_id)).tracks.map(t => t.id)).toEqual([3]);
});

it("rolls back earlier writes on a bad operation, including duplicate targets", async () => {
  const replace = { action: "replace", playlist_id: 1, revision: (await read()).revision, track_ids: [1] };
  const before = readFileSync(path);
  for (const [bad, error] of [
    [create, "playlist_exists"],
    [replace, "invalid_argument"],
    [{ ...create, title: "B", track_ids: [99] }, "unknown_track"],
    [{ ...create, title: "C", track_ids: [1, 1] }, "duplicate_track"],
    [{ ...replace, playlist_id: 2 }, "playlist_changed"],
  ]) {
    const result = await call("batch_write_playlists", { operations: [create, replace, bad] });
    expect(result).toMatchObject({ error, operation_index: 3, detail: "not_committed" });
    expect(readFileSync(path).equals(before)).toBe(true);
  }
});

it("refuses missing entries and reports positions in playback order", async () => {
  sql("DELETE FROM Track WHERE id=1");
  const revision = (await read()).revision;
  expect(await call("replace_playlist", { revision, playlist_id: 1, track_ids: [] }))
    .toMatchObject({ error: "missing_playlist_tracks", missing_positions: [2] });
});

it("rechecks the revision under lock, after the snapshot", async () => {
  const revision = (await read()).revision;
  const result = await writePlaylists(path, "fixture", [{ action: "replace", playlist_id: 1, revision, track_ids: [] }],
    { backupDir, beforeLock: () => sql("UPDATE PlaylistEntity SET trackId=4 WHERE id=7") });
  expect(result).toMatchObject({ error: "playlist_changed" });
  expect((await read()).tracks.map(t => t.id)).toEqual([2, 4]);
});

it.each(["engine_running", "engine_status_unknown"] as const)("keeps reads available on %s", async error => {
  vi.mocked(engineStatus).mockReturnValue({ error, message: "blocked", detail: "not_committed" });
  expect((await read()).tracks).toHaveLength(2);
  expect(await call("create_playlist", { title: "New", track_ids: [] })).toMatchObject({ error, detail: "not_committed" });
  expect(existsSync(backupDir)).toBe(false);
});

it("blocks a process that starts during backup", async () => {
  const before = readFileSync(path);
  const result = await writePlaylists(path, "fixture", [create], {
    backupDir, beforeLock: () => vi.mocked(engineStatus).mockReturnValue({
      error: "engine_running", message: "process started", detail: "not_committed",
    }),
  });
  expect(result).toMatchObject({ error: "engine_running" });
  expect(readFileSync(path).equals(before)).toBe(true);
});

it.each([
  ["schemaVersionPatch = 4", "unsupported_schema"],
  ["uuid = 'changed'", "library_not_found"],
])("rechecks %s on the locked database", async (change, error) => {
  const result = await writePlaylists(path, "fixture", [create], {
    backupDir, beforeLock: () => sql("UPDATE Information SET " + change),
  });
  expect(result).toMatchObject({ error, detail: "not_committed" });
});

it("refuses a broken chain rather than replacing it with a guessed order", async () => {
  const revision = (await read()).revision;
  sql("UPDATE PlaylistEntity SET nextEntityId=10 WHERE id=7");
  expect((await read()).revision).toBeUndefined();
  expect(await call("replace_playlist", { playlist_id: 1, revision, track_ids: [4] }))
    .toMatchObject({ error: "playlist_chain_damaged" });
});

it("uses the original database and track ids while restoring a re-imported entry", async () => {
  sql("UPDATE Track SET originDatabaseUuid='external', originTrackId=701 WHERE id=1;" +
      "UPDATE PlaylistEntity SET databaseUuid='external', trackId=701 WHERE id=7");
  const result = await call("replace_playlist", { playlist_id: 1, revision: (await read()).revision, track_ids: [4] });
  expect(result.undo[0].arguments.track_ids).toEqual([2, 1]);
  await call("replace_playlist", result.undo[0].arguments);
  expect((await read()).tracks.map(t => t.id)).toEqual([2, 1]);
});

it("reports preview conflicts without a persistent snapshot or a write", async () => {
  const before = readFileSync(path);
  const result = await call("batch_write_playlists", { dry_run: true, operations: [create, create] });
  expect(result).toMatchObject({ error: "playlist_exists", detail: "not_committed", operation_index: 2 });
  expect(existsSync(backupDir)).toBe(false);
  expect(readFileSync(path).equals(before)).toBe(true);
});

it("leaves an identical order and its entry ids alone", async () => {
  const before = await read();
  const result = await call("replace_playlist", { playlist_id: 1, revision: before.revision, track_ids: [2, 1] });
  expect(result).toMatchObject({ undo: [], undo_complete: true });
  expect((await read()).tracks).toEqual(before.tracks);
});

it("does not discard nonstandard membership references", async () => {
  sql("UPDATE PlaylistEntity SET membershipReference=7 WHERE id=7");
  const revision = (await read()).revision;
  expect(await call("replace_playlist", { playlist_id: 1, revision, track_ids: [] }))
    .toMatchObject({ error: "invalid_argument", detail: "not_committed" });
});
