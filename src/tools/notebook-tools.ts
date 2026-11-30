// The core memory tools: your notebook (plain notes kept with git) and your river (what has happened to you).
// Each tool checks its own arguments and answers with a receipt in plain words. A refused act says why.
// Notebook writes are attributed to "thread:<thread>" with the reason you gave.

import { NotebookError, type Notebook, type Receipt, type RiverRow, type Tool, type ToolContext } from "../contracts.js";
import { protectedNoteReason } from "../entity/commitments.js";
import { notebookPathOf } from "../notebook/git-notebook.js";
import type { LinkStore } from "../river/links.js";
import { sectionOf } from "../notebook/sections.js";

const READ_LIMIT = 20_000;
const RECALL_DEFAULT = 10;
const RECALL_MAX = 20;
const RECALL_SEQS_MAX = 20;
const HIT_TEXT_LIMIT = 1_000;
/** What the river says in place of a forgotten row's words. */
const FORGOTTEN_TEXT = "(forgotten)";
const LIST_LIMIT = 200;
const FORGET_SEQS_MAX = 200;

type Args = Record<string, unknown>;
type Checked<T> = { ok: true; value: T } | { ok: false; receipt: Receipt };

export type NotebookToolOptions = {
  /** When given, trashing a note also drops every saved link to or from it (U10). */
  links?: LinkStore;
  /** True when this thread sees private/. Absent means no, so private links stay hidden. */
  privateView?: (thread: string) => boolean;
};

export function notebookTools(options: NotebookToolOptions = {}): Tool[] {
  // Notebook calls are local and short: after a turn deadline they are let finish, so a retry never repeats a write.
  return [
    readNote(options),
    capLocked(writeNote),
    capLocked(editNote),
    capLocked(appendNote),
    listNotes,
    trashNote(options.links),
    renameNote(options.links),
    recall,
    forget,
  ].map((tool) => ({ ...tool, settles: true }));
}

const readNote = (options: NotebookToolOptions): Tool => ({
  spec: {
    name: "read_note",
    description:
      "Read one of your notes. Give the path it is kept at, for example \"people/mara.md\". Add section with a heading, such as \"## Work\", to read that whole section.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the note inside your notebook." },
        section: { type: "string", description: "Optional: a heading in the note. Its whole section is returned." },
      },
      required: ["path"],
    },
  },
  async run(args, context) {
    const path = requireText(args, "path", "The note path", { trim: true });
    if (!path.ok) return path.receipt;
    const wanted = optionalText(args, "section", "The section heading", { trim: true });
    if (!wanted.ok) return wanted.receipt;
    if (wanted.value !== undefined && wanted.value === "") {
      return refuse("bad_arguments", "The section heading cannot be empty.", "section is empty");
    }
    const note = notebookPathOf(path.value) ?? path.value;
    return guarded(async () => {
      const body = context.notebook.read(path.value);
      if (body === null) return refuse("not_found", "There is no note at that path.");
      const section = wanted.value === undefined ? undefined : sectionOf(body, wanted.value);
      if (wanted.value !== undefined && section === undefined) {
        return refuse(
          "section_not_found",
          `There is no heading "${wanted.value}" in ${path.value}.`,
          `the note has no heading "${wanted.value}"`,
        );
      }
      const linked = linksOf(options, context.thread, note);
      if (section !== undefined) {
        return {
          ok: true,
          summary: `Read ${path.value}, section ${section.heading}.${linked.summary}`,
          data: {
            path: path.value,
            section: section.heading,
            text: section.text,
            chars: charCount(section.text),
            truncated: false,
            ...linked.data,
          },
        };
      }
      const truncated = body.length > READ_LIMIT;
      const text = truncated
        ? `${body.slice(0, READ_LIMIT)}\n\n[Truncated: the note has ${body.length} characters; the first ${READ_LIMIT} are shown.]`
        : body;
      return {
        ok: true,
        summary: `Read ${path.value}.${linked.summary}`,
        data: { path: path.value, text, chars: body.length, truncated, ...linked.data },
      };
    });
  },
});

