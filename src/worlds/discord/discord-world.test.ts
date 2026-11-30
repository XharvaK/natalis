import { whenText } from "../../entity/when.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageFlags } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Receipt, Tool, ToolContext, World, WorldEvent } from "../../contracts.js";
import {
  createDiscordWorld,
  splitForDiscord,
  voiceMessagePayload,
  type DiscordWorldOptions,
  type OutboundVoice,
  type PlatformAttachment,
  type PlatformClient,
  type PlatformEdit,
  type PlatformMention,
  type PlatformMessage,
  type PlatformPresence,
  type PlatformReaction,
  type PlatformTyping,
  type PlatformVoice,
} from "./discord-world.js";
import { openShelf, PICTURE_BYTES_MAX, shelfBody } from "../../media/shelf.js";
import { FILE_BYTES_MAX } from "./files.js";
import { CONTACTS_FILE, writeContacts } from "../../entity/contacts.js";
import { VoiceError, type HeardVoiceMessage, type MadeVoiceMessage, type VoiceMessages } from "../../voice/voice-messages.js";

// Every id here is invented. Tokens are built from parts so no token-shaped literal sits in the source.
const OWNER = "5".repeat(18);
const SELF = "4".repeat(18);
const MARA = "6".repeat(18);
const BOT = "7".repeat(18);
const GENERAL = "8".repeat(18);
const OFF_TOPIC = "2".repeat(18);
const DM_OWNER = "9".repeat(18);
const DM_MARA = "3".repeat(18);
const MSG_MARA = "1".repeat(18);
const CDN_ATTACHMENT = "0".repeat(18);
const EMOJI_ID = "1".repeat(17) + "2";
const FAKE_IDS = [OWNER, SELF, MARA, BOT, GENERAL, OFF_TOPIC, DM_OWNER, DM_MARA, MSG_MARA, CDN_ATTACHMENT, EMOJI_ID];
const TOKEN = ["fake", "bot", "token"].join(".");
const CDN_URL = `https://cdn.discordapp.com/attachments/${GENERAL}/${CDN_ATTACHMENT}/pic.png?ex=abc&hm=def`;

type SentRecord = { channelId: string; text: string; replyTo: string | null; id: string; mentions: string[] };
type SentVoiceRecord = {
  channelId: string;
  bytes: Uint8Array;
  durationSecs: number;
  waveform: string;
  replyTo: string | null;
  id: string;
};

type Fake = {
  client: PlatformClient;
  sent: SentRecord[];
  voices: SentVoiceRecord[];
  reactions: Array<{ channelId: string; messageId: string; emoji: string }>;
  /** Pictures sent with a message: the channel, the name Discord gets, and the size. */
  uploads: Array<{ channelId: string; name: string; bytes: number }>;
  history: PlatformMessage[];
  historyFailures?: number;
  /** Per send: null succeeds, an Error fails that call. Consumed in order. */
  sendScript: Array<Error | null>;
  sendVoiceError: Error | null;
  loginError: Error | null;
  reactError: Error | null;
  logouts: number;
  /** The texts setStatus was called with. */
  statuses: string[];
  statusError: Error | null;
  /** The channel ids sendTyping was called with. */
  typing: string[];
  sendTypingError: Error | null;
  deliver(message: PlatformMessage): void;
  fireReaction(reaction: PlatformReaction): void;
  fireEdit(edit: PlatformEdit): void;
  firePresence(presence: PlatformPresence): void;
  fireVoice(voice: PlatformVoice): void;
  fireTyping(typing: PlatformTyping): void;
};

function fakeClient(): Fake {
  const handlers: Array<(message: PlatformMessage) => void> = [];
  const reactionHandlers: Array<(reaction: PlatformReaction) => void> = [];
  const editHandlers: Array<(edit: PlatformEdit) => void> = [];
  const presenceHandlers: Array<(presence: PlatformPresence) => void> = [];
  const voiceHandlers: Array<(voice: PlatformVoice) => void> = [];
  const typingHandlers: Array<(typing: PlatformTyping) => void> = [];
  let seq = 0;
  const fake: Fake = {
    client: undefined as unknown as PlatformClient,
    sent: [],
    voices: [],
    reactions: [],
    uploads: [],
    history: [],
    sendScript: [],
    sendVoiceError: null,
    loginError: null,
    reactError: null,
    logouts: 0,
    statuses: [],
    statusError: null,
    typing: [],
    sendTypingError: null,
    deliver(message) {
      for (const handler of handlers) handler(message);
    },
    fireReaction(reaction) {
      for (const handler of reactionHandlers) handler(reaction);
    },
    fireEdit(edit) {
      for (const handler of editHandlers) handler(edit);
    },
    firePresence(presence) {
      for (const handler of presenceHandlers) handler(presence);
    },
    fireVoice(voice) {
      for (const handler of voiceHandlers) handler(voice);
    },
    fireTyping(typing) {
      for (const handler of typingHandlers) handler(typing);
    },
  };
  fake.client = {
    async login() {
      if (fake.loginError) throw fake.loginError;
      return { id: SELF, displayName: "Natalis" };
    },
    async logout() {
      fake.logouts += 1;
    },
    onMessage(handler) {
      handlers.push(handler);
    },
    onReaction(handler) {
      reactionHandlers.push(handler);
    },
    onEdit(handler) {
      editHandlers.push(handler);
    },
    onPresence(handler) {
      presenceHandlers.push(handler);
    },
    onVoice(handler) {
      voiceHandlers.push(handler);
    },
    onTyping(handler) {
      typingHandlers.push(handler);
    },
    async fetchRoom(channelId) {
      if (channelId === GENERAL) return { name: "general" };
      if (channelId === OFF_TOPIC) return { name: "off-topic" };
      return null;
    },
    async openDm(userId) {
      return userId === OWNER ? DM_OWNER : DM_MARA;
    },
    async send(channelId, text, replyTo, mentionUserIds = [], files = []) {
      const scripted = fake.sendScript.shift();
      if (scripted) throw scripted;
      seq += 1;
      const id = `30${String(seq).padStart(16, "0")}`;
      fake.sent.push({ channelId, text, replyTo, id, mentions: mentionUserIds });
      for (const file of files) fake.uploads.push({ channelId, name: file.name, bytes: file.bytes.length });
      return id;
    },
    async sendVoice(channelId, voice, replyToMessageId) {
      if (fake.sendVoiceError) throw fake.sendVoiceError;
      seq += 1;
      const id = `30${String(seq).padStart(16, "0")}`;
      fake.voices.push({
        channelId,
        bytes: voice.bytes,
        durationSecs: voice.durationSecs,
        waveform: voice.waveform,
        replyTo: replyToMessageId,
        id,
      });
      return id;
    },
    async react(channelId, messageId, emoji) {
      if (fake.reactError) throw fake.reactError;
      fake.reactions.push({ channelId, messageId, emoji });
    },
    async history(channelId, limit) {
      if (fake.historyFailures !== undefined && fake.historyFailures > 0) {
        fake.historyFailures -= 1;
        throw new Error("socket hang up");
      }
      return fake.history.filter((message) => message.channelId === channelId).slice(0, limit);
    },
    async setStatus(text) {
      if (fake.statusError) throw fake.statusError;
      fake.statuses.push(text);
    },
    async sendTyping(channelId) {
      if (fake.sendTypingError) throw fake.sendTypingError;
      fake.typing.push(channelId);
    },
  };
  return fake;
}

/** A fake voice organ: resting, make and hear are set by each test; its calls are recorded. */
type FakeVoice = {
  voice: VoiceMessages;
  made: string[];
  heard: Uint8Array[];
  resting: string | undefined;
  make: ((text: string) => Promise<MadeVoiceMessage>) | undefined;
  hear: ((bytes: Uint8Array) => Promise<HeardVoiceMessage>) | undefined;
};

function fakeVoice(): FakeVoice {
  const fake: FakeVoice = {
    voice: {
      resting: () => fake.resting,
      async make(text) {
        fake.made.push(text);
        if (fake.make) return fake.make(text);
        return { ogg: Uint8Array.from([1, 2, 3, 4]), seconds: 7.2, waveform: "AAAA", skipped: [] };
      },
      async hear(bytes) {
        fake.heard.push(bytes);
        if (fake.hear) return fake.hear(bytes);
        return { text: "See you at nine.", seconds: 7.2, heardSeconds: 7.2, model: "fake" };
      },
    },
    made: [],
    heard: [],
    resting: undefined,
    make: undefined,
    hear: undefined,
  };
  return fake;
}

let idSeq = 0;
function incoming(input: {
  id?: string;
  channelId?: string;
  channelKind?: PlatformMessage["channelKind"];
  channelName?: string | null;
  author: { id: string; displayName: string; bot?: boolean };
  content: string;
  attachments?: PlatformAttachment[];
  mentionedUsers?: PlatformMention[];
  replyTo?: string | null;
  createdAtMs?: number;
  voice?: boolean;
}): PlatformMessage {
  idSeq += 1;
  const kind = input.channelKind ?? "room";
  return {
    id: input.id ?? `20${String(idSeq).padStart(16, "0")}`,
    channelId: input.channelId ?? (kind === "dm" ? (input.author.id === OWNER ? DM_OWNER : DM_MARA) : GENERAL),
    channelKind: kind,
    channelName: input.channelName !== undefined ? input.channelName : kind === "room" ? "general" : null,
    author: { id: input.author.id, displayName: input.author.displayName, bot: input.author.bot ?? false },
    content: input.content,
    createdAtMs: input.createdAtMs ?? Date.now(),
    attachments: input.attachments ?? [],
    mentionedUsers: input.mentionedUsers ?? [],
    replyToMessageId: input.replyTo ?? null,
    voice: input.voice,
  };
}

const OWNER_AUTHOR = { id: OWNER, displayName: "Xharv" };
const MARA_AUTHOR = { id: MARA, displayName: "Mara" };

let dir: string;
let aliasesPath: string;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), "natalis-discord-"));
  aliasesPath = join(dir, "aliases.json");
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** A fetch that answers 404 unless a test says otherwise, so no test reaches the network. */
const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;

async function startWorld(extra: Partial<DiscordWorldOptions> = {}) {
  const fake = fakeClient();
  const world = createDiscordWorld({
    token: TOKEN,
    ownerUserId: OWNER,
    rooms: [GENERAL],
    aliasesPath,
    contactsPath: join(dir, CONTACTS_FILE),
    client: fake.client,
    fetch: notFound,
    ...extra,
  });
  const events: WorldEvent[] = [];
  const shelf = openShelf(join(dir, "media"));
  await world.start((event) => {
    events.push(event);
  }, shelfBody(shelf, () => Date.now()));
  return { world, fake, events, shelf };
}

