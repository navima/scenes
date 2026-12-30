import { describe, expect, it } from "vitest";
import { containRect, coverRect } from "../../src/shared/geometry.ts";
import type { Conditions, Parameter, SceneAudio, TagFilter, Variant } from "../../src/shared/model.ts";
import { createProject, createScene, repairProject } from "../../src/shared/model.ts";
import {
  chooseVariant,
  effectiveFilter,
  findContradictions,
  findUnusedTracks,
  isBroken,
  normaliseValues,
  possibleFilters,
  resolveScene,
  trackFits,
} from "../../src/shared/resolve.ts";

const parameter = (id: string, ...values: string[]): Parameter => ({
  id,
  name: id,
  values: values.map((v) => ({ id: v, name: v })),
  defaultValueId: values[0]!,
});
const time = parameter("time", "day", "dusk", "night");
const weather = parameter("weather", "clear", "rain");
const season = parameter("season", "summer", "winter");
const parameters = [time, weather, season];
const active = { time: "night", weather: "rain", season: "winter" };
const variant = (id: string, when: Conditions): Variant<string> => ({ id, when, content: id });
const choose = (...variants: Variant<string>[]) => chooseVariant(variants, parameters, active)?.id ?? null;

const both = variant("both", { time: ["night"], weather: ["rain"] });
const night = variant("night", { time: ["night", "dusk"] });
const rain = variant("rain", { weather: ["rain"] });
const day = variant("day", { time: ["day"] });

describe("variant choice (3.2)", () => {
  it("follows the worked example in the requirements", () => {
    expect(choose(day, rain, night, both)).toBe("both");
    expect(choose(day, rain, night)).toBe("night");
    expect(choose(day, rain)).toBe("rain");
    expect(choose(day)).toBeNull();
  });

  it("compares further parameters when the highest one ties", () => {
    const timeSeason = variant("time+season", { season: ["winter"], time: ["night"] });
    expect(choose(timeSeason, both)).toBe("both");
  });

  it("uses scene order as the last tie-break", () => {
    expect(choose(night, variant("night2", { time: ["night"] }))).toBe("night");
  });

  it("never matches broken or missing conditions (PA-6)", () => {
    expect(choose(variant("a", {}), variant("b", { time: [] }), variant("c", { gone: ["x"] }))).toBeNull();
    expect(choose(variant("d", { time: ["night"], weather: [] }))).toBeNull();
    expect(isBroken({}, parameters)).toBe(true);
    expect(isBroken({ time: [] }, parameters)).toBe(true);
    expect(isBroken({ gone: ["x"] }, parameters)).toBe(true);
    expect(isBroken({ time: ["gone"] }, parameters)).toBe(true);
    expect(isBroken({ time: ["night", "gone"] }, parameters)).toBe(false);
  });
});

const filter = (allOf: string[] = [], anyOf: string[] = [], noneOf: string[] = []): TagFilter => ({ allOf, anyOf, noneOf });
const audio = (base: TagFilter, ...rules: [Conditions, TagFilter][]): SceneAudio => ({
  mode: "filter",
  filter: base,
  rules: rules.map(([when, add], i) => ({ id: String(i), when, add })),
});

describe("audio filter (3.3)", () => {
  it("applies the three lists, and empty lists add no restriction", () => {
    const track = { tagIds: ["calm", "town"] };
    expect(trackFits({ tagIds: [] }, filter())).toBe(true);
    expect(trackFits(track, filter(["calm", "town"]))).toBe(true);
    expect(trackFits(track, filter(["calm", "eerie"]))).toBe(false);
    expect(trackFits(track, filter([], ["eerie", "town"]))).toBe(true);
    expect(trackFits(track, filter([], ["eerie"]))).toBe(false);
    expect(trackFits(track, filter([], [], ["town"]))).toBe(false);
  });

  it("adds every matching rule on top of the scene filter", () => {
    const m = audio(
      filter(["calm"]),
      [{ time: ["night"] }, filter(["eerie"])],
      [{ weather: ["rain"] }, filter([], ["storm"], ["happy"])],
      [{ time: ["day"] }, filter(["never"])],
      [{}, filter(["never"])],
    );
    expect(effectiveFilter(m, active)).toEqual(filter(["calm", "eerie"], ["storm"], ["happy"]));
    expect(effectiveFilter({ mode: "none" }, active)).toBeNull();
  });

  it("finds impossible combinations (MU-9)", () => {
    expect(findContradictions(audio(filter(["a"], [], ["a"])), parameters)).toEqual([{ values: {}, tagIds: ["a"] }]);
    expect(findContradictions(audio(filter([], ["a", "b"], ["a"])), parameters)).toEqual([]);
    const m = audio(filter([], ["a", "b"]), [{ time: ["night"] }, filter([], [], ["a"])], [{ weather: ["rain"] }, filter([], [], ["b"])]);
    expect(findContradictions(m, parameters)).toEqual([{ values: { time: "night", weather: "rain" }, tagIds: ["a", "b"] }]);
  });
});

