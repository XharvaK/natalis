import { describe, expect, it } from "vitest";
import {
  ACT_PREFIXES, BODY_LIMIT, capabilityPath, CAPABILITY_PATH_PATTERN, isActOp, isAnalyzeOp, isReadOp, KANTUS_PLACE, KANTUS_WORLD_ID,
  LARGE_BODY_LIMIT, mayActWhileRecording, MIN_TOKEN_BYTES, overviewPath, tokenProblem, tokensEqual, WireError,
} from "./wire.js";

/** Throws the WireError the studio would answer with, and returns its status and code. */
function refusal(fn: () => unknown): { status: number; code: string } {
  try {
    fn();
  } catch (error) {
    if (error instanceof WireError) return { status: error.status, code: error.code };
    throw error;
  }
  throw new Error("expected a refusal");
}

// Every command Kantus offers its musician, by the tool Kantus's own sheets (Commands/*.md) name for it.
const KANTUS_READS = [
  "arrange.getState", "automation.getTrackMode", "chord.list", "comment.list", "compose.getRecipe", "job.list",
  "job.status", "kantus.smart.list", "library.health", "library.listPatches", "live.status", "marker.list", "midi.list",
  "plugin.list", "plugin.listCatalog", "plugin.listParams", "plugin.listPresets", "punch.get", "region.read",
  "rehearse.status", "render.status", "section.list", "session.arrangementSheet", "session.scoreSheet", "snapshot.list",
  "state.get", "state.summary", "tool.get",
];
const KANTUS_ANALYSES = [
  "analysis.evaluate", "analysis.lintScore", "analysis.masking", "analysis.measure", "analysis.measureEdit",
  "analysis.renderEvidence", "ui.screenshot",
];
const KANTUS_ACTS = [
  "arrange.setDragMode", "arrange.setSnap", "audio.extractTempoAndChords", "audio.humToBand", "audio.songSketch",
  "audio.toMidi", "automation.addPoint", "automation.clear", "automation.convertScope", "automation.regionSetPoints",
  "automation.setTrackMode", "batch.apply", "chord.add", "chord.remove", "chord.set", "clip.convertAliasToReal",
  "clip.createAlias", "clip.createAudio", "clip.createMidi", "clip.delete", "clip.move", "clip.split", "clip.trim",
  "comment.add", "comment.delete", "comment.reopen", "comment.reply", "comment.resolve", "compose.automationShape",
  "compose.detachRecipe", "compose.drumGrid", "compose.euclid", "compose.progression", "compose.seq",
  "compose.updateRecipe", "cycle.set", "cycle.toggle", "history.redo", "history.undo", "job.cancel", "kantus.chord.detect",
  "kantus.library.saveChannelStrip", "kantus.library.savePatch", "kantus.pattern.create", "kantus.pattern.setRow",
  "kantus.pattern.setStep", "kantus.pattern.toMidi", "kantus.project.saveAsTemplate", "kantus.smart.map",
  "kantus.smart.set", "kantus.tempo.analyze", "kantus.track.stack.create", "kantus.track.stack.flatten",
  "library.loadPatch", "live.arrange", "live.band", "live.create", "live.freeze", "live.jam", "live.jamKeep",
  "live.keepLast", "live.sectionStyle", "live.set", "live.toMidi", "live.write", "marker.add", "marker.cycleToMarker",
  "marker.gotoByNumber", "marker.gotoNext", "marker.gotoPrevious", "marker.move", "marker.remove", "marker.rename",
  "marker.resize", "marker.setColor", "marker.setLaneVisible", "marker.setNotes", "midi.addNotes", "midi.clean",
  "midi.quantize", "midi.removeNotes", "midi.transpose", "mixer.set", "mixer.setDimSolo", "mixer.setTrim", "plugin.bypass",
  "plugin.insert", "plugin.ir.load", "plugin.loadPreset", "plugin.outputs.add", "plugin.outputs.remove", "plugin.remove",
  "plugin.setParams", "plugin.sidechain.clear", "plugin.sidechain.set", "project.save", "punch.setAllowQuickPunchIn",
  "record.captureLastTake", "region.rename", "region.setFades", "region.setGain", "region.setLoop", "region.setMidiParams",
  "region.setMute", "region.setTranspose", "rehearse.keep", "rehearse.start", "render.cancel", "render.export",
  "section.copy", "section.delete", "section.double", "section.insert", "section.move", "section.split", "snapshot.delete",
  "snapshot.recall", "snapshot.save", "snapshot.toggleAb", "tempo.add", "tempo.remove", "tempo.set", "tempo.signatureAdd",
  "tool.set", "track.create", "track.delete", "track.rename", "track.setColor", "transport.play", "transport.setPosition",
  "transport.stop", "ui.clearHighlight", "ui.highlight",
];

const TOKEN = ["studio", "token", "0123456789abcdef", "more"].join("-");

describe("the Kantus wire's names and limits", () => {
  it("names one world and one place, and keeps 64 KiB for a usual body and 10 MB for evidence and a sync", () => {
    expect(KANTUS_WORLD_ID).toBe("kantus");
    expect(KANTUS_PLACE).toBe("kantus:studio");
    expect(BODY_LIMIT).toBe(64 * 1024);
    expect(LARGE_BODY_LIMIT).toBe(10 * 1024 * 1024);
  });
});

