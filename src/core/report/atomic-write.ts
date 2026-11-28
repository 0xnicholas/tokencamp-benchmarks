import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Writes a file atomically: the bytes land in a sibling temp file first, then
 * rename over the target. rename(2) is atomic on POSIX, so a crash mid-write
 * leaves the previous target intact.
 *
 * The published artifacts must never be observed half-written: a truncated
 * `runs.json` would brick every later append (the index refuses to touch a
 * malformed body), and a truncated `report.json` would be served as the
 * contract. Same-directory temp keeps the rename on one filesystem.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(tempPath, content);
    renameSync(tempPath, filePath);
  } finally {
    // After a successful rename the temp path no longer exists; force covers
    // the failed-write path so an aborted publish leaves no litter behind.
    rmSync(tempPath, { force: true });
  }
}
