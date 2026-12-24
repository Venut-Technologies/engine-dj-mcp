import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { err, isEngineError, libraryNeedsRecovery, type EngineError } from "../errors.js";
import { ENTRY_TRACK_MATCH } from "../playlists.js";
import { playlistRevision } from "../revision.js";
import { hasHotJournal } from "./connections.js";
import {
  checkChain, insertEntries, insertPlaylist, readChain, resolveOrigins,
  withWriteTransaction, type UndoStep,
} from "./write.js";

const ids = z.array(z.number().int().positive()).max(10_000);
const revisionToken = z.string().regex(/^[a-f0-9]{64}$/);
export const ReplaceInput = z.object({
  playlist_id: z.number().int().positive(),
  revision: revisionToken.describe("Current revision from get_playlist_tracks."),
  expect_result_revision: revisionToken.optional().describe(
    "Undo guard for the desired ordered track origins. On conflict, stop and review the tracks.",
  ),
  track_ids: ids.describe("Complete desired order of local track ids, including tracks to keep."),
});
export const Operations = z.array(z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), title: z.string().trim().min(1), track_ids: ids }).strict(),
  ReplaceInput.extend({ action: z.literal("replace") }).strict(),
])).min(1).max(100);

type Operation = z.infer<typeof Operations>[number];
type Change = {
  action: Operation["action"];
  playlist_id: number;
  title: string;
  before: number;
  after: number;
  revision: string;
};
type Entry = {
  id: number;
  databaseUuid: string | null;
  trackId: number;
  localId: number | null;
  membershipReference: number;
};

function applyOne(db: DatabaseSync, op: Operation, undo: UndoStep[]): Change | EngineError {
  const refs = resolveOrigins(db, op.track_ids);
  if (isEngineError(refs)) return refs;
  const desired = refs.map(ref => ({ databaseUuid: ref.uuid, trackId: ref.trackId }));
  // An entry must round-trip to exactly one local id for an undo to be replayable.
  const lookup = db.prepare("SELECT id FROM Track WHERE originDatabaseUuid=? AND originTrackId=? LIMIT 2");
  for (const ref of refs) {
    if (ref.trackId <= 0 || lookup.all(ref.uuid, ref.trackId).length !== 1) {
      return err("invalid_argument", "A requested track has no unique, playable origin.");
    }
  }
  if (op.action === "create") {
    if (db.prepare("SELECT 1 FROM Playlist WHERE title=? AND parentListId=0").get(op.title)) {
      return err("playlist_exists", `Playlist "${op.title}" already exists.`);
    }
    const created = insertPlaylist(db, op.title, refs);
    if (isEngineError(created)) return created;
    return { action: op.action, title: op.title, playlist_id: created.playlist_id,
      before: 0, after: refs.length, revision: playlistRevision(created.playlist_id, desired) };
  }

  const id = op.playlist_id;
  const list = db.prepare("SELECT title FROM Playlist WHERE id=?").get(id);
  if (!list) return err("playlist_not_found", `No playlist with id ${id}.`);
  const title = String(list.title);
  const chain = checkChain(readChain(db, id));
  if (!chain.ok) return err("playlist_chain_damaged", `Playlist ${id}: ${chain.reason}.`);
  if (chain.order.length > 10_000) return err("invalid_argument", "The undo would exceed 10,000 tracks.");
  const rows = db.prepare(
    `SELECT e.id, e.databaseUuid, e.trackId, e.membershipReference, t.id AS localId
       FROM PlaylistEntity e LEFT JOIN Track t
         ON ${ENTRY_TRACK_MATCH} AND e.trackId>0
      WHERE e.listId=?`,
  ).all(id) as Entry[];
  if (rows.length !== chain.order.length) return err("invalid_argument", "Ambiguous track origins.");
  const byId = new Map(rows.map(row => [row.id, row]));
  const old = chain.order.map(entry => byId.get(entry)!);
  if (playlistRevision(id, old) !== op.revision) {
    return err("playlist_changed", `Playlist ${id} changed. Read it again and review the new order.`);
  }
  const missing = old.flatMap((e, i) => e.localId === null ? [i + 1] : []);
  if (missing.length) {
    return err("missing_playlist_tracks", `Playlist ${id} has unresolved entries. Restore or explicitly remove them first.`,
      { missing_positions: missing });
  }
  if (old.some(e => !Number.isSafeInteger(e.localId) || e.localId! <= 0)) {
    return err("invalid_argument", "The original order cannot be restored using local track ids.");
  }
  if (old.some(e => e.membershipReference !== 0)) {
    return err("invalid_argument", "Cannot restore nonstandard playlist membership references.");
  }
  const revision = playlistRevision(id, desired);
  // The current list can be unchanged while a track removed by the original
  // edit has been re-imported under a different origin. Check the target too,
  // under the same lock, before deleting entries or accepting a no-op.
  if (op.expect_result_revision !== undefined && revision !== op.expect_result_revision) {
    return err("playlist_changed",
      "The requested track ids no longer resolve to the expected origins. Review the tracks before retrying.");
  }
  if (revision !== op.revision) {
    db.prepare("DELETE FROM PlaylistEntity WHERE listId=?").run(id);
    const failure = insertEntries(db, id, title, refs);
    if (failure) return failure;
    db.prepare("UPDATE Playlist SET lastEditTime=datetime('now') WHERE id=?").run(id);
    undo.push({ tool: "replace_playlist", arguments: {
      playlist_id: id, revision, expect_result_revision: op.revision, track_ids: old.map(e => e.localId),
    } });
  }
  return { action: op.action, playlist_id: id, title, before: old.length, after: refs.length, revision };
}

export async function writePlaylists(
  path: string, uuid: string, operations: Operation[],
  opts: { backupDir: string; dryRun?: boolean; beforeLock?: () => void },
) {
  if (hasHotJournal(path)) return libraryNeedsRecovery();
  const parsed = Operations.safeParse(operations);
  if (!parsed.success || operations.reduce((n, op) => n + op.track_ids.length, 0) > 50_000) {
    return err("invalid_argument", "Use 1–100 playlist operations, at most 10,000 tracks each and 50,000 total.");
  }
  return withWriteTransaction(path, uuid, "playlist batch", opts, db => {
    const changes: Change[] = [];
    const undo: UndoStep[] = [];
    const targets = new Set<number>();
    for (const [i, op] of parsed.data.entries()) {
      if (op.action === "replace" && targets.has(op.playlist_id)) {
        return err("invalid_argument", "A playlist can only be targeted once.", { operation_index: i + 1 });
      }
      const result = applyOne(db, op, undo);
      if (isEngineError(result)) return { ...result, operation_index: i + 1 };
      targets.add(result.playlist_id);
      changes.push(result);
    }
    const created = changes.filter(c => c.action === "create").map(c => c.playlist_id);
    return { changes, undo: undo.reverse(), undo_complete: !created.length,
      ...(created.length ? { undo_note: `Delete newly created playlists in Engine DJ (ids: ${created.join(", ")}).` } : {}) };
  });
}