const writeNote: Tool = {
  spec: {
    name: "write_note",
    description:
      "Write a whole note, creating it or replacing what is there. Say why in one short line; the reason is kept with the change. A note whose first line is \"triggers: word, word\" is shown to you whenever a new message uses one of those words.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the note inside your notebook." },
        text: { type: "string", description: "The whole text of the note." },
        why: { type: "string", description: "Why you are writing it, in one short line." },
        new_note: { type: "boolean", description: "True to make a new note even though similar notes exist." },
      },
      required: ["path", "text", "why"],
    },
  },
  async run(args, context) {
    const path = requireText(args, "path", "The note path", { trim: true });
    if (!path.ok) return path.receipt;
    const held = protectedRefusal(path.value);
    if (held !== undefined) return held;
    const text = requireText(args, "text", "The note text", { allowEmpty: true });
    if (!text.ok) return text.receipt;
    const why = requireText(args, "why", "The reason");
    if (!why.ok) return why.receipt;
    const existing = context.notebook.read(notebookPathOf(path.value) ?? path.value);
    const full = capRefusal(path.value, existing, text.value);
    if (full !== undefined) return full;
    if (existing === null && args["new_note"] !== true) {
      const near = nearbyNotes(context.notebook, path.value, text.value);
      if (near.length > 0) {
        return refuse(
          "nearby_notes",
          `Similar notes exist, so nothing was written yet: ${near.join(", ")}.`,
          `Before making ${path.value}, see these notes that look near it: ${near.join(", ")}. Update one of them, or write again with new_note: true to make the new note.`,
        );
      }
    }
    return guarded(async () => {
      await context.notebook.write(path.value, text.value, why.value, authorOf(context));
      return { ok: true, summary: `Wrote ${path.value}.`, data: { path: path.value, chars: charCount(text.value) } };
    });
  },
};

const editNote: Tool = {
  spec: {
    name: "edit_note",
    description:
      "Change one passage in a note. The text to find must appear exactly once in the note; if it appears more than once, use a longer piece.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the note inside your notebook." },
        find: { type: "string", description: "The exact text to replace." },
        replace: { type: "string", description: "What to put in its place. May be empty." },
        why: { type: "string", description: "Why you are changing it, in one short line." },
      },
      required: ["path", "find", "replace", "why"],
    },
  },
  async run(args, context) {
    const path = requireText(args, "path", "The note path", { trim: true });
    if (!path.ok) return path.receipt;
    const held = protectedRefusal(path.value);
    if (held !== undefined) return held;
    const find = requireText(args, "find", "The text to find");
    if (!find.ok) return find.receipt;
    const replace = requireText(args, "replace", "The replacement text", { allowEmpty: true });
    if (!replace.ok) return replace.receipt;
    const why = requireText(args, "why", "The reason");
    if (!why.ok) return why.receipt;
    const variant = capSpellingRefusal(path.value);
    if (variant !== undefined) return variant;
    const current = capOf(path.value) === undefined ? null : context.notebook.read(notebookPathOf(path.value) ?? path.value);
    if (current !== null && current.includes(find.value)) {
      const at = current.indexOf(find.value);
      const full = capRefusal(path.value, current, current.slice(0, at) + replace.value + current.slice(at + find.value.length));
      if (full !== undefined) return full;
    }
    return guarded(
      async () => {
        await context.notebook.edit(path.value, find.value, replace.value, why.value, authorOf(context));
        return { ok: true, summary: `Changed one passage in ${path.value}.`, data: { path: path.value } };
      },
      {
        not_found: "I could not find that text in the note. Read the note again and copy the exact wording.",
        ambiguous: "That text appears more than once in the note. Use a longer piece so it is unique.",
      },
    );
  },
};

