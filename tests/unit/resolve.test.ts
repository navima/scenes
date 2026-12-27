import { describe, expect, it } from "vitest";
import { containRect, coverRect } from "../../src/shared/geometry.ts";
import type { Conditions, Parameter, SceneMusic, TagFilter, Variant } from "../../src/shared/model.ts";
import { createProject, createScene, repairProject } from "../../src/shared/model.ts";
import {
  chooseVariant,
  effectiveFilter,
  findContradictions,
  isBroken,
  normaliseValues,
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
const music = (base: TagFilter, ...rules: [Conditions, TagFilter][]): SceneMusic => ({
  mode: "filter",
  filter: base,
  rules: rules.map(([when, add], i) => ({ id: String(i), when, add })),
});

describe("music filter (3.3)", () => {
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
    const m = music(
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
    expect(findContradictions(music(filter(["a"], [], ["a"])), parameters)).toEqual([{ values: {}, tagIds: ["a"] }]);
    expect(findContradictions(music(filter([], ["a", "b"], ["a"])), parameters)).toEqual([]);
    const m = music(filter([], ["a", "b"]), [{ time: ["night"] }, filter([], [], ["a"])], [{ weather: ["rain"] }, filter([], [], ["b"])]);
    expect(findContradictions(m, parameters)).toEqual([{ values: { time: "night", weather: "rain" }, tagIds: ["a", "b"] }]);
  });
});

describe("resolving a scene", () => {
  const project = { ...createProject(), parameters };
  const image = (id: string) => ({ assetId: id, focal: { x: 0.5, y: 0.5 } });

  it("uses silence variants, and overrides project fades", () => {
    const scene = createScene("s", null, 0);
    scene.ambience.default = { assetId: "wind", gainDb: 0 };
    scene.ambience.variants = [{ id: "v", when: { time: ["night"] }, content: null }];
    scene.imageFadeMs = 0;
    expect(resolveScene(project, scene, active)).toMatchObject({ ambience: null, image: null, imageFadeMs: 0, audioFadeMs: 3000 });
    expect(resolveScene(project, scene, { ...active, time: "day" }).ambience?.assetId).toBe("wind");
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
    scene.music = music(filter([], ["gone"]));
    project.scenes = [scene];
    const repaired = repairProject(project);
    const parents = new Map(repaired.folders.map((f) => [f.id, f.parentId]));
    for (const start of parents.keys()) {
      let steps = 0;
      for (let at: string | null = start; at !== null; at = parents.get(at) ?? null) expect(++steps).toBeLessThan(5);
    }
    expect(repaired.scenes[0]!.folderId).toBeNull();
    expect(repaired.scenes[0]!.music).toEqual(scene.music);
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
