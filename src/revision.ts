import { createHash } from "node:crypto";

// Local row ids can change on import. Use Engine's ordered origin pairs,
// including unresolved ones, across the entire list, not just this page.
export function playlistRevision(id: number, entries: readonly { databaseUuid: string | null; trackId: number }[]) {
  return createHash("sha256").update(JSON.stringify([
    id, entries.map(e => [e.databaseUuid, e.trackId]),
  ])).digest("hex");
}