const appendNote: Tool = {
  spec: {
    name: "append_note",
    description: "Add text to the end of a note. The note is created if it does not exist yet.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the note inside your notebook." },
        text: { type: "string", description: "The text to add at the end." },
        why: { type: "string", description: "Why you are adding it, in one short line." },
      },
      required: ["path", "text", "why"],
    },
  },
  async run(args, context) {
    const path = requireText(args, "path", "The note path", { trim: true });
    if (!path.ok) return path.receipt;
    const held = protectedRefusal(path.value);
    if (held !== undefined) return held;
    const text = requireText(args, "text", "The text to add", { allowEmpty: true });
    if (!text.ok) return text.receipt;
    const why = requireText(args, "why", "The reason");
    if (!why.ok) return why.receipt;
    if (capOf(path.value) !== undefined) {
      const current = context.notebook.read(notebookPathOf(path.value) ?? path.value) ?? "";
      // The notebook adds one line break before the text when the note does not end with one.
      const separator = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
      const full = capRefusal(path.value, current, current + separator + text.value);
      if (full !== undefined) return full;
    }
    return guarded(async () => {
      await context.notebook.append(path.value, text.value, why.value, authorOf(context));
      return { ok: true, summary: `Added to ${path.value}.`, data: { path: path.value, chars: charCount(text.value) } };
    });
  },
};

const listNotes: Tool = {
  spec: {
    name: "list_notes",
    description: "List the notes in your notebook, or only those inside one folder such as \"people\".",
    parameters: {
      type: "object",
      properties: { dir: { type: "string", description: "Optional folder inside your notebook." } },
    },
  },
  async run(args, context) {
    const dir = optionalText(args, "dir", "The folder", { trim: true });
    if (!dir.ok) return dir.receipt;
    const folder = dir.value === undefined || dir.value === "" ? undefined : dir.value;
    return guarded(async () => {
      const entries = context.notebook.list(folder);
      const shown = entries.slice(0, LIST_LIMIT).map((entry) => ({
        path: entry.path,
        bytes: entry.bytes,
        modified: new Date(entry.modifiedMs).toISOString(),
        firstLine: entry.firstLine,
      }));
      const where = folder === undefined ? "" : ` in ${folder}`;
      const summary =
        entries.length === 0 ? `There are no notes${where}.` : `Found ${entries.length} note(s)${where}.`;
      return {
        ok: true,
        summary,
        data: { entries: shown, truncated: entries.length > LIST_LIMIT },
      };
    });
  },
};

const trashNote = (links: LinkStore | undefined): Tool => ({
  spec: {
    name: "trash_note",
    description:
      "Move a note to your trash. Nothing is deleted for good, so the note can be brought back later. Say why in one short line.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the note inside your notebook." },
        why: { type: "string", description: "Why you are moving it, in one short line." },
      },
      required: ["path", "why"],
    },
  },
  async run(args, context) {
    const path = requireText(args, "path", "The note path", { trim: true });
    if (!path.ok) return path.receipt;
    const held = protectedRefusal(path.value);
    if (held !== undefined) return held;
    const note = notebookPathOf(path.value) ?? path.value;
    const fixed = fixedPlaceRefusal(note, "moved to the trash");
    if (fixed !== undefined) return fixed;
    const why = requireText(args, "why", "The reason");
    if (!why.ok) return why.receipt;
    return guarded(async () => {
      await context.notebook.remove(note, why.value, authorOf(context));
      // A retired note keeps no authority: every saved link to or from it goes with it (U10).
      const dropped = links === undefined ? 0 : links.dropForNote(note);
      if (dropped === 0) return { ok: true, summary: `Moved ${note} to the trash.`, data: { path: note } };
      return {
        ok: true,
        summary: `Moved ${note} to the trash and dropped ${dropped} saved link(s).`,
        data: { path: note, linksDropped: dropped },
      };
    });
  },
});