/** The tool, called with a context the world never reads (it takes its place from the arguments). */
function toolNamed(world: World, name: string): { run(args: Record<string, unknown>): Promise<Receipt> } {
  const tool: Tool | undefined = world.tools().find((candidate) => candidate.spec.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const context = {} as ToolContext;
  return { run: (args) => tool.run(args, context) };
}

/** The refs file the world keeps beside the aliases file. */
function refsFilePath(): string {
  return aliasesPath.replace(/\.json$/i, "") + ".refs.json";
}

/** The day's count of pictures, files and voice messages from others. */
function picturesFilePath(): string {
  return aliasesPath.replace(/\.json$/i, "") + ".pictures.json";
}

/** A reaction from the fake client, with the fields the world reads. */
function reactionOf(input: {
  channelId: string;
  channelKind?: PlatformReaction["channelKind"];
  messageId: string;
  messageAuthorId?: string | null;
  userId: string;
  userDisplayName: string;
  userBot?: boolean;
  emoji?: string;
  added?: boolean;
}): PlatformReaction {
  return {
    channelId: input.channelId,
    channelKind: input.channelKind ?? "dm",
    messageId: input.messageId,
    messageAuthorId: input.messageAuthorId ?? null,
    userId: input.userId,
    userDisplayName: input.userDisplayName,
    userBot: input.userBot ?? false,
    emoji: input.emoji ?? "❤️",
    added: input.added ?? true,
  };
}

/** One of her own sent messages in the owner's DM, with the ref the world gave it. */
async function herDmMessage(world: World, fake: Fake): Promise<{ ref: string; id: string }> {
  const receipt = await world.say("discord:dm:owner", "her line");
  const refs = (receipt.data?.refs as string[] | undefined) ?? [];
  const sent = fake.sent[fake.sent.length - 1];
  return { ref: refs[0] ?? "", id: sent?.id ?? "" };
}

describe("reactions", () => {
  it("turns the owner's reaction to her message into a quiet owner event", async () => {
    const { world, fake, events } = await startWorld();
    const { id } = await herDmMessage(world, fake);
    fake.fireReaction(
      reactionOf({
        channelId: DM_OWNER,
        channelKind: "dm",
        messageId: id,
        messageAuthorId: SELF,
        userId: OWNER,
        userDisplayName: "Xharv",
      }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      world: "discord",
      place: "discord:dm:owner",
      actor: "owner",
      source: "owner",
      wake: false,
      text: "owner reacted ❤️ to your message m1.",
      data: {
        sense: { kind: "reaction", ref: "m1", emoji: "❤️", mine: true, added: true },
        messageRef: "m1",
      },
    });
  });

  it("turns a removed reaction into a 'took back' row with added false", async () => {
    const { world, fake, events } = await startWorld();
    const { id } = await herDmMessage(world, fake);
    const base = {
      channelId: DM_OWNER,
      channelKind: "dm" as const,
      messageId: id,
      messageAuthorId: SELF,
      userId: OWNER,
      userDisplayName: "Xharv",
    };
    fake.fireReaction(reactionOf({ ...base, added: true }));
    fake.fireReaction(reactionOf({ ...base, added: false }));
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      text: "owner took back ❤️ on your message m1.",
      wake: false,
      data: {
        sense: { kind: "reaction", ref: "m1", emoji: "❤️", mine: true, added: false },
        messageRef: "m1",
      },
    });
  });

  it("makes nothing from a reaction on a message with no ref, and writes no new ref", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "a line" }));
    await vi.advanceTimersByTimeAsync(1500);
    const before = readFileSync(refsFilePath(), "utf8");
    fake.fireReaction(
      reactionOf({
        channelId: GENERAL,
        channelKind: "room",
        messageId: "1".repeat(17) + "9",
        messageAuthorId: MARA,
        userId: MARA,
        userDisplayName: "Mara",
      }),
    );
    expect(events).toHaveLength(1);
    expect(readFileSync(refsFilePath(), "utf8")).toBe(before);
  });

  it("makes nothing from a room it does not live in, a DM stranger, or her own reaction", async () => {
    writeFileSync(
      refsFilePath(),
      JSON.stringify({
        version: 1,
        seq: 2,
        refs: {
          m1: [OFF_TOPIC, "1".repeat(16) + "23"],
          m2: [DM_MARA, MSG_MARA],
        },
      }),
    );
    const { world, fake, events } = await startWorld();
    fake.fireReaction(
      reactionOf({
        channelId: OFF_TOPIC,
        channelKind: "room",
        messageId: "1".repeat(16) + "23",
        messageAuthorId: MARA,
        userId: MARA,
        userDisplayName: "Mara",
      }),
    );
    fake.fireReaction(
      reactionOf({
        channelId: DM_MARA,
        channelKind: "dm",
        messageId: MSG_MARA,
        messageAuthorId: MARA,
        userId: MARA,
        userDisplayName: "Mara",
      }),
    );
    const { id } = await herDmMessage(world, fake);
    fake.fireReaction(
      reactionOf({
        channelId: DM_OWNER,
        channelKind: "dm",
        messageId: id,
        messageAuthorId: SELF,
        userId: SELF,
        userDisplayName: "Natalis",
        userBot: true,
      }),
    );
    expect(events).toHaveLength(0);
  });

  it("drops a guest's reactions past the guest limit", async () => {
    const { world, fake, events } = await startWorld({ guestLimit: { messages: 1, perMs: 20_000 } });
    const receipt = await world.say("discord:room:general", "her line");
    const refs = (receipt.data?.refs as string[] | undefined) ?? [];
    const id = fake.sent[fake.sent.length - 1]?.id ?? "";
    const reaction = reactionOf({
      channelId: GENERAL,
      channelKind: "room",
      messageId: id,
      messageAuthorId: SELF,
      userId: MARA,
      userDisplayName: "Mara",
    });
    fake.fireReaction(reaction);
    fake.fireReaction(reaction);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      place: "discord:room:general",
      actor: "mara",
      source: "outside",
      text: `mara reacted ❤️ to your message ${refs[0]}.`,
      data: { sense: { kind: "reaction", ref: refs[0], mine: true, added: true } },
    });
  });
});

describe("edits", () => {
  it("turns an edit of a known message into one woke event, once per edit time", async () => {
    const { fake, events } = await startWorld();
    const message = incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "before" });
    fake.deliver(message);
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(1);

    fake.fireEdit({ ...message, content: "after", editedAtMs: 1000 });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      place: "discord:room:general",
      actor: "mara",
      source: "outside",
      text: "mara edited m1: after",
      wake: true,
      data: { messageRef: "m1", edited: true },
    });
    expect(events[1]?.data).not.toHaveProperty("sense");

    fake.fireEdit({ ...message, content: "again", editedAtMs: 1000 });
    expect(events).toHaveLength(2);

    fake.fireEdit({ ...message, content: "a link preview loaded", editedAtMs: null });
    expect(events).toHaveLength(2);

    fake.fireEdit({
      ...incoming({ id: "1".repeat(17) + "9", author: MARA_AUTHOR, content: "never seen" }),
      editedAtMs: 2000,
    });
    expect(events).toHaveLength(2);
  });

  it("does not wake the Lar for a bot's edit", async () => {
    const { fake, events } = await startWorld();
    const message = incoming({ author: { id: BOT, displayName: "Crier", bot: true }, content: "before" });
    fake.deliver(message);
    await vi.advanceTimersByTimeAsync(1500);
    fake.fireEdit({ ...message, content: "after", editedAtMs: 1000 });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ actor: "crier", text: "crier edited m1: after", wake: false });
  });
});

describe("the summoner's presence", () => {
  it("makes nothing from presence when it is off, and leaves the now line without a status", async () => {
    const { world, fake, events } = await startWorld();
    fake.firePresence({ userId: OWNER, status: "online", game: "Chess", music: null });
    expect(events).toHaveLength(0);
    expect(world.now()).not.toContain("Your summoner:");
  });

  it("takes what Discord held before the first change as the baseline, so that change makes a row", async () => {
    const { world, fake, events } = await startWorld({ presence: true });

    fake.firePresence({
      userId: OWNER,
      status: "idle",
      game: null,
      music: null,
      before: { status: "online", game: null, music: null },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      text: "Your summoner went idle.",
      data: { sense: { kind: "status", status: "idle", cameOnline: false } },
    });
    expect(world.now()).toContain("Your summoner: idle.");
  });

  it("keeps a baseline, makes rows for status and game changes, and keeps music on the board", async () => {
    const { world, fake, events } = await startWorld({ presence: true });

    fake.firePresence({ userId: OWNER, status: "online", game: null, music: null });
    expect(events).toHaveLength(0);
    expect(world.now()).toContain("Your summoner: online.");

    fake.firePresence({ userId: OWNER, status: "offline", game: null, music: null });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      place: "discord:dm:owner",
      actor: "owner",
      source: "body",
      wake: false,
      text: "Your summoner went offline.",
      data: { sense: { kind: "status", status: "offline", cameOnline: false } },
    });

    fake.firePresence({ userId: OWNER, status: "online", game: null, music: null });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      text: "Your summoner came online.",
      data: { sense: { kind: "status", status: "online", cameOnline: true } },
    });

    fake.firePresence({ userId: OWNER, status: "idle", game: null, music: null });
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      text: "Your summoner went idle.",
      data: { sense: { kind: "status", status: "idle", cameOnline: false } },
    });

    fake.firePresence({ userId: OWNER, status: "online", game: null, music: null });
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({
      text: "Your summoner is back online.",
      data: { sense: { kind: "status", status: "online", cameOnline: false } },
    });

    fake.firePresence({ userId: OWNER, status: "dnd", game: null, music: null });
    expect(events).toHaveLength(5);
    expect(events[4]).toMatchObject({
      text: "Your summoner set do not disturb.",
      data: { sense: { kind: "status", status: "dnd", cameOnline: false } },
    });

    fake.firePresence({ userId: OWNER, status: "online", game: null, music: null });
    expect(events).toHaveLength(6);
    expect(events[5]).toMatchObject({
      text: "Your summoner is back online.",
      data: { sense: { kind: "status", status: "online", cameOnline: false } },
    });

    fake.firePresence({ userId: OWNER, status: "online", game: "The Sims 4", music: null });
    expect(events).toHaveLength(7);
    expect(events[6]).toMatchObject({
      text: "Your summoner started playing The Sims 4.",
      data: { sense: { kind: "game", game: "The Sims 4", started: true } },
    });
    expect(world.now()).toContain("playing The Sims 4 for ");

    fake.firePresence({ userId: OWNER, status: "online", game: "Chess", music: null });
    expect(events).toHaveLength(9);
    expect(events[7]).toMatchObject({
      text: "Your summoner stopped playing The Sims 4.",
      data: { sense: { kind: "game", game: "The Sims 4", started: false } },
    });
    expect(events[8]).toMatchObject({
      text: "Your summoner started playing Chess.",
      data: { sense: { kind: "game", game: "Chess", started: true } },
    });

    fake.firePresence({ userId: OWNER, status: "online", game: "Chess", music: { track: "T", artist: "A" } });
    expect(events).toHaveLength(9);
    expect(world.now()).toContain("listening to T by A");

    const before = world.now();
    fake.firePresence({ userId: MARA, status: "offline", game: null, music: null });
    expect(events).toHaveLength(9);
    expect(world.now()).toBe(before);
  });
});

