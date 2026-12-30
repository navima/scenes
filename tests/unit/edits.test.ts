import { produce } from "immer";
import { describe, expect, it } from "vitest";
import {
  addFolder,
  addParameter,
  addScene,
  deleteEffect,
  deleteFolder,
  deleteParameter,
  deleteParameterValue,
  duplicateScene,
  ensureTag,
  moveFolder,
  moveSceneBy,
  parameterUsage,
  placeScene,
  replaceTag,
  scenesIn,
  setTrackTag,
  tagUsage,
} from "../../src/renderer/control/state/edits.ts";
import { createProject, type Project, type Scene } from "../../src/shared/model.ts";
import { conditionsMatch, isBroken } from "../../src/shared/resolve.ts";

/** Edits run inside immer in the app, so they are tested the same way. */
const run = (project: Project, recipe: (draft: Project) => unknown) => produce(project, (draft) => void recipe(draft as Project));
const names = (project: Project, folderId: string | null) => scenesIn(project, folderId).map((s) => s.name);

describe("scenes and folders", () => {
  const base = run(createProject(), (p) => {
    const town = addFolder(p, null, "Town");
    const inner = addFolder(p, town, "Inner");
    for (const name of ["a", "b", "c"]) addScene(p, town, name);
    addScene(p, inner, "deep");
  });
  const [town, inner] = base.folders.map((f) => f.id) as [string, string];
  const id = (name: string) => base.scenes.find((s) => s.name === name)!.id;

  it("reorders, places and duplicates", () => {
    expect(names(run(base, (p) => moveSceneBy(p, id("c"), -1)), town)).toEqual(["a", "c", "b"]);
    expect(names(run(base, (p) => moveSceneBy(p, id("a"), -1)), town)).toEqual(["a", "b", "c"]);
    expect(names(run(base, (p) => placeScene(p, id("deep"), town, id("a"))), town)).toEqual(["a", "deep", "b", "c"]);
    const copied = run(base, (p) => duplicateScene(p, id("a")));
    expect(names(copied, town)).toEqual(["a", "a copy", "b", "c"]);
    expect(new Set(copied.scenes.map((s) => s.id)).size).toBe(5);
  });

  it("never moves a folder into itself, and keeps the contents of deleted folders", () => {
    expect(run(base, (p) => moveFolder(p, town, inner))).toBe(base);
    const without = run(base, (p) => deleteFolder(p, town));
    expect(names(without, null)).toEqual(["a", "b", "c"]);
    expect(without.folders).toEqual([expect.objectContaining({ id: inner, parentId: null })]);
    expect(names(without, inner)).toEqual(["deep"]);
  });
});

describe("deleting parameters (PA-6)", () => {
  const base = run(createProject(), (p) => {
    addParameter(p, "Time", ["day", "night"]);
    addParameter(p, "Weather", ["clear", "rain"]);
    const [time, weather] = p.parameters as [Project["parameters"][number], Project["parameters"][number]];
    addScene(p, null, "Inn");
    const scene = p.scenes[0]!;
    const night = time.values[1]!.id;
    scene.image.variants = [
      { id: "v", when: { [time.id]: [night], [weather.id]: [weather.values[1]!.id] }, content: { assetId: "a", focal: { x: 0.5, y: 0.5 } } },
    ];
    scene.audio = {
      mode: "filter",
      filter: { allOf: [], anyOf: [], noneOf: [] },
      rules: [{ id: "r", when: { [time.id]: [time.values[0]!.id, night] }, add: { allOf: [], anyOf: [], noneOf: [] } }],
    };
  });
  const [time, weather] = base.parameters as [Project["parameters"][number], Project["parameters"][number]];
  const [day, night] = time.values.map((v) => v.id) as [string, string];
  const rain = weather.values[1]!.id;
  const variantOf = (p: Project) => p.scenes[0]!.image.variants[0]!.when;

  it("lists the variants and rules that use a value", () => {
    expect(parameterUsage(base, time.id, night)).toEqual(["Inn: image variant 1", "Inn: audio rule 1"]);
    expect(parameterUsage(base, time.id, day)).toEqual(["Inn: audio rule 1"]);
    expect(parameterUsage(base, weather.id)).toEqual(["Inn: image variant 1"]);
  });

  it("leaves conditions without values inactive, never unconditional", () => {
    const edited = run(base, (p) => deleteParameterValue(p, time.id, night));
    expect(isBroken(variantOf(edited), edited.parameters)).toBe(true);
    expect(conditionsMatch(variantOf(edited), { [time.id]: day, [weather.id]: rain })).toBe(false);

    const removed = run(base, (p) => deleteParameter(p, time.id));
    expect(isBroken(variantOf(removed), removed.parameters)).toBe(true);
    expect(conditionsMatch(variantOf(removed), { [weather.id]: rain })).toBe(false);
  });

  it("moves the default when its value is deleted, and keeps the last value", () => {
    const edited = run(base, (p) => deleteParameterValue(p, time.id, day));
    expect(edited.parameters[0]!.defaultValueId).toBe(night);
    expect(run(edited, (p) => deleteParameterValue(p, time.id, night))).toBe(edited);
  });
});