const renameNote = (links: LinkStore | undefined): Tool => ({
  spec: {
    name: "rename_note",
    description: "Move or rename one of your notes. Its history and its links go with it. Say why in one short line.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of the note inside your notebook." },
        to: { type: "string", description: "The new path inside your notebook." },
        why: { type: "string", description: "Why you are moving it, in one short line." },
      },
      required: ["path", "to", "why"],
    },
  },
  async run(args, context) {
    const path = requireText(args, "path", "The note path", { trim: true });
    if (!path.ok) return path.receipt;
    const to = requireText(args, "to", "The new note path", { trim: true });
    if (!to.ok) return to.receipt;
    const held = protectedRefusal(path.value) ?? protectedRefusal(to.value);
    if (held !== undefined) return held;
    const from = notebookPathOf(path.value) ?? path.value;
    const target = notebookPathOf(to.value) ?? to.value;
    for (const note of [from, target]) {
      const fixed = fixedPlaceRefusal(note, "renamed or replaced by a rename");
      if (fixed !== undefined) return fixed;
      if (note === "trash" || note.startsWith("trash/")) {
        return refuse(
          "bad_arguments",
          "Use trash_note to move a note to the trash.",
          "A note in trash/ is kept there, not renamed.",
        );
      }
    }
    const why = requireText(args, "why", "The reason");
    if (!why.ok) return why.receipt;
    return guarded(async () => {
      await context.notebook.rename(from, target, why.value, authorOf(context));
      const repair = links === undefined ? { repaired: 0, dropped: 0 } : links.repairRename(from, target);
      let summary = `Renamed ${from} to ${target}.`;
      if (repair.repaired > 0 && repair.dropped > 0) {
        summary += ` Repointed ${repair.repaired} link(s), dropped ${repair.dropped}.`;
      } else if (repair.repaired > 0) {
        summary += ` Repointed ${repair.repaired} link(s).`;
      } else if (repair.dropped > 0) {
        summary += ` Dropped ${repair.dropped} link(s).`;
      }
      return {
        ok: true,
        summary,
        data: { path: from, to: target, linksRepointed: repair.repaired, linksDropped: repair.dropped },
      };
    });
  },
});

const recall: Tool = {
  spec: {
    name: "recall",
    description: `Search what has happened to you (your river) and your notebook for some words, or open rows of your river by their numbers. A search gives up to ${RECALL_MAX} matches, mixed from both; row numbers give those rows whole, in seq order.`,
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The words to look for. Not case-sensitive. Give this or seqs." },
        seqs: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          minItems: 1,
          maxItems: RECALL_SEQS_MAX,
          description: `The row numbers to open whole, from 1 to ${RECALL_SEQS_MAX} of them. Give this or query.`,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: RECALL_MAX,
          description: `How many matches to return, from 1 to ${RECALL_MAX}. Default ${RECALL_DEFAULT}.`,
        },
      },
    },
  },
  async run(args, context) {
    const hasQuery = args["query"] !== undefined;
    const hasSeqs = args["seqs"] !== undefined;
    if (!hasQuery && !hasSeqs) {
      return refuse("bad_arguments", "Give some words to look for, or some row numbers to open.");
    }
    if (hasSeqs) {
      const seqs = requireRecallSeqs(args["seqs"]);
      if (!seqs.ok) return seqs.receipt;
      return openRows(seqs.value, context);
    }
    const query = requireText(args, "query", "The words to look for", { trim: true });
    if (!query.ok) return query.receipt;
    const limit = optionalInteger(args, "limit", RECALL_DEFAULT, 1, RECALL_MAX);
    if (!limit.ok) return limit.receipt;
    return guarded(async () => {
      const riverRows = context.river
        .search(query.value, { limit: RECALL_MAX })
        .map((hit) => hit.row)
        .sort((a, b) => b.seq - a.seq);
      const noteLines = searchNotebookWords(context.notebook, query.value);

      // Round-robin: newest river rows and notebook lines take turns, so neither crowds out the other.
      const hits: Array<Record<string, unknown>> = [];
      let r = 0;
      let n = 0;
      while (hits.length < limit.value && (r < riverRows.length || n < noteLines.length)) {
        const row = riverRows[r];
        if (row !== undefined) {
          hits.push({
            from: "river",
            seq: row.seq,
            when: new Date(row.atMs).toISOString(),
            thread: row.thread,
            text: clip(row.text ?? ""),
          });
          r += 1;
        }
        const line = noteLines[n];
        if (hits.length < limit.value && line !== undefined) {
          hits.push({ from: "notebook", path: line.path, line: line.line, text: clip(line.text) });
          n += 1;
        }
      }

      const summary =
        hits.length === 0
          ? `Nothing matched "${query.value}".`
          : `Found ${hits.length} match(es) for "${query.value}".`;
      return { ok: true, summary, data: { query: query.value, hits } };
    });
  },
};