describe("the summoner's voice state", () => {
  it("makes rows for joins, moves and leaves even with presence off, and ignores anyone else", async () => {
    const { world, fake, events } = await startWorld();

    fake.fireVoice({ userId: OWNER, before: null, after: { channelName: "General", othersCount: 2 } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      place: "discord:dm:owner",
      actor: "owner",
      source: "body",
      wake: false,
      text: "Your summoner joined the voice channel General, with 2 others there.",
      data: { sense: { kind: "voice", joined: true } },
    });
    expect(world.now()).toContain("in the voice channel General");

    fake.fireVoice({ userId: OWNER, before: { channelName: "General" }, after: { channelName: "Lounge", othersCount: 1 } });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      text: "Your summoner moved to the voice channel Lounge, with 1 other there.",
    });
    expect(events[1]?.data).toBeUndefined();
    expect(world.now()).toContain("in the voice channel Lounge");

    fake.fireVoice({ userId: OWNER, before: { channelName: "Lounge" }, after: { channelName: "Quiet", othersCount: 0 } });
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      text: "Your summoner moved to the voice channel Quiet, with nobody else there.",
    });

    fake.fireVoice({ userId: OWNER, before: { channelName: "Quiet" }, after: null });
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({
      text: "Your summoner left the voice channel Quiet.",
      data: { sense: { kind: "voice", joined: false } },
    });
    expect(world.now()).not.toContain("in the voice channel");

    fake.fireVoice({ userId: MARA, before: null, after: { channelName: "General", othersCount: 0 } });
    expect(events).toHaveLength(4);
  });
});

describe("the summoner's typing", () => {
  it("shows the owner's typing for ten seconds and ignores anyone else", async () => {
    const { world, fake } = await startWorld();
    fake.fireTyping({ userId: OWNER, channelId: DM_OWNER, channelKind: "dm" });
    expect(world.now()).toContain("typing in dm:owner now");

    const before = world.now();
    fake.fireTyping({ userId: MARA, channelId: DM_MARA, channelKind: "dm" });
    expect(world.now()).toBe(before);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(world.now()).not.toContain("typing in");
  });
});

describe("typing while her turn runs", () => {
  type TurnWorld = World & { turnRunning(place: string, running: boolean): void };
  const turnRunning = (world: World, place: string, running: boolean): void => {
    (world as TurnWorld).turnRunning(place, running);
  };

  it("shows typing at once and again every eight seconds, until the turn ends", async () => {
    const { world, fake } = await startWorld();
    turnRunning(world, "discord:dm:owner", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.typing).toEqual([DM_OWNER]);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(fake.typing).toEqual([DM_OWNER, DM_OWNER]);

    turnRunning(world, "discord:dm:owner", false);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fake.typing).toHaveLength(2);
  });

  it("stops showing typing after fifteen minutes even when no turn end comes", async () => {
    const { world, fake } = await startWorld();
    turnRunning(world, "discord:dm:owner", true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const shown = fake.typing.length;
    expect(shown).toBe(113);

    await vi.advanceTimersByTimeAsync(16_000);
    expect(fake.typing).toHaveLength(shown);
  });

  it("never shows typing in a room or for an alias it does not know", async () => {
    const { world, fake } = await startWorld();
    turnRunning(world, "discord:room:general", true);
    turnRunning(world, "discord:dm:nobody", true);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fake.typing).toEqual([]);
  });

  it("stops the pulse when sendTyping fails, without throwing", async () => {
    const { world, fake } = await startWorld();
    fake.sendTypingError = new Error("Missing Access");
    expect(() => turnRunning(world, "discord:dm:owner", true)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fake.typing).toEqual([]);
  });

  it("does not double the calls when the turn says true twice", async () => {
    const { world, fake } = await startWorld();
    turnRunning(world, "discord:dm:owner", true);
    turnRunning(world, "discord:dm:owner", true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(fake.typing).toEqual([DM_OWNER, DM_OWNER]);
  });

  it("stop clears every pulse", async () => {
    const { world, fake } = await startWorld();
    turnRunning(world, "discord:dm:owner", true);
    await vi.advanceTimersByTimeAsync(0);
    await world.stop();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fake.typing).toEqual([DM_OWNER]);
  });
});

describe("her status line", () => {
  it("sets the status, refuses before start, and sets it again after a new login", async () => {
    const fake = fakeClient();
    const world = createDiscordWorld({
      token: TOKEN,
      ownerUserId: OWNER,
      rooms: [GENERAL],
      aliasesPath,
      client: fake.client,
    });
    await expect(world.status?.("quiet")).rejects.toThrow("Discord is not connected (not started).");

    const shelf = openShelf(join(dir, "media"));
    await world.start(() => {}, shelfBody(shelf, () => Date.now()));
    await world.status?.("quiet");
    expect(fake.statuses).toEqual(["quiet"]);

    await world.stop();
    await world.start(() => {}, shelfBody(shelf, () => Date.now()));
    expect(fake.statuses).toEqual(["quiet", "quiet"]);
  });

  it("says why Discord would not set the status, with no ids in the reason", async () => {
    const { world, fake } = await startWorld();
    fake.statusError = new Error(`bad status for ${OWNER}`);
    await expect(world.status?.("quiet")).rejects.toThrow("Discord would not set the status: bad status for [id]");
    expect(fake.statuses).toEqual([]);
  });

  it("names the portal switch when login is refused for the presence intent", async () => {
    const fake = fakeClient();
    fake.loginError = new Error("Used disallowed intents");
    const world = createDiscordWorld({
      token: TOKEN,
      ownerUserId: OWNER,
      rooms: [GENERAL],
      aliasesPath,
      client: fake.client,
      presence: true,
    });
    await expect(world.start(() => {})).rejects.toThrow(
      'Discord login failed: Discord refused the presence intent. Switch on Presence Intent for this bot in the Discord developer portal, or remove "presence" from discord.json.',
    );
  });
});

/** The local day as the world counts it. */
function localDayOf(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function clockOf(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

describe("intake", () => {
  it("turns an owner DM into an owner event in the owner's DM place", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "Hi there" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      world: "discord",
      place: "discord:dm:owner",
      actor: "owner",
      source: "owner",
      text: "Hi there",
      wake: true,
      data: { messageRefs: ["m1"], attachments: [], mentionsHer: false },
    });
  });

  it("turns a room message from a guest into an outside event in the room's place", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "hello room" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      place: "discord:room:general",
      actor: "mara",
      source: "outside",
      text: "hello room",
      wake: true,
    });
    expect(events[0]?.data).not.toHaveProperty("flooded");
  });

  it("names a contact's DM by their alias", async () => {
    writeContacts(join(dir, CONTACTS_FILE), { version: 1, discord: [MARA] });
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "psst" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events[0]).toMatchObject({ place: "discord:dm:mara", actor: "mara", source: "outside" });
  });

  it("ignores the Lar's own messages, rooms it does not live in, and other channel kinds", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ author: { id: SELF, displayName: "Natalis", bot: true }, content: "my own line" }));
    fake.deliver(incoming({ channelId: OFF_TOPIC, author: MARA_AUTHOR, content: "not my room" }));
    fake.deliver(incoming({ channelKind: "other", channelId: "6".repeat(17) + "1", author: MARA_AUTHOR, content: "thread" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(0);
  });

  it("carries attachments with an opaque handle, never the platform address", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(
      incoming({
        author: MARA_AUTHOR,
        content: "a picture",
        attachments: [{ name: "pic.png", contentType: "image/png", url: CDN_URL }],
      }),
    );
    await vi.advanceTimersByTimeAsync(1500);
    const attachments = events[0]?.data?.attachments as Array<{ name: string; contentType: string; url: string }>;
    expect(attachments).toEqual([{ name: "pic.png", contentType: "image/png", url: "attachment:a1" }]);
  });

  it("rewrites mentions, channels and emoji into names and marks mentions of the Lar", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(
      incoming({
        author: MARA_AUTHOR,
        content: `<@${SELF}> see <#${GENERAL}> and <:wave:${EMOJI_ID}> from <@${OWNER}>`,
        mentionedUsers: [{ id: SELF, displayName: "Natalis" }],
      }),
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(events[0]?.text).toBe("@Natalis see #general and :wave: from @owner");
    expect(events[0]?.data?.mentionsHer).toBe(true);
  });

  it("keeps a reply as a ref to the message it answers", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "answering", replyTo: MSG_MARA }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events[0]?.data?.messageRefs).toEqual(["m1"]);
    expect(events[0]?.data?.replyToRef).toBe("m2");
  });

  it("handles a message id it already handled only once", async () => {
    const { fake, events } = await startWorld();
    const message = incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "Hi there" });
    fake.deliver(message);
    fake.deliver(message);
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(1);
    expect(events[0]?.data?.messageRefs).toEqual(["m1"]);
  });

  it("still handles different message ids", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "first" }));
    await vi.advanceTimersByTimeAsync(2000);
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "second" }));
    await vi.advanceTimersByTimeAsync(2000);
    const refs = events.flatMap((event) => event.data?.messageRefs ?? []);
    expect(refs).toHaveLength(2);
  });
});

describe("debounce and cap", () => {
  it("merges a burst from one author into one event and keeps every ref", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "a" }));
    await vi.advanceTimersByTimeAsync(500);
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "b" }));
    await vi.advanceTimersByTimeAsync(500);
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "c" }));
    await vi.advanceTimersByTimeAsync(1499);
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toBe("a\nb\nc");
    expect(events[0]?.data?.messageRefs).toEqual(["m1", "m2", "m3"]);
  });

  it("keeps separate authors in separate events", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "from mara" }));
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "from owner" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events.map((event) => event.actor).sort()).toEqual(["mara", "owner"]);
  });

  it("flushes a long burst at five seconds even while messages keep coming", async () => {
    const { fake, events } = await startWorld();
    for (let i = 0; i < 5; i += 1) {
      fake.deliver(incoming({ author: MARA_AUTHOR, content: `line ${i}` }));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(events).toHaveLength(1);
    expect(events[0]?.data?.messageRefs).toHaveLength(5);
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "after the cap" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(2);
    expect(events[1]?.text).toBe("after the cap");
  });

  it("flushes pending bursts when the world stops, so no message is lost", async () => {
    const { world, fake, events } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "last words" }));
    await world.stop();
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toBe("last words");
    expect(fake.logouts).toBe(1);
  });
});

describe("waiting while the summoner types", () => {
  it("holds her burst open and sends four seconds after her last typing signal", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "one" }));
    await vi.advanceTimersByTimeAsync(1000);
    fake.fireTyping({ userId: OWNER, channelId: DM_OWNER, channelKind: "dm" });
    await vi.advanceTimersByTimeAsync(500);
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3499);
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toBe("one");
  });

  it("never holds her burst past ten seconds after its first message", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "one" }));
    await vi.advanceTimersByTimeAsync(1000);
    fake.fireTyping({ userId: OWNER, channelId: DM_OWNER, channelKind: "dm" });
    await vi.advanceTimersByTimeAsync(2000);
    fake.fireTyping({ userId: OWNER, channelId: DM_OWNER, channelKind: "dm" });
    await vi.advanceTimersByTimeAsync(2000);
    fake.fireTyping({ userId: OWNER, channelId: DM_OWNER, channelKind: "dm" });
    await vi.advanceTimersByTimeAsync(3000);
    fake.fireTyping({ userId: OWNER, channelId: DM_OWNER, channelKind: "dm" });
    await vi.advanceTimersByTimeAsync(1999);
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
  });

  it("still sends a burst from someone else at the plain debounce", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "from mara" }));
    await vi.advanceTimersByTimeAsync(1000);
    fake.fireTyping({ userId: OWNER, channelId: GENERAL, channelKind: "room" });
    await vi.advanceTimersByTimeAsync(499);
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.actor).toBe("mara");
  });
});