describe("the studio token", () => {
  it("compares tokens by their digests, so a difference anywhere is still a difference", () => {
    expect(tokensEqual(TOKEN, TOKEN)).toBe(true);
    expect(tokensEqual(TOKEN, `${TOKEN}!`)).toBe(false);
    expect(tokensEqual("", TOKEN)).toBe(false);
    expect(MIN_TOKEN_BYTES).toBe(32);
  });

  it("names why a token may not be used: missing, too short, or equal to another the body holds", () => {
    expect(tokenProblem("   ", [])).toBe("missing");
    expect(tokenProblem("short", [])).toBe("too_short");
    expect(tokenProblem(TOKEN, [])).toBeNull();
    expect(tokenProblem(TOKEN, ["", TOKEN])).toBe("matches_other");
    expect(tokenProblem(TOKEN, ["another-token-that-is-long-enough-000000"])).toBeNull();
  });
});

describe("Capabilities paths", () => {
  it("keeps a relative markdown path, whatever its depth", () => {
    expect(capabilityPath("Craft/Groove_And_Pocket.md")).toBe("Craft/Groove_And_Pocket.md");
    expect(capabilityPath("Playbooks/Vocal_PodMic_Chain.md")).toBe("Playbooks/Vocal_PodMic_Chain.md");
    expect(capabilityPath("VST3/Acme_Audio/Tape_Echo/Overview.md")).toBe("VST3/Acme_Audio/Tape_Echo/Overview.md");
    expect(CAPABILITY_PATH_PATTERN.test("Craft/Groove_And_Pocket.md")).toBe(true);
  });

  it("drops the folder's own name when the caller says it, since Capabilities/ is where these live", () => {
    expect(capabilityPath("Capabilities/Content/INDEX.md")).toBe("Content/INDEX.md");
    expect(capabilityPath("Capabilities/Craft/Groove_And_Pocket.md")).toBe("Craft/Groove_And_Pocket.md");
    expect(overviewPath("Capabilities/VST3/Acme_Audio/Tape_Echo/Overview.md")).toBe("VST3/Acme_Audio/Tape_Echo/Overview.md");
  });

  it("refuses a path that leaves the folder, starts at the root, holds a NUL, or is not markdown", () => {
    expect(refusal(() => capabilityPath("../secrets.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft/../../other.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("/Craft/Groove.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft//Groove.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft/./Groove.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft/Groove.md\0"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft/Groove.txt"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft/Groove.MD"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Capabilities"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Capabilities/.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath(".md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath(""))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft/with space.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath("Craft\\Groove.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => capabilityPath(7))).toEqual({ status: 400, code: "bad_path" });
  });

  it("writes a summary only to VST3/<Vendor>/<Plugin>/Overview.md", () => {
    expect(overviewPath("VST3/Acme_Audio/Tape_Echo/Overview.md")).toBe("VST3/Acme_Audio/Tape_Echo/Overview.md");
    expect(refusal(() => overviewPath("VST3/Acme_Audio/Tape_Echo/Notes.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => overviewPath("VST3/Acme_Audio/Overview.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => overviewPath("Playbooks/Overview.md"))).toEqual({ status: 400, code: "bad_path" });
    expect(refusal(() => overviewPath("VST3/Acme_Audio/Tape_Echo/Overview.md/"))).toEqual({ status: 400, code: "bad_path" });
  });
});

describe("the studio's operations", () => {
  it("sorts every op into the group whose tool runs it", () => {
    for (const op of KANTUS_READS) expect([op, isReadOp(op), isAnalyzeOp(op), isActOp(op)]).toEqual([op, true, false, false]);
    for (const op of KANTUS_ANALYSES) expect([op, isReadOp(op), isAnalyzeOp(op), isActOp(op)]).toEqual([op, false, true, false]);
    for (const op of KANTUS_ACTS) expect([op, isReadOp(op), isAnalyzeOp(op), isActOp(op)]).toEqual([op, false, false, true]);
    expect(ACT_PREFIXES.every((prefix) => prefix.endsWith("."))).toBe(true);
    expect(isActOp("transport.")).toBe(false);
    expect(isActOp("unknown.op")).toBe(false);
  });

  it("keeps out what swaps the whole song, reads its raw file, or sets up the summoner's computer", () => {
    for (const op of ["session.checkout", "session.commit", "session.setAudioThreads", "kantus.project.newFromTemplate",
      "kantus.midiLearn.arm", "schema.list", "command.list"]) {
      expect([op, isReadOp(op), isAnalyzeOp(op), isActOp(op)]).toEqual([op, false, false, false]);
    }
  });

  it("lets only what stops or keeps a recording run while one is made", () => {
    for (const op of ["rehearse.keep", "transport.stop", "job.cancel", "render.cancel"]) expect([op, mayActWhileRecording(op)]).toEqual([op, true]);
    for (const op of ["transport.play", "live.write", "history.undo", "track.delete"]) expect([op, mayActWhileRecording(op)]).toEqual([op, false]);
  });
});
