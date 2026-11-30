// NB-3: a picture swapped for a link after keep_picture's checks must never put a host file on the shelf.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext, WorldBody } from "../../contracts.js";

const hook: { path?: string; swap?: () => void } = {};
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    realpathSync: Object.assign((path: fs.PathLike, options?: unknown) => {
      const out = (real.realpathSync as (p: fs.PathLike, o?: unknown) => string)(path, options);
      if (hook.swap && String(path) === hook.path) {
        const swap = hook.swap;
        hook.swap = undefined;
        swap();
      }
      return out;
    }, { native: real.realpathSync.native }),
  };
});

const { createSandboxWorld } = await import("./sandbox-world.js");
const { privacyBody } = await import("../../testing/privacy-body.js");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "natalis-picture-race-"));
  fs.mkdirSync(join(dir, "checkout"));
  fs.mkdirSync(join(dir, "home", "plots"), { recursive: true });
});
afterEach(() => {
  hook.swap = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A PNG signature and a few bytes. */
function png(tail: number[]): Buffer {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...tail]);
}

async function keepPictureTool(kept: Uint8Array[]) {
  const world = createSandboxWorld({
    dir,
    config: { timeoutSeconds: 120, maxTimeoutSeconds: 900, network: "host" },
    bodyDir: join(dir, "checkout"),
    spawn: (() => {
      throw new Error("no process in this test");
    }) as never,
    platform: "linux",
    locateBwrap: () => "/usr/bin/bwrap",
    locatePasta: () => "/usr/bin/pasta",
    locateIp: () => "/usr/sbin/ip",
    killGroup: () => {},
    hostAddresses: { current: () => [], refresh: async () => undefined, publicState: () => "known" },
  });
  const base = privacyBody(dir);
  const body: WorldBody = {
    keepPicture(input) {
      kept.push(input.bytes);
      return { id: "m-ABCD2345", mime: "image/png", bytes: input.bytes.length, name: input.name };
    },
    outwardHold: base.outwardHold,
  };
  await world.start(() => undefined, body);
  const tool = world.tools().find((item) => item.spec.name === "keep_picture");
  if (tool === undefined) throw new Error("no keep_picture tool");
  return tool;
}

const context = { thread: "test", turnId: "t1", nowMs: 0 } as unknown as ToolContext;

describe("keep_picture and a file changed after its checks (NB-3)", () => {
  it.skipIf(process.platform === "win32")("never keeps a host file when the picture becomes a link after the checks", async () => {
    const kept: Uint8Array[] = [];
    const tool = await keepPictureTool(kept);
    const picture = join(dir, "home", "plots", "week.png");
    fs.writeFileSync(picture, png([1, 2, 3]));
    const outside = join(dir, "host-picture.png");
    fs.writeFileSync(outside, png([9, 9, 9, 9]));
    hook.path = picture;
    hook.swap = () => {
      fs.rmSync(picture);
      fs.symlinkSync(outside, picture);
    };
    await tool.run({ path: "plots/week.png" }, context);
    expect(kept.map((bytes) => Buffer.from(bytes).toString("hex"))).not.toContain(fs.readFileSync(outside).toString("hex"));
  });
});