describe("refs saved in the background", () => {
  it("writes fifty new refs once, a second later, not fifty times", async () => {
    const { world, fake } = await startWorld();
    for (let i = 0; i < 50; i += 1) {
      fake.history.push(incoming({ author: MARA_AUTHOR, content: `line ${i}` }));
    }
    const receipt = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 50 });
    expect(receipt).toMatchObject({ ok: true, data: { count: 50 } });
    expect(existsSync(refsFilePath())).toBe(false);

    await vi.advanceTimersByTimeAsync(999);
    expect(existsSync(refsFilePath())).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const stored = JSON.parse(readFileSync(refsFilePath(), "utf8")) as {
      seq: number;
      refs: Record<string, [string, string]>;
    };
    expect(Object.keys(stored.refs)).toHaveLength(50);
    expect(stored.seq).toBe(50);
  });

  it("writes pending refs when the world stops", async () => {
    const { world, fake } = await startWorld();
    fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "keep me" }));
    await world.stop();
    const stored = JSON.parse(readFileSync(refsFilePath(), "utf8")) as {
      refs: Record<string, [string, string]>;
    };
    expect(stored.refs.m1).toEqual([GENERAL, MSG_MARA]);
  });

  it("keeps running when a background save fails, keeps the refs pending and saves them on a later try (NB-5)", async () => {
    // A file where the refs folder should be, so every write fails the way a full or read-only disk does.
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "not a folder");
    const refsPath = join(blocked, "discord.refs.json");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { world, fake } = await startWorld({ refsPath });
      fake.history.push(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "keep me" }));
      await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 1 });
      let thrown: unknown;
      try {
        await vi.advanceTimersByTimeAsync(1_000);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeUndefined();
      expect(quiet).toHaveBeenCalled();

      rmSync(blocked);
      mkdirSync(blocked);
      await vi.advanceTimersByTimeAsync(60_000);
      const stored = JSON.parse(readFileSync(refsPath, "utf8")) as { refs: Record<string, [string, string]> };
      expect(stored.refs.m1).toEqual([GENERAL, MSG_MARA]);
    } finally {
      quiet.mockRestore();
    }
  });

  it("still logs out when the save at stop fails (NB-5)", async () => {
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "not a folder");
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { world, fake } = await startWorld({ refsPath: join(blocked, "discord.refs.json") });
      fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "keep me" }));
      await expect(world.stop()).resolves.toBeUndefined();
      expect(fake.logouts).toBe(1);
    } finally {
      quiet.mockRestore();
    }
  });

  it("leaves a gap of a thousand numbers across a restart", async () => {
    writeFileSync(refsFilePath(), JSON.stringify({ version: 1, seq: 7, refs: {} }));
    const { world } = await startWorld();
    const receipt = await world.say("discord:room:general", "after a restart");
    expect(receipt).toMatchObject({ ok: true, data: { refs: ["m1008"] } });
  });
});

describe("flood and loop limits", () => {
  it("keeps a flooding guest visible but does not wake the Lar", async () => {
    const { fake, events } = await startWorld();
    for (let i = 0; i < 5; i += 1) {
      fake.deliver(incoming({ author: MARA_AUTHOR, content: `msg ${i}` }));
      await vi.advanceTimersByTimeAsync(1600);
    }
    expect(events).toHaveLength(5);
    expect(events.slice(0, 4).every((event) => event.wake === true)).toBe(true);
    expect(events[4]).toMatchObject({ wake: false, text: "msg 4", data: { flooded: true, heldBy: "a burst" } });
    expect(events[0]?.data?.heldBy).toBeUndefined();
  });

  it("never floods the owner", async () => {
    const { fake, events } = await startWorld({ guestLimit: { messages: 1, perMs: 20_000 } });
    for (let i = 0; i < 3; i += 1) {
      fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: `owner ${i}` }));
      await vi.advanceTimersByTimeAsync(1600);
    }
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.wake === true && event.data?.flooded === undefined)).toBe(true);
  });

  it("stops waking the Lar for another bot past the exchange ceiling, and a person resets it", async () => {
    const { fake, events } = await startWorld({ guestLimit: { messages: 100, perMs: 20_000 } });
    const bot = { id: BOT, displayName: "Crier", bot: true };
    for (let i = 0; i < 5; i += 1) {
      fake.deliver(incoming({ author: bot, content: `bot ${i}` }));
      await vi.advanceTimersByTimeAsync(1600);
    }
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "a person speaks" }));
    await vi.advanceTimersByTimeAsync(1600);
    fake.deliver(incoming({ author: bot, content: "bot after a person" }));
    await vi.advanceTimersByTimeAsync(1600);

    const botEvents = events.filter((event) => event.actor === "crier");
    expect(botEvents.map((event) => event.wake)).toEqual([true, true, true, true, false, true]);
    expect(botEvents[4]?.data).toMatchObject({ bot: true, loopCeiling: true, heldBy: "a burst" });
    expect(botEvents[0]?.data).toMatchObject({ bot: true });
    expect(botEvents[0]?.data?.heldBy).toBeUndefined();
  });

  it("ends a bot run after a quiet gap, so a room of bots alone is not held for good", async () => {
    const { fake, events } = await startWorld({ guestLimit: { messages: 100, perMs: 20_000 }, botQuietMs: 60_000 });
    const bot = { id: BOT, displayName: "Crier", bot: true };
    for (let i = 0; i < 5; i += 1) {
      fake.deliver(incoming({ author: bot, content: `bot ${i}` }));
      await vi.advanceTimersByTimeAsync(1600);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    fake.deliver(incoming({ author: bot, content: "bot after a quiet" }));
    await vi.advanceTimersByTimeAsync(1600);

    const botEvents = events.filter((event) => event.actor === "crier");
    expect(botEvents.map((event) => event.wake)).toEqual([true, true, true, true, false, true]);
    expect(botEvents[5]?.data?.loopCeiling).toBeUndefined();
  });

  it("counts her own messages in the run, and a quiet gap ends that run too", async () => {
    const { world, fake, events } = await startWorld({
      guestLimit: { messages: 100, perMs: 20_000 },
      botExchangeLimit: 2,
      botQuietMs: 60_000,
    });
    const bot = { id: BOT, displayName: "Crier", bot: true };
    fake.deliver(incoming({ author: bot, content: "bot 0" }));
    await vi.advanceTimersByTimeAsync(1600);
    await world.say(events[0]!.place, "hers", {});
    fake.deliver(incoming({ author: bot, content: "bot 1" }));
    await vi.advanceTimersByTimeAsync(1600);
    await world.say(events[0]!.place, "hers again", {});
    await vi.advanceTimersByTimeAsync(60_000);
    fake.deliver(incoming({ author: bot, content: "bot 2" }));
    await vi.advanceTimersByTimeAsync(1600);

    const botEvents = events.filter((event) => event.actor === "crier");
    expect(botEvents.map((event) => event.wake)).toEqual([true, false, true]);
  });
});

describe("ids stay inside the world", () => {
  it("never shows a platform id in events, receipts, the now board or read_history", async () => {
    const { world, fake, events } = await startWorld();
    fake.history.push(
      incoming({
        id: MSG_MARA,
        author: MARA_AUTHOR,
        content: `<@${OWNER}> look <#${OFF_TOPIC}> <:wave:${EMOJI_ID}> https://discord.com/channels/${GENERAL}/${GENERAL}/${MSG_MARA}`,
        attachments: [{ name: "pic.png", contentType: "image/png", url: CDN_URL }],
      }),
    );
    fake.deliver(
      incoming({
        author: MARA_AUTHOR,
        content: `<@${SELF}> hi <@${OWNER}> ${MSG_MARA}`,
        mentionedUsers: [{ id: SELF, displayName: "Natalis" }],
        attachments: [{ name: "pic.png", contentType: "image/png", url: CDN_URL }],
        replyTo: MSG_MARA,
      }),
    );
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: `dm from owner ${DM_OWNER}` }));
    await vi.advanceTimersByTimeAsync(1500);

    const said = await world.say("discord:room:general", `reply to ${MSG_MARA}`, { replyTo: "m1" });
    const read = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 10 });
    const reacted = await toolNamed(world, "react").run({ place: "discord:room:general", message_ref: "m1", emoji: "👍" });

    const blob = JSON.stringify({ events, now: world.now(), said, read, reacted });
    for (const id of FAKE_IDS) expect(blob).not.toContain(id);
    expect(events[0]?.text).toContain("@owner");
  });
});

describe("say", () => {
  it("splits a long reply in order, each message within Discord's limit, with a receipt", async () => {
    const { world, fake } = await startWorld();
    const paragraph = (letter: string) => `${letter.repeat(900)}`;
    const text = ["a", "b", "c", "d", "e"].map(paragraph).join("\n\n");
    const receipt = await world.say("discord:room:general", text);
    expect(receipt).toMatchObject({
      ok: true,
      summary: "Delivered to discord:room:general in 3 message(s).",
      data: { refs: ["m1", "m2", "m3"] },
    });
    expect(fake.sent.map((sent) => sent.text.length)).toEqual([1802, 1802, 900]);
    expect(fake.sent.every((sent) => sent.channelId === GENERAL && sent.replyTo === null)).toBe(true);
  });

  it("replies to a message by its ref", async () => {
    const { world, fake, events } = await startWorld();
    fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "question" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events[0]?.data?.messageRefs).toEqual(["m1"]);
    const receipt = await world.say("discord:room:general", "an answer", { replyTo: "m1" });
    expect(receipt.ok).toBe(true);
    expect(fake.sent[0]?.replyTo).toBe(MSG_MARA);
  });

  it("keeps refs meaning the same message after a restart", async () => {
    const first = await startWorld();
    first.fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "question" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(first.events[0]?.data?.messageRefs).toEqual(["m1"]);
    await first.world.stop();

    const second = await startWorld();
    const receipt = await second.world.say("discord:room:general", "late answer", { replyTo: "m1" });
    expect(receipt.ok).toBe(true);
    expect(second.fake.sent[0]?.replyTo).toBe(MSG_MARA);
    second.fake.deliver(incoming({ author: MARA_AUTHOR, content: "next" }));
    await vi.advanceTimersByTimeAsync(1500);
    // Numbers are never reused: the new message gets a ref after the ones already handed out.
    expect(second.events[0]?.data?.messageRefs).not.toContain("m1");
  });

  it("turns @alias of a person the Lar knows into a mention that pings only them", async () => {
    const { world, fake } = await startWorld();
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "hi there" }));
    await vi.advanceTimersByTimeAsync(1500);
    const receipt = await world.say("discord:room:general", "@mara look at this, and @nobody-here too; mail@example.org stays");
    expect(receipt.ok).toBe(true);
    expect(fake.sent[0]?.text).toBe(`<@${MARA}> look at this, and @nobody-here too; mail@example.org stays`);
    expect(fake.sent[0]?.mentions).toEqual([MARA]);
    await world.say("discord:room:general", "no pings here");
    expect(fake.sent[1]?.mentions).toEqual([]);
  });

  it("refuses a reply to an unknown ref and sends nothing", async () => {
    const { world, fake } = await startWorld();
    const receipt = await world.say("discord:room:general", "an answer", { replyTo: "m99" });
    expect(receipt.ok).toBe(false);
    expect(receipt.refused?.code).toBe("unknown_reply");
    expect(fake.sent).toHaveLength(0);
  });

  it("refuses an unknown place with a plain reason", async () => {
    const { world, fake } = await startWorld();
    const room = await world.say("discord:room:nowhere", "hello");
    expect(room).toMatchObject({ ok: false, refused: { code: "unknown_place" } });
    const bare = await world.say("nowhere", "hello");
    expect(bare).toMatchObject({ ok: false, refused: { code: "unknown_place" } });
    expect(fake.sent).toHaveLength(0);
  });

  it("delivers to the owner's DM by its place", async () => {
    const { world, fake } = await startWorld();
    const receipt = await world.say("discord:dm:owner", "hello owner");
    expect(receipt.ok).toBe(true);
    expect(fake.sent[0]).toMatchObject({ channelId: DM_OWNER, text: "hello owner" });
  });

  it("gives a refused receipt when Discord fails, with no ids in the reason", async () => {
    const { world, fake } = await startWorld();
    fake.sendScript.push(new Error(`Missing Permissions in ${GENERAL} for user ${SELF}`));
    const receipt = await world.say("discord:room:general", "hello");
    expect(receipt.ok).toBe(false);
    expect(receipt.refused?.code).toBe("send_failed");
    expect(receipt.refused?.reason).toBe("send_failed: Missing Permissions in [id] for user [id]");
    expect(JSON.stringify(receipt)).not.toContain(GENERAL);
  });

  it("reports partial progress when a later message fails", async () => {
    const { world, fake } = await startWorld();
    fake.sendScript.push(null, new Error("Unknown Channel"));
    const text = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;
    const receipt = await world.say("discord:room:general", text);
    expect(receipt).toMatchObject({
      ok: false,
      summary: "Sent 1 of 2 message(s) to discord:room:general, then a send failed.",
      data: { refs: ["m1"] },
      refused: { code: "send_failed", reason: "send_failed: Unknown Channel" },
    });
  });

  it("refuses to say anything before the Lar is connected", async () => {
    const fake = fakeClient();
    const world = createDiscordWorld({ token: TOKEN, ownerUserId: OWNER, rooms: [GENERAL], aliasesPath, client: fake.client });
    expect(world.now()).toBe("Discord: not connected (not started).");
    const receipt = await world.say("discord:room:general", "hello");
    expect(receipt).toMatchObject({ ok: false, refused: { code: "not_connected" } });
    expect(fake.sent).toHaveLength(0);
  });
});

