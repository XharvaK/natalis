// Reads one file from the Lar's home folder for something the body sends or keeps. The file is opened once, without
// following a link, and every check after that is made on the open file: its kind, its real place inside the home and
// its size. A background job that swaps the path for a link, or grows the file, after the open cannot change what is
// read. On Linux the open file's real path comes from /proc/self/fd; elsewhere the path is resolved and must lead to
// the same file that was opened.

import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export type HomeFileRead =
  | { ok: true; bytes: Buffer; real: string }
  | { ok: false; why: "missing" | "link" | "not_a_file" | "outside" }
  | { ok: false; why: "too_large"; size: number };

/** Undefined flags (O_NOFOLLOW and O_NONBLOCK on Windows) count as none. */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** True when real is a path strictly inside homeReal. */
export function isInsideHome(real: string, homeReal: string): boolean {
  const inside = relative(homeReal, real);
  return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * Reads path, which must be a regular file inside homeReal (an already resolved home folder) and at most maxBytes long.
 * A link at the path is refused as a link; a link higher up is fine only when the file it leads to is inside the home.
 * The size is checked on the open file and again on the bytes read, so a file that grows after the check is refused.
 */
export function readHomeFile(homeReal: string, path: string, maxBytes: number): HomeFileRead {
  let fd: number;
  try {
    fd = openSync(path, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, why: code === "ELOOP" ? "link" : code === "EISDIR" ? "not_a_file" : "missing" };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { ok: false, why: "not_a_file" };
    const real = openedRealPath(fd, path, opened);
    if (real === undefined || !isInsideHome(real, homeReal)) return { ok: false, why: "outside" };
    if (opened.size > maxBytes) return { ok: false, why: "too_large", size: opened.size };
    // One byte past the cap is read, so a file grown since fstat shows itself.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const got = readSync(fd, buffer, length, buffer.length - length, length);
      if (got === 0) break;
      length += got;
    }
    if (length > maxBytes) return { ok: false, why: "too_large", size: Math.max(length, fstatSync(fd).size) };
    // A copy of just the bytes read, so the 8 MiB buffer is not kept alive by a small file.
    return { ok: true, bytes: Buffer.from(buffer.subarray(0, length)), real };
  } finally {
    closeSync(fd);
  }
}

function openedRealPath(fd: number, path: string, opened: ReturnType<typeof fstatSync>): string | undefined {
  try {
    if (process.platform === "linux") return readlinkSync(`/proc/self/fd/${fd}`);
    const real = realpathSync(path);
    const found = statSync(real);
    return found.dev === opened.dev && found.ino === opened.ino ? real : undefined;
  } catch {
    return undefined;
  }
}