// A query is usually a few words, not a phrase that sits on one line. Lines are ranked by how many of the words
// they hold; the whole phrase, when a line has it, counts as every word.
function searchNotebookWords(notebook: Notebook, query: string): Array<{ path: string; line: number; text: string }> {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter((word) => word.length > 0))];
  const scored = new Map<string, { hit: { path: string; line: number; text: string }; score: number }>();
  const add = (hits: Array<{ path: string; line: number; text: string }>, points: number) => {
    for (const hit of hits) {
      const key = `${hit.path}:${hit.line}`;
      const seen = scored.get(key);
      if (seen === undefined) scored.set(key, { hit, score: points });
      else seen.score += points;
    }
  };
  add(notebook.search(query, RECALL_MAX), words.length);
  if (words.length > 1) for (const word of words) add(notebook.search(word, RECALL_MAX * 4), 1);
  return [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, RECALL_MAX)
    .map((entry) => entry.hit);
}

/** V0: the named river rows, whole, in seq order. A missing row refuses the whole call. */
async function openRows(seqs: readonly number[], context: ToolContext): Promise<Receipt> {
  const hits: Array<Record<string, unknown>> = [];
  for (const seq of [...new Set(seqs)].sort((a, b) => a - b)) {
    const [row] = context.river.read({ sinceSeq: seq - 1, untilSeq: seq, limit: 1 });
    if (row === undefined) {
      return refuse("not_found", `There is no row ${seq}.`, `no river row ${seq}`);
    }
    hits.push({
      from: "river",
      seq: row.seq,
      when: new Date(row.atMs).toISOString(),
      thread: row.thread,
      text: isForgottenRow(row) ? FORGOTTEN_TEXT : row.text ?? "",
    });
  }
  return { ok: true, summary: `Read ${hits.length} ${hits.length === 1 ? "row" : "rows"}.`, data: { hits } };
}

/** True when a row was erased by forget, or is the tombstone that marks an erased place. */
function isForgottenRow(row: RiverRow): boolean {
  if (row.kind === "tombstone") return true;
  const forgotten = (row as { forgotten?: unknown }).forgotten;
  if (typeof forgotten === "boolean") return forgotten;
  return row.text === undefined && row.data === undefined;
}