describe("tools", () => {
  it("reacts to a message by its ref and validates its arguments", async () => {
    const { world, fake } = await startWorld();
    fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "nice" }));
    await vi.advanceTimersByTimeAsync(1500);
    const react = toolNamed(world, "react");

    const ok = await react.run({ place: "discord:room:general", message_ref: "m1", emoji: "👍" });
    expect(ok).toMatchObject({ ok: true, data: { ref: "m1", emoji: "👍" } });
    expect(fake.reactions).toEqual([{ channelId: GENERAL, messageId: MSG_MARA, emoji: "👍" }]);

    const twoWords = await react.run({ place: "discord:room:general", message_ref: "m1", emoji: "two words" });
    expect(twoWords).toMatchObject({ ok: false, refused: { code: "bad_emoji" } });
    const unknown = await react.run({ place: "discord:room:general", message_ref: "m42", emoji: "👍" });
    expect(unknown).toMatchObject({ ok: false, refused: { code: "unknown_message" } });
    const missing = await react.run({ message_ref: "m1", emoji: "👍" });
    expect(missing).toMatchObject({ ok: false, refused: { code: "bad_args" } });
    expect(fake.reactions).toHaveLength(1);
  });

  it("refuses a reaction Discord rejects, with the reason in plain words", async () => {
    const { world, fake } = await startWorld();
    fake.deliver(incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "nice" }));
    await vi.advanceTimersByTimeAsync(1500);
    fake.reactError = new Error("Unknown Emoji");
    const receipt = await toolNamed(world, "react").run({ place: "discord:room:general", message_ref: "m1", emoji: "👍" });
    expect(receipt).toMatchObject({ ok: false, refused: { code: "react_failed", reason: "react_failed: Unknown Emoji" } });
  });

  it("NIT-1: a failed history read refuses with history_failed marked retryable", async () => {
    const { world, fake } = await startWorld();
    fake.historyFailures = 1;
    const receipt = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 5 });
    expect(receipt).toMatchObject({ ok: false, refused: { code: "history_failed" }, retryable: true });
  });

  it("reads recent history oldest first, with aliases and refs", async () => {
    const { world, fake } = await startWorld();
    const first = Date.UTC(2026, 9, 11, 12, 30);
    const second = Date.UTC(2026, 9, 11, 12, 31);
    // Discord returns newest first.
    fake.history.push(
      incoming({ id: "70".padEnd(18, "0"), author: { id: SELF, displayName: "Natalis" }, content: "second line", createdAtMs: second }),
      incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "first line", createdAtMs: first, attachments: [{ name: "x.txt", contentType: "text/plain", url: CDN_URL }] }),
    );
    const receipt = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 5 });
    expect(receipt).toMatchObject({ ok: true, summary: "Read 2 message(s) from discord:room:general.", data: { count: 2 } });
    expect(receipt.data?.lines).toEqual([
      `[${whenText(first, Date.now(), undefined)} mara m1] first line [attachment: x.txt]`,
      `[${whenText(second, Date.now(), undefined)} you m2] second line`,
    ]);
  });

  it("shows the ref a message replies to", async () => {
    const { world, fake } = await startWorld();
    const at = Date.UTC(2026, 9, 11, 12, 30);
    fake.history.push(
      incoming({ id: "73".padEnd(18, "0"), author: MARA_AUTHOR, content: "at nine", createdAtMs: at + 60_000, replyTo: MSG_MARA }),
      incoming({ id: MSG_MARA, author: MARA_AUTHOR, content: "see you there", createdAtMs: at }),
    );
    const receipt = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 5 });
    expect(receipt.data?.lines).toEqual([
      `[${whenText(at, Date.now(), undefined)} mara m1] see you there`,
      `[${whenText(at + 60_000, Date.now(), undefined)} mara m2, replying to m1] at nine`,
    ]);
  });

  it("read_history dates a message from an earlier day and gives its age, in the entity's zone", async () => {
    const now = Date.UTC(2026, 9, 25, 19, 0);
    const { world, fake } = await startWorld({ nowMs: () => now, timeZone: "Europe/Istanbul" });
    fake.history.push(
      incoming({ id: "71".padEnd(18, "0"), author: MARA_AUTHOR, content: "today", createdAtMs: Date.UTC(2026, 9, 25, 7, 0) }),
      incoming({ id: "72".padEnd(18, "0"), author: MARA_AUTHOR, content: "older", createdAtMs: Date.UTC(2026, 9, 22, 7, 1) }),
    );
    const receipt = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 5 });
    const lines = receipt.data?.lines as string[];
    expect(lines[0]).toMatch(/^\[2026-10-22 10:01, 3 days ago mara /);
    expect(lines[1]).toMatch(/^\[10:00 mara /);
  });

  it("validates the history limit", async () => {
    const { world } = await startWorld();
    const read = toolNamed(world, "read_history");
    expect(await read.run({ place: "discord:room:general", limit: 51 })).toMatchObject({ ok: false, refused: { code: "bad_args" } });
    expect(await read.run({ place: "discord:room:general", limit: 0 })).toMatchObject({ ok: false, refused: { code: "bad_args" } });
    expect(await read.run({ place: "discord:room:general" })).toMatchObject({ ok: true });
  });
});