describe("tags (MU-3, MU-4, MU-5)", () => {
  const base = run(createProject(), (p) => {
    const [calm, quiet] = [ensureTag(p, "calm")!, ensureTag(p, "Quiet")!];
    const track = { assetId: "x", title: "t", durationMs: 0, gainDb: 0 };
    p.tracks = [{ ...track, id: "1", tagIds: [calm, quiet] }, { ...track, id: "2", tagIds: [quiet] }];
    addScene(p, null, "Inn");
    p.scenes[0]!.audio = { mode: "filter", filter: { allOf: [quiet], anyOf: [calm, quiet], noneOf: [] }, rules: [] };
  });
  const [calm, quiet] = base.tags.map((t) => t.id) as [string, string];
  const filterOf = (p: Project) => (p.scenes[0]!.audio as Extract<Scene["audio"], { mode: "filter" }>).filter;

  it("treats names as trimmed and case-insensitive", () => {
    const same = run(base, (p) => expect(ensureTag(p, "  CALM ")).toBe(calm));
    expect(same.tags).toHaveLength(2);
    run(base, (p) => expect(ensureTag(p, "   ")).toBeNull());
  });

  it("reports use, merges and deletes everywhere without duplicates", () => {
    expect(tagUsage(base, quiet)).toEqual({ tracks: 2, filters: ["Inn: audio filter"] });
    const merged = run(base, (p) => replaceTag(p, quiet, calm));
    expect(merged.tracks.map((t) => t.tagIds)).toEqual([[calm], [calm]]);
    expect(filterOf(merged)).toEqual({ allOf: [calm], anyOf: [calm], noneOf: [] });
    const deleted = run(base, (p) => replaceTag(p, quiet, null));
    expect(deleted.tracks.map((t) => t.tagIds)).toEqual([[calm], []]);
    expect(filterOf(deleted)).toEqual({ allOf: [], anyOf: [calm], noneOf: [] });
    expect(deleted.tags).toHaveLength(1);
  });

  it("changes several tracks at once", () => {
    const added = run(base, (p) => setTrackTag(p, new Set(["1", "2"]), calm, true));
    expect(added.tracks.map((t) => t.tagIds)).toEqual([[calm, quiet], [quiet, calm]]);
    const removed = run(added, (p) => setTrackTag(p, new Set(["1", "2"]), quiet, false));
    expect(removed.tracks.map((t) => t.tagIds)).toEqual([[calm], [calm]]);
  });
});

it("unpins deleted effects", () => {
  const project = run(createProject(), (p) => {
    p.effects = [{ id: "e", assetId: "x", name: "Door", gainDb: 0 }];
    addScene(p, null, "Inn");
    p.scenes[0]!.pinnedEffectIds = ["e"];
    deleteEffect(p, "e");
  });
  expect(project.scenes[0]!.pinnedEffectIds).toEqual([]);
});