const forget: Tool = {
  spec: {
    name: "forget",
    description:
      "Erase rows from your river: either the rows that contain some words, or the rows with the given numbers (seqs). Erased rows are gone for good; a tombstone marks where they were. Say why in one short line.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words; every row whose text contains them is erased." },
        seqs: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "The row numbers to erase.",
        },
        why: { type: "string", description: "Why you are erasing them, in one short line." },
      },
      required: ["why"],
    },
  },
  async run(args, context) {
    const why = requireText(args, "why", "The reason");
    if (!why.ok) return why.receipt;
    const hasQuery = args["query"] !== undefined;
    const hasSeqs = args["seqs"] !== undefined;
    if (hasQuery === hasSeqs) {
      return refuse(
        "bad_arguments",
        "Give either some words to forget or a list of row numbers, not both and not neither.",
      );
    }

    let match: { text: string } | { seqs: number[] };
    if (hasQuery) {
      const query = requireText(args, "query", "The words to forget", { trim: true });
      if (!query.ok) return query.receipt;
      match = { text: query.value };
    } else {
      const seqs = requireSeqs(args["seqs"]);
      if (!seqs.ok) return seqs.receipt;
      match = { seqs: seqs.value };
    }

    return guarded(async () => {
      const erased = context.river.forget(match, "self", why.value);
      if (erased === 0) {
        return { ok: true, summary: "Nothing matched, so nothing was forgotten.", data: { erased: 0 } };
      }
      return {
        ok: true,
        summary: `Forgot ${erased} row(s) from your river.`,
        data: { erased },
      };
    });
  },
};

// ---------------------------------------------------------------------------------------------------
// Helpers

function authorOf(context: ToolContext): string {
  return `thread:${context.thread}`;
}

/** The links a read shows: one sentence for the summary and the same links for the data, or nothing at all. */
function linksOf(
  options: NotebookToolOptions,
  thread: string,
  note: string,
): { summary: string; data: { links?: Array<{ relation: string; from: string; to: string; reason: string }> } } {
  const found =
    options.links === undefined ? [] : options.links.forNote(note, options.privateView?.(thread) ?? false);
  if (found.length === 0) return { summary: "", data: {} };
  const parts = found.map((link) =>
    link.to === note ? `${link.from} ${link.relation} it` : `it ${link.relation} ${link.to}`,
  );
  return {
    summary: ` Linked: ${parts.join("; ")}.`,
    data: {
      links: found.map((link) => ({ relation: link.relation, from: link.from, to: link.to, reason: link.reason })),
    },
  };
}

/** The refusal for a note only the body may change, or undefined when the Lar may change it. */
const NEARBY_LIMIT = 5;

/** Common words that say nothing about what a note is about (NIT-2). */
export const COMMON_WORDS: ReadonlySet<string> = new Set([
  "about", "after", "again", "also", "back", "been", "before", "being", "come", "could", "does", "done", "down", "each",
  "even", "from", "have", "here", "into", "just", "know", "like", "made", "make", "many", "more", "most", "much", "must",
  "need", "note", "notes", "only", "other", "over", "said", "same", "some", "such", "than", "that", "their", "them", "then",
  "there", "these", "they", "thing", "things", "this", "those", "time", "very", "want", "were", "what", "when", "where",
  "which", "while", "will", "with", "would", "your", "today",
]);

function wordsOf(text: string): Set<string> {
  return new Set([...text.toLowerCase().matchAll(/\p{L}{4,}/gu)].map((m) => m[0]).filter((w) => !COMMON_WORDS.has(w)));
}

function stemOf(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.[^.]*$/, "");
}

/** Notes that share a word (4+ letters) with a new note's file name or first line. Not README files, not trash. */
export function nearbyNotes(notebook: Notebook, path: string, text: string): string[] {
  const words = new Set([...wordsOf(stemOf(path)), ...wordsOf(text.split("\n")[0] ?? "")]);
  if (words.size === 0) return [];
  const near: string[] = [];
  for (const entry of notebook.list()) {
    if (entry.path === (notebookPathOf(path) ?? path) || entry.path.startsWith("trash/") || stemOf(entry.path) === "README") continue;
    const theirs = new Set([...wordsOf(stemOf(entry.path)), ...wordsOf(entry.firstLine)]);
    if ([...words].some((word) => theirs.has(word))) near.push(entry.path);
    if (near.length >= NEARBY_LIMIT) break;
  }
  return near;
}