describe("now and lifecycle", () => {
  it("says who the Lar is and where it lives once connected", async () => {
    const { world } = await startWorld({ rooms: [GENERAL, OFF_TOPIC] });
    expect(world.now()).toBe(
      "Discord: connected as Natalis; places: dm:owner, room:general, room:off-topic. Nobody but your summoner may write to you directly.",
    );
  });

  it("says the Lar is not connected when login fails, without the token", async () => {
    const fake = fakeClient();
    fake.loginError = new Error(`bad credentials for ${TOKEN}`);
    const world = createDiscordWorld({ token: TOKEN, ownerUserId: OWNER, rooms: [GENERAL], aliasesPath, client: fake.client });
    await expect(world.start(() => {})).rejects.toThrow(/Discord login failed/);
    expect(world.now()).toMatch(/^Discord: not connected \(login failed: /);
    expect(world.now()).not.toContain(TOKEN);
  });

  it("keeps the alias file across restarts so a person keeps the same alias", async () => {
    const first = await startWorld();
    first.fake.deliver(incoming({ author: MARA_AUTHOR, content: "one" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(first.events[0]?.actor).toBe("mara");
    await first.world.stop();

    const second = await startWorld();
    second.fake.deliver(incoming({ author: { id: MARA, displayName: "Mara K." }, content: "two" }));
    second.fake.deliver(incoming({ author: { id: BOT, displayName: "Mara" }, content: "three" }));
    await vi.advanceTimersByTimeAsync(1500);
    const actors = second.events.map((event) => event.actor).sort();
    expect(actors).toEqual(["mara", "mara-2"]);
  });

  it("refuses a config without an owner", () => {
    expect(() =>
      createDiscordWorld({ token: TOKEN, ownerUserId: "", rooms: [], aliasesPath, client: fakeClient().client }),
    ).toThrow(/owner/);
  });
});

describe("owner places", () => {
  it("counts only the owner's direct message as the owner's place", async () => {
    const { world } = await startWorld();
    expect(world.isOwnerPlace?.("discord:dm:owner")).toBe(true);
    expect(world.isOwnerPlace?.("discord:dm:mara")).toBe(false);
    expect(world.isOwnerPlace?.("discord:room:general")).toBe(false);
  });

  it("follows the owner alias it is given, for places and for delivery", async () => {
    const { world, fake } = await startWorld({ ownerAlias: "boss" });
    expect(world.isOwnerPlace?.("discord:dm:boss")).toBe(true);
    expect(world.isOwnerPlace?.("discord:dm:owner")).toBe(false);
    const receipt = await world.say("discord:dm:boss", "hello boss");
    expect(receipt.ok).toBe(true);
    expect(fake.sent[0]).toMatchObject({ channelId: DM_OWNER, text: "hello boss" });
  });

  it("marks only the read-only history tool as safe while the owner's stop is on", async () => {
    const { world } = await startWorld();
    const safe = world.tools().filter((tool) => tool.spec.safeWhenStopped === true).map((tool) => tool.spec.name);
    expect(safe).toEqual(["read_history"]);
  });
});

describe("the summoner's window", () => {
  // An invented channel id, built from parts like the others here.
  const WINDOW_CHANNEL = "4".repeat(17) + "5";

  it("sends a long window text to its channel in parts, each with no reply and no mention", async () => {
    const { world, fake } = await startWorld({ windowChannel: WINDOW_CHANNEL });
    const text = "abcdefghi ".repeat(450);
    await world.show?.(text);
    const sent = fake.sent.filter((message) => message.channelId === WINDOW_CHANNEL);
    expect(sent).toHaveLength(3);
    expect(sent.every((message) => message.replyTo === null && message.mentions.length === 0)).toBe(true);
    expect(sent.every((message) => message.text.length <= 2000)).toBe(true);
  });

  it("has no show at all when no window channel is set", async () => {
    const { world } = await startWorld();
    expect("show" in world).toBe(false);
  });

  it("admits a message in the window channel only when that channel is also a room", async () => {
    const outside = await startWorld({ windowChannel: WINDOW_CHANNEL });
    outside.fake.deliver(incoming({ channelId: WINDOW_CHANNEL, author: OWNER_AUTHOR, content: "to the window" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(outside.events).toHaveLength(0);

    const listed = await startWorld({ rooms: [GENERAL, WINDOW_CHANNEL], windowChannel: WINDOW_CHANNEL });
    listed.fake.deliver(incoming({ channelId: WINDOW_CHANNEL, channelName: "window", author: OWNER_AUTHOR, content: "to the window" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(listed.events).toHaveLength(1);
  });

  it("refuses a window text before the Lar is connected", async () => {
    const fake = fakeClient();
    const world = createDiscordWorld({
      token: TOKEN,
      ownerUserId: OWNER,
      rooms: [GENERAL],
      aliasesPath,
      client: fake.client,
      windowChannel: WINDOW_CHANNEL,
    });
    expect(world.show).toBeDefined();
    await expect(world.show?.("hello")).rejects.toThrow(/not connected/);
    expect(fake.sent).toHaveLength(0);
  });
});

describe("splitForDiscord", () => {
  it("keeps a short reply as one message and an empty reply as none", () => {
    expect(splitForDiscord("  hello there  ")).toEqual(["hello there"]);
    expect(splitForDiscord("   \n\n  ")).toEqual([]);
  });

  it("keeps paragraphs together when they fit", () => {
    expect(splitForDiscord("first\n\nsecond\n\nthird")).toEqual(["first\n\nsecond\n\nthird"]);
  });

  it("splits a long run of words at word boundaries and loses nothing", () => {
    const text = Array.from({ length: 1000 }, (_, i) => `word${i}`).join(" ");
    const chunks = splitForDiscord(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
    expect(chunks.every((chunk) => !chunk.startsWith(" ") && !chunk.endsWith(" "))).toBe(true);
    expect(chunks.join(" ").split(/\s+/)).toEqual(text.split(/\s+/));
  });

  it("splits an overlong paragraph at sentence ends before it falls back to words", () => {
    const text = Array.from({ length: 300 }, (_, i) => `Sentence number ${i} ends here.`).join(" ");
    const chunks = splitForDiscord(text);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
    expect(chunks.slice(0, -1).every((chunk) => chunk.endsWith("here."))).toBe(true);
  });

  it("keeps a fenced code block whole when it fits", () => {
    const chunks = splitForDiscord("Here:\n```js\nconst a = 1;\n```\nDone.");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("```js\nconst a = 1;\n```");
  });

  it("cuts an oversized code block into fenced pieces that each stay valid", () => {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i} of the code`).join("\n");
    const chunks = splitForDiscord(`\`\`\`ts\n${body}\n\`\`\``);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2000);
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
    }
    const rejoined = chunks.map((chunk) => chunk.slice("```ts\n".length, -"\n```".length)).join("\n");
    expect(rejoined).toBe(body);
  });

  it("never splits a surrogate pair", () => {
    const text = "😀".repeat(1500);
    const chunks = splitForDiscord(text);
    expect(chunks.every((chunk) => chunk.length <= 2000)).toBe(true);
    expect(chunks.join("")).toBe(text);
  });
});

describe("receipts", () => {
  it("a successful say reports how many messages went out", async () => {
    const { world } = await startWorld();
    const receipt: Receipt = await world.say("discord:room:general", "one short line");
    expect(receipt).toEqual({
      ok: true,
      summary: "Delivered to discord:room:general in 1 message(s).",
      data: { refs: ["m1"] },
    });
  });
});

describe("pictures out", () => {
  const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

  it("sends the shelf pictures with the words, named safely for Discord", async () => {
    const { world, fake } = await startWorld();
    const path = join(dir, "picture.bin");
    writeFileSync(path, PNG_BYTES);
    const receipt = await world.say("discord:dm:owner", "Here is the cat.", { files: [{ path, name: "../cat photo.png", mime: "image/png" }] });
    expect(receipt.ok).toBe(true);
    expect(fake.uploads).toEqual([{ channelId: DM_OWNER, name: "cat_photo.png", bytes: PNG_BYTES.length }]);
    expect(fake.sent.map((item) => item.text)).toEqual(["Here is the cat."]);
  });

  it("attaches the pictures to the first message only, when the words are split", async () => {
    const { world, fake } = await startWorld();
    const path = join(dir, "picture.bin");
    writeFileSync(path, PNG_BYTES);
    const long = "A sentence of plain words. ".repeat(120);
    const receipt = await world.say("discord:dm:owner", long, { files: [{ path, name: "one.png", mime: "image/png" }] });
    expect(receipt.ok).toBe(true);
    expect(fake.sent.length).toBeGreaterThan(1);
    expect(fake.uploads).toHaveLength(1);
  });

  it("refuses the whole say when a picture cannot be read, and sends nothing", async () => {
    const { world, fake } = await startWorld();
    const receipt = await world.say("discord:dm:owner", "Look.", { files: [{ path: join(dir, "gone.png"), name: "gone.png", mime: "image/png" }] });
    expect(receipt).toMatchObject({ ok: false, refused: { code: "picture_unreadable" } });
    expect(fake.sent).toEqual([]);
    expect(fake.uploads).toEqual([]);
  });
});

describe("files out keep their extension", () => {
  it("sends the bytes the body checked when the file on disk has changed since", async () => {
    const { world, fake } = await startWorld();
    const path = join(dir, "checked.bin");
    writeFileSync(path, "the checked words");
    const checked = Buffer.from("the checked words");
    // A background job of hers changes the file after the body read and checked it.
    writeFileSync(path, "something else entirely");

    const receipt = await world.say("discord:dm:owner", "Here are the notes.", {
      files: [{ path, name: "notes.md", mime: "text/markdown", bytes: checked }],
    });

    expect(receipt.ok).toBe(true);
    expect(fake.uploads).toEqual([{ channelId: DM_OWNER, name: "notes.md", bytes: checked.length }]);
  });

  it("sends a markdown file as notes.md", async () => {
    const { world, fake } = await startWorld();
    const path = join(dir, "notes.bin");
    writeFileSync(path, "hello");
    const receipt = await world.say("discord:dm:owner", "Here are the notes.", {
      files: [{ path, name: "notes.md", mime: "text/markdown" }],
    });
    expect(receipt.ok).toBe(true);
    expect(fake.uploads).toEqual([{ channelId: DM_OWNER, name: "notes.md", bytes: 5 }]);
  });

  it("falls back to .bin when the name has no usable extension", async () => {
    const { world, fake } = await startWorld();
    const path = join(dir, "blob.bin");
    writeFileSync(path, Uint8Array.from([1, 2, 3]));
    const receipt = await world.say("discord:dm:owner", "A file.", {
      files: [{ path, name: "diagram", mime: "application/octet-stream" }],
    });
    expect(receipt.ok).toBe(true);
    expect(fake.uploads).toEqual([{ channelId: DM_OWNER, name: "diagram.bin", bytes: 3 }]);
  });
});

describe("pictures in", () => {
  const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);
  /** A host that is not Discord's, built from parts. */
  const OTHER_HOST = ["other", "host"].join(".");
  const PNG_URL = `https://media.discordapp.net/attachments/${GENERAL}/${CDN_ATTACHMENT}/cat.png?ex=1&hm=2`;
  const PICTURE = { name: "cat.png", contentType: "image/png", url: PNG_URL };
  const pngResponse = (bytes: Uint8Array = PNG_BYTES) => new Response(Buffer.from(bytes), { status: 200, headers: { "content-type": "image/png" } });
  const fetchReturning = (make: () => Response) => vi.fn(async () => make()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

  /** Lets the burst's debounce pass and waits for the pictures it was waiting for. */
  async function settle(check: () => void): Promise<void> {
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(check, { timeout: 2000, interval: 10 });
  }

  it("keeps an image attachment on the shelf, and the event line names it", async () => {
    const { fake, events, shelf } = await startWorld({ fetch: fetchReturning(() => pngResponse()) });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "look", attachments: [PICTURE] }));
    await settle(() => expect(events).toHaveLength(1));

    const [picture] = shelf.list();
    expect(picture).toMatchObject({ mime: "image/png", bytes: PNG_BYTES.length, name: "cat.png", from: { world: "discord", place: "discord:room:general" } });
    expect(events[0]?.text).toBe(`look\n[picture ${picture?.id}: cat.png, 1 KB]`);
    expect(events[0]?.data?.attachments).toEqual([{ name: "cat.png", contentType: "image/png", url: "attachment:a1" }]);
  });

  it("fetches only from Discord's https attachment hosts, and says so when it will not", async () => {
    const fetchFn = fetchReturning(() => pngResponse());
    const { fake, events } = await startWorld({ fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "look", attachments: [{ name: "cat.png", contentType: "image/png", url: `https://${OTHER_HOST}/cat.png` }] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("look\n[attachment: cat.png (not kept: it is not on Discord's attachment hosts)]");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses plain http and a port, even on a Discord host", async () => {
    const fetchFn = fetchReturning(() => pngResponse());
    const { fake, events } = await startWorld({ fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "a", attachments: [{ name: "x.png", contentType: "image/png", url: "http://cdn.discordapp.com/x.png" }] }));
    await settle(() => expect(events).toHaveLength(1));
    fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "b", attachments: [{ name: "y.png", contentType: "image/png", url: "https://cdn.discordapp.com:8443/y.png" }] }));
    await settle(() => expect(events).toHaveLength(2));
    expect(events.map((event) => event.text)).toEqual([
      "a\n[attachment: x.png (not kept: it is not on Discord's attachment hosts)]",
      "b\n[attachment: y.png (not kept: it is not on Discord's attachment hosts)]",
    ]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("does not follow a redirect, and sends the request with redirects off", async () => {
    const fetchFn = fetchReturning(() => new Response(null, { status: 302, headers: { location: `https://${OTHER_HOST}/x.png` } }));
    const { fake, events, shelf } = await startWorld({ fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "look", attachments: [PICTURE] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("look\n[attachment: cat.png (not kept: Discord redirected the download, which is not followed)]");
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(shelf.list()).toEqual([]);
  });

  it("refuses a picture over 8 MiB, from its declared size or from what it sends", async () => {
    const big = new Uint8Array(PICTURE_BYTES_MAX + 1);
    big.set(PNG_BYTES);
    const declared = fetchReturning(() => new Response(Buffer.from(PNG_BYTES), { status: 200, headers: { "content-length": String(PICTURE_BYTES_MAX + 1) } }));
    const sent = fetchReturning(() => new Response(big, { status: 200 }));
    const first = await startWorld({ fetch: declared });
    first.fake.deliver(incoming({ author: MARA_AUTHOR, content: "a", attachments: [PICTURE] }));
    await settle(() => expect(first.events).toHaveLength(1));
    expect(first.events[0]?.text).toBe("a\n[attachment: cat.png (not kept: it is larger than 8 MiB)]");
    await first.world.stop();

    const second = await startWorld({ fetch: sent, aliasesPath: join(dir, "second.json") });
    second.fake.deliver(incoming({ author: MARA_AUTHOR, content: "b", attachments: [PICTURE] }));
    await settle(() => expect(second.events).toHaveLength(1));
    expect(second.events[0]?.text).toBe("b\n[attachment: cat.png (not kept: it is larger than 8 MiB)]");
    expect(second.shelf.list()).toEqual([]);
  });

  it("says why a file that is not a picture was not kept", async () => {
    const { fake, events, shelf } = await startWorld({ fetch: fetchReturning(() => new Response("<html></html>", { status: 200 })) });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "look", attachments: [PICTURE] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("look\n[attachment: cat.png (not kept: Only PNG, JPEG, GIF and WebP pictures can be kept.)]");
    expect(shelf.list()).toEqual([]);
  });

  it("names a file that is not a picture, and fetches nothing, when she has no home folder", async () => {
    const fetchFn = fetchReturning(() => pngResponse());
    const { fake, events } = await startWorld({ fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "notes", attachments: [{ name: "x.txt", contentType: "text/plain", url: PNG_URL }] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("notes\n[file: x.txt (not saved: you have no home folder for files)]");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("waits for a picture still being fetched when the world stops, so the message is not lost", async () => {
    let release: (response: Response) => void = () => {};
    const fetchFn = vi.fn(() => new Promise<Response>((resolve) => {
      release = resolve;
    })) as unknown as typeof fetch;
    const { world, fake, events, shelf } = await startWorld({ fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "look", attachments: [PICTURE] }));
    await vi.advanceTimersByTimeAsync(1500);
    const stopping = world.stop();
    release(pngResponse());
    await stopping;
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toContain(`[picture ${shelf.list()[0]?.id}: cat.png, 1 KB]`);
  });

  it("fetches and keeps no picture from a message the flood limit turned away", async () => {
    const fetchFn = fetchReturning(() => pngResponse());
    const { fake, events } = await startWorld({ fetch: fetchFn });
    for (let index = 0; index < 5; index++) {
      fake.deliver(incoming({ author: MARA_AUTHOR, content: `look ${index}`, attachments: [PICTURE] }));
    }
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.data?.flooded).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("keeps 50 pictures a day from anyone but the summoner, says so past that, counts across a restart, and never counts the summoner", async () => {
    const quiet = { messages: 1000, perMs: 1000 };
    const first = await startWorld({ fetch: fetchReturning(() => pngResponse()), guestLimit: quiet });
    for (let index = 0; index < 51; index++) {
      first.fake.deliver(incoming({ author: MARA_AUTHOR, content: `pic ${index}`, attachments: [PICTURE] }));
    }
    await settle(() => expect(first.events).toHaveLength(1));
    expect(first.shelf.list()).toHaveLength(50);
    expect(first.events[0]?.text).toContain("[attachment: cat.png (not kept: today's picture limit for others is reached)]");

    first.fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "mine", attachments: [PICTURE] }));
    await settle(() => expect(first.events).toHaveLength(2));
    expect(first.events[1]?.text).toMatch(/\[picture .+: cat\.png, 1 KB\]/);
    await first.world.stop();

    const second = await startWorld({ fetch: fetchReturning(() => pngResponse()), guestLimit: quiet });
    second.fake.deliver(incoming({ author: MARA_AUTHOR, content: "after a restart", attachments: [PICTURE] }));
    await settle(() => expect(second.events).toHaveLength(1));
    expect(second.events[0]?.text).toContain("today's picture limit for others is reached");
    // The shelf holds the 50 others' pictures and the summoner's one; the refused one is not kept.
    expect(second.shelf.list()).toHaveLength(51);
  });
});

describe("files in", () => {
  const FILE_URL = `https://cdn.discordapp.com/attachments/${GENERAL}/${CDN_ATTACHMENT}/first_edition.html?ex=1&hm=2`;
  const BOOK = { name: "first_edition.html", contentType: "text/html; charset=utf-8", url: FILE_URL };
  const HTML = "<html><body>a book</body></html>";
  const fetchReturning = (make: () => Response) => vi.fn(async () => make()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  const home = () => ({ dir: join(dir, "home"), shownAs: "/home/lar" });

  async function settle(check: () => void): Promise<void> {
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(check, { timeout: 2000, interval: 10 });
  }

  it("saves a file that is not a picture in her home's files folder, and the event line says where", async () => {
    const { fake, events, shelf } = await startWorld({ fetch: fetchReturning(() => new Response(HTML)), filesHome: home() });
    fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "the book", attachments: [BOOK] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("the book\n[file: first_edition.html, 1 KB, saved in your home at /home/lar/files/first_edition.html]");
    expect(readFileSync(join(dir, "home", "files", "first_edition.html"), "utf8")).toBe(HTML);
    expect(shelf.list()).toEqual([]);
    // The platform address still never reaches her.
    expect(JSON.stringify(events[0])).not.toContain("cdn.discordapp.com");
  });

  it("never overwrites: a second file with the same name gets -2", async () => {
    const { fake, events } = await startWorld({ fetch: fetchReturning(() => new Response(HTML)), filesHome: home() });
    fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "one", attachments: [BOOK] }));
    await settle(() => expect(events).toHaveLength(1));
    fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "two", attachments: [BOOK] }));
    await settle(() => expect(events).toHaveLength(2));
    expect(events[1]?.text).toContain("/home/lar/files/first_edition-2.html]");
  });

  it("refuses a file over 25 MiB from its declared size, and saves nothing", async () => {
    const declared = fetchReturning(() => new Response(HTML, { headers: { "content-length": String(FILE_BYTES_MAX + 1) } }));
    const { fake, events } = await startWorld({ fetch: declared, filesHome: home() });
    fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "big", attachments: [BOOK] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("big\n[file: first_edition.html (not saved: it is larger than 25 MiB)]");
    expect(existsSync(join(dir, "home", "files", "first_edition.html"))).toBe(false);
  });

  it("fetches files only from Discord's attachment hosts", async () => {
    const fetchFn = fetchReturning(() => new Response(HTML));
    const { fake, events } = await startWorld({ fetch: fetchFn, filesHome: home() });
    fake.deliver(incoming({ author: OWNER_AUTHOR, channelKind: "dm", content: "x", attachments: [{ ...BOOK, url: "https://example.test/a.html" }] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("x\n[file: first_edition.html (not saved: it is not on Discord's attachment hosts)]");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("counts files from others in the same daily limit as pictures", async () => {
    writeFileSync(aliasesPath.replace(/\.json$/i, "") + ".pictures.json",JSON.stringify({ version: 1, day: localDayOf(Date.now()), others: 50 }));
    const fetchFn = fetchReturning(() => new Response(HTML));
    const { fake, events } = await startWorld({ fetch: fetchFn, filesHome: home() });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "for you", attachments: [BOOK] }));
    await settle(() => expect(events).toHaveLength(1));
    expect(events[0]?.text).toBe("for you\n[file: first_edition.html (not saved: today's limit for files from others is reached)]");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("direct messages and contacts", () => {
  const LOG_LINE = "[discord] a DM from someone who is not a contact was not admitted.";

  function setContacts(ids: string[]): void {
    writeContacts(join(dir, CONTACTS_FILE), { version: 1, discord: ids });
  }

  it("makes no event, alias or ref from a DM by someone who is not a contact", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "psst" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toEqual([]);
    // The room aliases are kept at start; the person has no alias, so no id of theirs is in the file.
    expect(JSON.stringify(JSON.parse(readFileSync(aliasesPath, "utf8")))).not.toContain(MARA);
  });

  it("admits a DM once the summoner has added the person, and stops when they are removed", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "before" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(0);

    setContacts([MARA]);
    fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "after" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ place: "discord:dm:mara", actor: "mara", source: "outside", text: "after" });

    setContacts([]);
    fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "removed" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(1);
  });

  it("keeps the summoner's own DM and every room exactly as before, contacts or not", async () => {
    const { fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "hello" }));
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "in the room" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(events.map((event) => event.place).sort()).toEqual(["discord:dm:owner", "discord:room:general"]);
  });

  it("writes one console line for a refused DM, with no text and no id, at most once an hour per author", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const { fake } = await startWorld();
      fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "a secret sentence" }));
      fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "another one" }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(log.mock.calls).toEqual([[LOG_LINE]]);

      await vi.advanceTimersByTimeAsync(59 * 60 * 1000);
      fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "still quiet" }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(log.mock.calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "an hour later" }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(log.mock.calls).toEqual([[LOG_LINE], [LOG_LINE]]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(MARA);
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
    } finally {
      log.mockRestore();
    }
  });

  it("admits nobody but the summoner while the contacts file is damaged, and says so on the now line", async () => {
    writeFileSync(join(dir, CONTACTS_FILE), "{ not json", "utf8");
    const { world, fake, events } = await startWorld();
    fake.deliver(incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "hello" }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toEqual([]);
    expect(world.now()).toContain("Your contacts file cannot be read, so only your summoner may write to you directly.");
  });

  it("delivers a refused DM when the same id is redelivered after the person is admitted (NB-2)", async () => {
    const { fake, events } = await startWorld();
    const message = incoming({ channelKind: "dm", author: MARA_AUTHOR, content: "let me in" });
    fake.deliver(message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(0);

    setContacts([MARA]);
    fake.deliver(message);
    await vi.advanceTimersByTimeAsync(1500);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ place: "discord:dm:mara", text: "let me in" });

    // Once admitted, the same id is still handled only once.
    fake.deliver(message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events).toHaveLength(1);
  });

  it("names the contacts by alias on the now line, once they have a name", async () => {
    setContacts([MARA]);
    const { world, fake } = await startWorld();
    expect(world.now()).toContain("Contacts who may write to you directly: a person with no alias yet.");
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "hi from the room" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(world.now()).toContain("Contacts who may write to you directly: mara.");
    expect(world.now()).not.toContain(MARA);
  });
});

