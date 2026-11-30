import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHomeFile } from "./home-file.js";

let dir: string;
let home: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "natalis-home-file-")));
  home = join(dir, "home");
  mkdirSync(join(home, "notes"), { recursive: true });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readHomeFile (NB-3)", () => {
  it("reads a regular file inside the home and gives its real path", () => {
    writeFileSync(join(home, "notes", "a.md"), "hello");
    const read = readHomeFile(home, join(home, "notes", "a.md"), 100);
    expect(read).toEqual({ ok: true, bytes: Buffer.from("hello"), real: join(home, "notes", "a.md") });
  });

  it("refuses a missing file and a folder", () => {
    expect(readHomeFile(home, join(home, "gone.md"), 100)).toEqual({ ok: false, why: "missing" });
    expect(readHomeFile(home, join(home, "notes"), 100)).toEqual({ ok: false, why: "not_a_file" });
  });

  it("refuses a file over the cap, and one exactly at the cap is read", () => {
    writeFileSync(join(home, "big.bin"), Buffer.alloc(11));
    expect(readHomeFile(home, join(home, "big.bin"), 10)).toEqual({ ok: false, why: "too_large", size: 11 });
    writeFileSync(join(home, "fits.bin"), Buffer.alloc(10));
    const read = readHomeFile(home, join(home, "fits.bin"), 10);
    expect(read.ok && read.bytes.length).toBe(10);
  });

  it.skipIf(process.platform === "win32")("refuses a link at the path, even one into the home", () => {
    writeFileSync(join(home, "notes", "a.md"), "hello");
    symlinkSync(join(home, "notes", "a.md"), join(home, "link.md"));
    expect(readHomeFile(home, join(home, "link.md"), 100)).toEqual({ ok: false, why: "link" });
  });

  it.skipIf(process.platform === "win32")("refuses a file reached through a linked folder that leads out of the home", () => {
    mkdirSync(join(dir, "outside"));
    writeFileSync(join(dir, "outside", "host.txt"), "host");
    symlinkSync(join(dir, "outside"), join(home, "away"));
    expect(readHomeFile(home, join(home, "away", "host.txt"), 100)).toEqual({ ok: false, why: "outside" });
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe without waiting on it", () => {
    const made = spawn("mkfifo", [join(home, "pipe")]);
    return new Promise<void>((resolve, reject) => {
      made.on("error", reject);
      made.on("exit", () => {
        try {
          expect(readHomeFile(home, join(home, "pipe"), 100)).toEqual({ ok: false, why: "not_a_file" });
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  });

  it.skipIf(process.platform !== "linux")("holds against a live loop that flips the file between a file and a link out of the home (3 s)", async () => {
    const outside = join(dir, "host-secret.txt");
    writeFileSync(outside, "HOST SECRET");
    const file = join(home, "notes", "a.md");
    writeFileSync(file, "home words");
    const flip = spawn("sh", ["-c", `while :; do rm -f '${file}'; echo 'home words' > '${file}'; rm -f '${file}'; ln -s '${outside}' '${file}'; done`], { stdio: "ignore" });
    const leaked: string[] = [];
    try {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        const read = readHomeFile(home, file, 100);
        if (read.ok && read.bytes.toString().includes("HOST")) leaked.push(read.real);
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      flip.kill("SIGKILL");
    }
    expect(leaked).toEqual([]);
  }, 15_000);
});
