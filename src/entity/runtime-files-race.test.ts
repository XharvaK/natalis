// NB-3: a say file swapped for a link, or grown past the cap, after its checks must never send other bytes.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPort, SayFile, World } from "../contracts.js";
import type { EntityConfig } from "./config.js";

/** One armed step: after the real call on the named path (or on an open file with that inode), run the swap once. */
const hook: { path?: string; ino?: number; swap?: () => void } = {};
function fire(): void {
  const swap = hook.swap;
  hook.swap = undefined;
  swap?.();
}
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    realpathSync: Object.assign((path: fs.PathLike, options?: unknown) => {
      const out = (real.realpathSync as (p: fs.PathLike, o?: unknown) => string)(path, options);
      if (hook.swap && hook.path !== undefined && String(path) === hook.path) fire();
      return out;
    }, { native: real.realpathSync.native }),
    statSync: (path: fs.PathLike, options?: unknown) => {
      const out = (real.statSync as (p: fs.PathLike, o?: unknown) => fs.Stats)(path, options);
      if (hook.swap && hook.ino !== undefined && out?.ino === hook.ino) fire();
      return out;
    },
    fstatSync: (fd: number, options?: unknown) => {
      const out = (real.fstatSync as (f: number, o?: unknown) => fs.Stats)(fd, options);
      if (hook.swap && hook.ino !== undefined && out?.ino === hook.ino) fire();
      return out;
    },
  };
});

const { ScriptedModel, call, reply } = await import("../testing/scripted-model.js");
const { createCliWorld } = await import("../worlds/cli.js");
const { openEntity } = await import("./runtime.js");
type Entity = Awaited<ReturnType<typeof openEntity>>;

const MODEL_URL = ["http://", ["127", "0", "0", "1"].join("."), ":9/v1"].join("");
const CONFIG: EntityConfig = {
  name: "Iris",
  timeZone: "UTC",
  model: { baseUrl: MODEL_URL, model: "scripted", contextTokens: 32_000 },
  ceiling: { maxModelCalls: 10, maxToolCalls: 20 },
  owner: { alias: "owner" },
};
const DM = "discord:dm:mara";
const CAP = 8 * 1024 * 1024;

let root: string;
let dir: string;
let templateRoot: string;
const opened: Entity[] = [];

beforeAll(async () => {
  templateRoot = fs.mkdtempSync(join(tmpdir(), "natalis-files-race-template-"));
  const entity = await openEntity({ dir: join(templateRoot, "seeded"), config: CONFIG, model: new ScriptedModel([]), worlds: [createCliWorld({ onSay: () => {} })] });
  await entity.stop();
}, 60_000);
afterAll(() => {
  fs.rmSync(templateRoot, { recursive: true, force: true, maxRetries: 5 });
});
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "natalis-files-race-"));
  dir = join(root, "iris");
});
afterEach(async () => {
  hook.swap = undefined;
  hook.path = undefined;
  hook.ino = undefined;
  await Promise.allSettled(opened.map((entity) => entity.stop()));
  opened.length = 0;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function recordingWorld(): { world: World; sent: SayFile[][] } {
  const sent: SayFile[][] = [];
  const world: World = {
    id: "discord",
    async start() {},
    async stop() {},
    async say(_place, _text, options) {
      sent.push(options?.files ?? []);
      return { ok: true, summary: "Delivered.", data: { refs: ["m43"] } };
    },
    isOwnerPlace: () => false,
    tools: () => [],
    now: () => "discord is open.",
  };
  return { world, sent };
}

async function sayFileTurn(arm: (file: string) => void): Promise<SayFile[][]> {
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(join(templateRoot, "seeded", "notebook"), join(dir, "notebook"), { recursive: true });
  const fake = recordingWorld();
  const model: ModelPort = new ScriptedModel([
    reply({ toolCalls: [call("say", { place: DM, text: "Read this.", files: ["notes/essay.md"] })] }),
    reply({ toolCalls: [call("end_turn")] }),
  ]);
  const cli = createCliWorld({ onSay: () => {} });
  const entity = await openEntity({ dir, config: CONFIG, model, worlds: [cli, fake.world] });
  opened.push(entity);
  await entity.start();
  const file = join(dir, "home", "notes", "essay.md");
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, "A short essay.\n", "utf8");
  arm(fs.realpathSync(file));
  cli.send("Send your essay.");
  await entity.idle();
  return fake.sent;
}

describe("say files and a file changed after its checks (NB-3)", () => {
  it.skipIf(process.platform === "win32")("never sends a host file when the home file becomes a link after the checks", async () => {
    const outside = join(root, "host-secret.bin");
    fs.writeFileSync(outside, Buffer.from([0, 1, 2, 3, 0x48, 0x4f, 0x53, 0x54]));
    const sent = await sayFileTurn((file) => {
      hook.path = file;
      hook.ino = fs.statSync(file).ino;
      hook.swap = () => {
        fs.rmSync(file);
        fs.symlinkSync(outside, file);
      };
    });
    const bytes = sent.flat().map((item) => Buffer.from(item.bytes).toString("hex"));
    expect(bytes).not.toContain(fs.readFileSync(outside).toString("hex"));
  });

  it("never sends more than 8 MiB when the file grows after its size was checked", async () => {
    const sent = await sayFileTurn((file) => {
      hook.ino = fs.statSync(file).ino;
      hook.swap = () => fs.appendFileSync(file, Buffer.alloc(CAP));
    });
    for (const item of sent.flat()) expect(item.bytes.length).toBeLessThanOrEqual(CAP);
  });
});