describe("voice messages", () => {
  const VOICE_URL = `https://cdn.discordapp.com/attachments/${GENERAL}/${CDN_ATTACHMENT}/voice.ogg?ex=1&hm=2`;
  const VOICE = { name: "voice.ogg", contentType: "audio/ogg", url: VOICE_URL, durationSecs: 7.2 };
  const VOICE_BYTES = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]);
  const voiceResponse = () => new Response(Buffer.from(VOICE_BYTES), { status: 200, headers: { "content-type": "audio/ogg" } });
  const fetchReturning = (make: () => Response) => vi.fn(async () => make()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  const made = (): MadeVoiceMessage => ({ ogg: Uint8Array.from([9, 8, 7]), seconds: 7.2, waveform: "AAAA", skipped: [] });

  async function settle(check: () => void): Promise<void> {
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(check, { timeout: 2000, interval: 10 });
  }

  it("hears the summoner's voice message, labels it by its length, and keeps no audio", async () => {
    const voice = fakeVoice();
    const fetchFn = fetchReturning(voiceResponse);
    const home = { dir: join(dir, "home"), shownAs: "/home/lar" };
    const { fake, events, shelf } = await startWorld({ voice: voice.voice, fetch: fetchFn, filesHome: home });
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("[voice message, 7 s] See you at nine.");
    expect(Array.from(voice.heard[0] ?? [])).toEqual(Array.from(VOICE_BYTES));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(shelf.list()).toEqual([]);
    expect(existsSync(join(dir, "home", "files"))).toBe(false);
  });

  it("counts a voice message from someone else in the day's places, and hears nothing past the limit", async () => {
    writeFileSync(picturesFilePath(), JSON.stringify({ version: 1, day: localDayOf(Date.now()), others: 49 }));
    const voice = fakeVoice();
    const fetchFn = fetchReturning(voiceResponse);
    const { fake, events } = await startWorld({ voice: voice.voice, fetch: fetchFn, guestLimit: { messages: 1000, perMs: 1000 } });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "a voice note", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("a voice note\n[voice message, 7 s] See you at nine.");
    expect(JSON.parse(readFileSync(picturesFilePath(), "utf8")).others).toBe(50);

    fake.deliver(incoming({ author: MARA_AUTHOR, content: "another", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(2));
    expect(events[1]?.text).toBe(
      "another\n[voice message, 7 s] (not heard: today's limit for files from others is reached)",
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("names a voice message as not heard when there is no voice organ, and fetches nothing", async () => {
    const fetchFn = fetchReturning(voiceResponse);
    const { fake, events } = await startWorld({ fetch: fetchFn });
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("[voice message, 7 s] (not heard: you have no voice organ)");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("gives the resting reason, fetches nothing, and takes no place in the day's count", async () => {
    const voice = fakeVoice();
    voice.resting = "your voice organ is starting";
    const fetchFn = fetchReturning(voiceResponse);
    const { fake, events } = await startWorld({ voice: voice.voice, fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "a voice note", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("a voice note\n[voice message, 7 s] (not heard: your voice organ is starting)");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(existsSync(picturesFilePath())).toBe(false);
  });

  it("gives the reason a voice message could not be read", async () => {
    const voice = fakeVoice();
    voice.hear = async () => {
      throw new VoiceError("the voice message could not be read: it is not an Ogg file", "bad_audio");
    };
    const { fake, events } = await startWorld({ voice: voice.voice, fetch: fetchReturning(voiceResponse) });
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe(
      "[voice message, 7 s] (not heard: the voice message could not be read: it is not an Ogg file)",
    );
  });

  it("says when nothing was heard in a voice message", async () => {
    const voice = fakeVoice();
    voice.hear = async () => ({ text: "", seconds: 7.2, heardSeconds: 7.2, model: "fake" });
    const { fake, events } = await startWorld({ voice: voice.voice, fetch: fetchReturning(voiceResponse) });
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("[voice message, 7 s] (nothing was heard in it)");
  });

  it("says when only the first part of a long voice message was heard", async () => {
    const voice = fakeVoice();
    voice.hear = async () => ({ text: "Long story.", seconds: 412, heardSeconds: 300, model: "fake" });
    const { fake, events } = await startWorld({ voice: voice.voice, fetch: fetchReturning(voiceResponse) });
    fake.deliver(incoming({ channelKind: "dm", author: OWNER_AUTHOR, content: "", attachments: [VOICE], voice: true }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("[voice message, 412 s] Long story. (only the first 5 min was heard)");
  });

  it("treats an audio attachment on a message without the flag as a file, and never hears it", async () => {
    const voice = fakeVoice();
    const fetchFn = fetchReturning(voiceResponse);
    const { fake, events } = await startWorld({ voice: voice.voice, fetch: fetchFn });
    fake.deliver(incoming({ author: MARA_AUTHOR, content: "a file", attachments: [VOICE] }));
    await settle(() => expect(events).toHaveLength(1));

    expect(events[0]?.text).toBe("a file\n[file: voice.ogg (not saved: you have no home folder for files)]");
    expect(voice.heard).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("sends a voice message with asVoice, with its duration, waveform and what was left out", async () => {
    const voice = fakeVoice();
    voice.make = async () => ({ ogg: Uint8Array.from([9, 8, 7]), seconds: 7.2, waveform: "AAAA", skipped: ["an emoji"] });
    const { world, fake } = await startWorld({ voice: voice.voice });
    const receipt = await world.say("discord:dm:owner", "See you at nine.", { asVoice: true });

    expect(fake.sent).toEqual([]);
    expect(fake.voices).toHaveLength(1);
    expect(fake.voices[0]).toMatchObject({
      channelId: DM_OWNER,
      durationSecs: 7.2,
      waveform: "AAAA",
      replyTo: null,
    });
    expect(Array.from(fake.voices[0]?.bytes ?? [])).toEqual([9, 8, 7]);
    expect(receipt).toMatchObject({
      ok: true,
      summary: "Delivered to discord:dm:owner as a voice message, 7 s. Left out of speech: an emoji.",
      data: { refs: ["m1"], voice: { seconds: 7.2, skipped: ["an emoji"] } },
    });
  });

  it("refuses before synthesis for files, an unknown reply, no voice organ or a resting voice", async () => {
    const voice = fakeVoice();
    const withVoice = await startWorld({ voice: voice.voice });
    const files = await withVoice.world.say("discord:dm:owner", "Look.", {
      asVoice: true,
      files: [{ path: join(dir, "gone.png"), name: "gone.png", mime: "image/png" }],
    });
    expect(files).toMatchObject({ ok: false, refused: { code: "voice_with_files" } });
    const reply = await withVoice.world.say("discord:dm:owner", "Answer.", { asVoice: true, replyTo: "m99" });
    expect(reply).toMatchObject({ ok: false, refused: { code: "unknown_reply" } });
    voice.resting = "your voice organ is starting";
    const resting = await withVoice.world.say("discord:dm:owner", "Hello.", { asVoice: true });
    expect(resting).toMatchObject({ ok: false, refused: { code: "voice_resting" } });
    expect(voice.made).toEqual([]);
    expect(withVoice.fake.voices).toEqual([]);

    const withoutVoice = await startWorld({ aliasesPath: join(dir, "without-voice.json") });
    const none = await withoutVoice.world.say("discord:dm:owner", "Hello.", { asVoice: true });
    expect(none).toMatchObject({ ok: false, refused: { code: "no_voice" } });
    expect(voice.made).toEqual([]);
  });

  it("refuses too_long from make, and send_failed when delivery fails", async () => {
    const voice = fakeVoice();
    voice.make = async () => {
      throw new VoiceError("the words are too long for one message", "too_long");
    };
    const { world, fake } = await startWorld({ voice: voice.voice });
    const tooLong = await world.say("discord:dm:owner", "A long say.", { asVoice: true });
    expect(tooLong).toMatchObject({
      ok: false,
      refused: { code: "too_long", reason: "too_long: the words are too long for one message; nothing was sent." },
    });

    voice.make = async () => {
      throw new VoiceError("the organ is not ready yet", "resting");
    };
    const voiceResting = await world.say("discord:dm:owner", "Hello.", { asVoice: true });
    expect(voiceResting).toMatchObject({
      ok: false,
      refused: { code: "voice_resting", reason: "voice_resting: the organ is not ready yet; nothing was sent." },
    });

    voice.make = async () => made();
    fake.sendVoiceError = new Error("Missing Access");
    const failed = await world.say("discord:dm:owner", "Hello.", { asVoice: true });
    expect(failed).toMatchObject({
      ok: false,
      summary: "Could not deliver to discord:dm:owner.",
      data: { refs: [] },
      refused: { code: "send_failed", reason: "send_failed: Missing Access" },
    });
  });

  it("refuses a stop during synthesis in a room, and still sends in the summoner's DM", async () => {
    const roomVoice = fakeVoice();
    let releaseRoom: (value: MadeVoiceMessage) => void = () => {};
    const roomStarted = new Promise<void>((resolve) => {
      roomVoice.make = () =>
        new Promise<MadeVoiceMessage>((resolveMade) => {
          releaseRoom = resolveMade;
          resolve();
        });
    });
    const roomWorld = await startWorld({ voice: roomVoice.voice, aliasesPath: join(dir, "room-voice.json") });
    const roomSay = roomWorld.world.say("discord:room:general", "See you.", { asVoice: true });
    await roomStarted;
    roomWorld.world.onStop?.();
    releaseRoom(made());
    expect(await roomSay).toMatchObject({ ok: false, refused: { code: "stopped" } });
    expect(roomWorld.fake.voices).toEqual([]);

    const dmVoice = fakeVoice();
    let releaseDm: (value: MadeVoiceMessage) => void = () => {};
    const dmStarted = new Promise<void>((resolve) => {
      dmVoice.make = () =>
        new Promise<MadeVoiceMessage>((resolveMade) => {
          releaseDm = resolveMade;
          resolve();
        });
    });
    const dmWorld = await startWorld({ voice: dmVoice.voice, aliasesPath: join(dir, "dm-voice.json") });
    const dmSay = dmWorld.world.say("discord:dm:owner", "See you.", { asVoice: true });
    await dmStarted;
    dmWorld.world.onStop?.();
    releaseDm(made());
    expect(await dmSay).toMatchObject({ ok: true });
    expect(dmWorld.fake.voices).toHaveLength(1);
  });

  it("builds a voice message payload with the voice flag, no text, and the file's name, duration and waveform", () => {
    const voice: OutboundVoice = { bytes: Uint8Array.from([1, 2, 3]), durationSecs: 7.2, waveform: "AAAA" };
    const payload = voiceMessagePayload(voice, null);
    expect(payload.flags).toBe(MessageFlags.IsVoiceMessage);
    expect("content" in payload).toBe(false);
    expect(payload.files).toHaveLength(1);
    const file = payload.files[0] as unknown as { name: string; duration: number; waveform: string };
    expect(file.name).toBe("voice-message.ogg");
    expect(file.duration).toBe(7.2);
    expect(file.waveform).toBe("AAAA");
    expect("reply" in payload).toBe(false);

    const withReply = voiceMessagePayload(voice, "1".repeat(18)) as unknown as {
      reply?: { messageReference: string };
    };
    expect(withReply.reply?.messageReference).toBe("1".repeat(18));
  });

  it("names voice messages in about and the now board only with a voice organ, and shows their label in read_history", async () => {
    const without = await startWorld({ aliasesPath: join(dir, "about-none.json") });
    expect(without.world.about?.()).not.toContain("Voice messages people send you");

    const voice = fakeVoice();
    const { world, fake } = await startWorld({ voice: voice.voice, aliasesPath: join(dir, "about-voice.json") });
    expect(world.about?.()).toContain("Voice messages people send you reach you as machine transcripts, which can be wrong.");
    expect(world.about?.()).toContain("A say with as_voice: true sends your words as a voice message in your own voice.");
    voice.resting = "your voice organ is starting";
    expect(world.now()).toContain("Voice messages: not now (your voice organ is starting).");

    fake.history.push(incoming({ author: MARA_AUTHOR, content: "", attachments: [VOICE], voice: true }));
    const receipt = await toolNamed(world, "read_history").run({ place: "discord:room:general", limit: 5 });
    const lines = receipt.data?.lines as string[];
    expect(lines[0]).toContain("[voice message, 7 s]");
    expect(lines[0]).not.toContain("[attachment:");
  });
});