/**
 * Size cap on the core self note that is always in her context: character.md only (life.md has no cap, by the Owner's ruling). A change that would make one longer than its cap is
 * refused; a change that leaves it no longer is allowed, so a note already over the cap can still be trimmed.
 */
/** Notes the body reads at a fixed path every turn. A rename may not move them away or put another note in their place
 * (that would also skip the size cap on self/character.md). */
const FIXED_PLACE_NOTES: ReadonlySet<string> = new Set(["self/character.md", "self/life.md"]);

/** The refusal for a note the body reads at a fixed place, or undefined when the note may move. */
function fixedPlaceRefusal(note: string, verb: string): Receipt | undefined {
  if (!FIXED_PLACE_NOTES.has(note.toLowerCase())) return undefined;
  return refuse(
    "fixed_place",
    `${note} stays where it is, because the body reads it there. Edit it in place.`,
    `${note} cannot be ${verb}.`,
  );
}

export const CORE_NOTE_CAPS: Readonly<Record<string, number>> = { "self/character.md": 8000 };

/** Characters as Unicode code points: an emoji or an accented letter counts as one, whatever its bytes. */
export function charCount(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/** The cap for a path under any spelling the notebook accepts ("./self/", "self//", any case), or undefined. */
function capOf(path: string): number | undefined {
  const key = (notebookPathOf(path) ?? path).toLowerCase();
  return Object.hasOwn(CORE_NOTE_CAPS, key) ? CORE_NOTE_CAPS[key] : undefined;
}

// One change at a time to a capped note in one notebook: the size check and the write it allows run as one step, so
// two turns on the same notebook cannot both pass the check against the same length (NIT-1). Each notebook has its
// own queue, so a write that hangs in one Lar does not hold another Lar (NIT-A). Other paths are not held.
const capTails = new Map<string, Promise<unknown>>();

function capLocked(tool: Tool): Tool {
  return {
    spec: tool.spec,
    run(args, context) {
      const path = typeof args["path"] === "string" ? args["path"].trim() : "";
      if (capOf(path) === undefined) return tool.run(args, context);
      const key = context.notebook.root;
      const tail = capTails.get(key) ?? Promise.resolve();
      const run = tail.then(() => tool.run(args, context));
      const settled = run.catch(() => undefined);
      capTails.set(key, settled);
      void settled.then(() => {
        // Drop a notebook's entry once its last job has finished, so the map does not keep every notebook forever.
        if (capTails.get(key) === settled) capTails.delete(key);
      });
      return run;
    },
  };
}

/** A case variant of a capped path is another file on some hosts and the same file on others: refused, never guessed. */
function capSpellingRefusal(path: string): Receipt | undefined {
  const cap = capOf(path);
  if (cap === undefined) return undefined;
  const canonical = (notebookPathOf(path) ?? path).toLowerCase();
  if (notebookPathOf(path) === canonical) return undefined;
  return refuse("core_note_full", `Write ${canonical} with that exact spelling; nothing was changed.`, `${canonical} is capped at ${cap} characters and must be named exactly.`);
}

function capRefusal(path: string, before: string | null, next: string): Receipt | undefined {
  const cap = capOf(path);
  if (cap === undefined) return undefined;
  const variant = capSpellingRefusal(path);
  if (variant !== undefined) return variant;
  const after = charCount(next);
  if (after <= cap || after <= charCount(before ?? "")) return undefined;
  return refuse(
    "core_note_full",
    `${path} would be ${after} characters, over its cap of ${cap}, so nothing was changed.`,
    `${path} is always in your context and is capped at ${cap} characters. Shorten it, or move detail into another note.`,
  );
}

function protectedRefusal(path: string): Receipt | undefined {
  const reason = protectedNoteReason(path);
  return reason === undefined ? undefined : refuse("protected", reason, reason);
}

function refuse(code: string, summary: string, reason: string = summary): Receipt {
  return { ok: false, summary, refused: { code, reason } };
}

/** Runs a notebook act; a NotebookError becomes a plain refusal. Other errors go to the loop as tool errors. */
async function guarded(
  act: () => Promise<Receipt>,
  overrides: Partial<Record<NotebookError["kind"], string>> = {},
): Promise<Receipt> {
  try {
    return await act();
  } catch (err) {
    if (!(err instanceof NotebookError)) throw err;
    const summary = overrides[err.kind] ?? NOTEBOOK_SUMMARY[err.kind];
    return refuse(err.kind, summary, err.message);
  }
}

const NOTEBOOK_SUMMARY: Record<NotebookError["kind"], string> = {
  bad_path: "That path is not allowed in your notebook. Use a relative path such as \"people/mara.md\".",
  not_found: "There is no note at that path.",
  ambiguous: "That text appears more than once in the note.",
  private: "That note is private, so it cannot be changed here.",
  io: "The notebook could not save that. Try again.",
};

function requireText(
  args: Args,
  key: string,
  label: string,
  options: { trim?: boolean; allowEmpty?: boolean } = {},
): Checked<string> {
  const raw = args[key];
  if (typeof raw !== "string") {
    return { ok: false, receipt: refuse("bad_arguments", `${label} is missing or is not text.`, `${key} must be text`) };
  }
  const value = options.trim === true ? raw.trim() : raw;
  if (!options.allowEmpty && value.trim() === "") {
    return { ok: false, receipt: refuse("bad_arguments", `${label} cannot be empty.`, `${key} is empty`) };
  }
  return { ok: true, value };
}

function optionalText(
  args: Args,
  key: string,
  label: string,
  options: { trim?: boolean } = {},
): Checked<string | undefined> {
  if (args[key] === undefined) return { ok: true, value: undefined };
  const checked = requireText(args, key, label, { ...options, allowEmpty: true });
  return checked.ok ? { ok: true, value: checked.value } : checked;
}

function optionalInteger(args: Args, key: string, fallback: number, min: number, max: number): Checked<number> {
  const raw = args[key];
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    return {
      ok: false,
      receipt: refuse("bad_arguments", `The limit must be a whole number from ${min} to ${max}.`, `limit out of range`),
    };
  }
  return { ok: true, value: raw };
}