describe("unused tracks (MU-11)", () => {
  const tracks = [
    { id: "untagged", tagIds: [] },
    { id: "calm", tagIds: ["calm"] },
    { id: "calm+eerie", tagIds: ["calm", "eerie"] },
  ];
  const unused = (scenes: SceneAudio[], given = parameters) =>
    [...findUnusedTracks(tracks, possibleFilters(scenes.map((a) => ({ audio: a })), given))];

  it("flags tracks that fit no scene", () => {
    expect(unused([])).toEqual(["untagged", "calm", "calm+eerie"]);
    expect(unused([{ mode: "none" }])).toEqual(["untagged", "calm", "calm+eerie"]);
    expect(unused([audio(filter())])).toEqual([]);
    expect(unused([audio(filter(["calm"]))])).toEqual(["untagged"]);
    expect(unused([audio(filter(["eerie"])), audio(filter([], [], ["calm"]))])).toEqual(["calm"]);
  });

  it("considers rules for every parameter value", () => {
    expect(unused([audio(filter([], ["eerie"]), [{ time: ["night"] }, filter([], ["calm"])])])).toEqual(["untagged"]);
    const always = audio(filter(), [{ time: ["day", "dusk", "night"] }, filter(["eerie"])]);
    expect(unused([always])).toEqual(["untagged", "calm"]);
    expect(unused([audio(filter(["eerie"]), [{ time: ["gone"] }, filter([], ["calm"])])])).toEqual(["untagged", "calm"]);
  });

  it("does not flag tracks that may fit when there are too many combinations", () => {
    const many = Array.from({ length: 13 }, (_, i) => parameter(`p${i}`, "a", "b"));
    const rules = many.map((p): [Conditions, TagFilter] => [{ [p.id]: ["b"] }, filter([], ["calm"])]);
    expect(unused([audio(filter([], ["eerie"], ["never"]), ...rules)], many)).not.toContain("calm");
  });
});

describe("resolving a scene", () => {
  const project = { ...createProject(), parameters };
  const image = (id: string) => ({ assetId: id, focal: { x: 0.5, y: 0.5 } });

  it("overrides project fades", () => {
    const scene = createScene("s", null, 0);
    scene.imageFadeMs = 0;
    expect(resolveScene(project, scene, active)).toMatchObject({ image: null, imageFadeMs: 0, audioFadeMs: 3000 });
  });

  it("falls back to the default image when the chosen one is unusable, then to black", () => {
    const scene = createScene("s", null, 0);
    scene.image = { default: image("a"), variants: [{ id: "v", when: { time: ["night"] }, content: image("b") }] };
    expect(resolveScene(project, scene, active).image?.ref.assetId).toBe("b");
    expect(resolveScene(project, scene, active, (id) => id !== "b").image?.ref.assetId).toBe("a");
    expect(resolveScene(project, scene, active, () => false).image).toBeNull();
  });

  it("falls back to defaults for deleted active values", () => {
    expect(normaliseValues(parameters, { time: "gone", weather: "rain", other: "x" })).toEqual({ time: "day", weather: "rain", season: "summer" });
  });
});

describe("repairing untrusted projects", () => {
  it("breaks folder cycles and drops dangling references without widening filters", () => {
    const project = createProject();
    project.folders = [
      { id: "a", name: "a", parentId: "b", order: 0 },
      { id: "b", name: "b", parentId: "a", order: 0 },
      { id: "c", name: "c", parentId: "gone", order: 0 },
    ];
    const scene = createScene("s", "gone", 0);
    scene.audio = audio(filter([], ["gone"]));
    project.scenes = [scene];
    const repaired = repairProject(project);
    const parents = new Map(repaired.folders.map((f) => [f.id, f.parentId]));
    for (const start of parents.keys()) {
      let steps = 0;
      for (let at: string | null = start; at !== null; at = parents.get(at) ?? null) expect(++steps).toBeLessThan(5);
    }
    expect(repaired.scenes[0]!.folderId).toBeNull();
    expect(repaired.scenes[0]!.audio).toEqual(scene.audio);
  });
});

describe("image fit (3.8)", () => {
  it("centres the focal point, but never exposes an edge", () => {
    const box = { width: 100, height: 100 };
    const wide = { width: 400, height: 100 };
    expect(coverRect(box, wide, { x: 0.5, y: 0.5 }).left).toBe(-150);
    expect(coverRect(box, wide, { x: 0.25, y: 0.5 }).left).toBe(-50);
    expect(coverRect(box, wide, { x: 0, y: 0 }).left).toBe(0);
    expect(coverRect(box, wide, { x: 1, y: 1 })).toEqual({ left: -300, top: 0, width: 400, height: 100 });
    expect(containRect(box, wide)).toEqual({ left: 0, top: 37.5, width: 100, height: 25 });
  });
});