/** V0: 1 to 20 whole row numbers to open. */
function requireRecallSeqs(raw: unknown): Checked<number[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      receipt: refuse("bad_arguments", `Give 1 to ${RECALL_SEQS_MAX} row numbers to open.`, "seqs must be a non-empty list"),
    };
  }
  if (raw.length > RECALL_SEQS_MAX) {
    return {
      ok: false,
      receipt: refuse("bad_arguments", `Give at most ${RECALL_SEQS_MAX} row numbers at a time.`, "seqs too long"),
    };
  }
  const seqs: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1) {
      return {
        ok: false,
        receipt: refuse("bad_arguments", "Row numbers must be whole numbers, starting at 1.", "seqs must be positive integers"),
      };
    }
    seqs.push(item);
  }
  return { ok: true, value: seqs };
}

function requireSeqs(raw: unknown): Checked<number[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, receipt: refuse("bad_arguments", "Give at least one row number.", "seqs must be a non-empty list") };
  }
  if (raw.length > FORGET_SEQS_MAX) {
    return {
      ok: false,
      receipt: refuse("bad_arguments", `Give at most ${FORGET_SEQS_MAX} row numbers at a time.`, "seqs too long"),
    };
  }
  const seqs: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 1) {
      return {
        ok: false,
        receipt: refuse("bad_arguments", "Row numbers must be whole numbers, starting at 1.", "seqs must be positive integers"),
      };
    }
    seqs.push(item);
  }
  return { ok: true, value: seqs };
}

function clip(text: string): string {
  return text.length > HIT_TEXT_LIMIT ? `${text.slice(0, HIT_TEXT_LIMIT)}...` : text;
}
