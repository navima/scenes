import type {
  ActiveValues,
  AmbienceRef,
  Conditions,
  Fit,
  Id,
  ImageRef,
  Parameter,
  Project,
  Scene,
  SceneMusic,
  TagFilter,
  Track,
  Variant,
} from "./model.ts";

export function defaultValues(parameters: Parameter[]): ActiveValues {
  return Object.fromEntries(parameters.map((p) => [p.id, p.defaultValueId]));
}

/** Drops unknown parameters and values, falling back to defaults. */
export function normaliseValues(parameters: Parameter[], active: ActiveValues): ActiveValues {
  return Object.fromEntries(
    parameters.map((p) => {
      const value = active[p.id];
      return [p.id, value !== undefined && p.values.some((v) => v.id === value) ? value : p.defaultValueId];
    }),
  );
}

/**
 * Conditions that can never match: none at all, or an entry without any value that still exists.
 * These must be flagged in the editor and never treated as unconditional (PA-6).
 */
export function isBroken(when: Conditions, parameters: Parameter[]): boolean {
  const entries = Object.entries(when);
  if (entries.length === 0) return true;
  return entries.some(([parameterId, accepted]) => {
    const parameter = parameters.find((p) => p.id === parameterId);
    return !parameter || !parameter.values.some((v) => accepted.includes(v.id));
  });
}

export function conditionsMatch(when: Conditions, active: ActiveValues): boolean {
  const entries = Object.entries(when);
  return (
    entries.length > 0 &&
    entries.every(([parameterId, accepted]) => {
      const value = active[parameterId];
      return value !== undefined && accepted.includes(value);
    })
  );
}

/** Implements the variant choice rules in section 3.2. Returns null when the default applies. */
export function chooseVariant<T>(
  variants: Variant<T>[],
  parameters: Parameter[],
  active: ActiveValues,
): Variant<T> | null {
  let best: Variant<T> | null = null;
  for (const candidate of variants) {
    if (!conditionsMatch(candidate.when, active)) continue;
    if (!best || isMoreSpecific(candidate.when, best.when, parameters)) best = candidate;
  }
  return best;
}

function isMoreSpecific(a: Conditions, b: Conditions, parameters: Parameter[]): boolean {
  const difference = Object.keys(a).length - Object.keys(b).length;
  if (difference !== 0) return difference > 0;
  for (const { id } of parameters) {
    const inA = Object.hasOwn(a, id);
    if (inA !== Object.hasOwn(b, id)) return inA;
  }
  return false;
}

const union = (a: Id[], b: Id[]): Id[] => [...new Set([...a, ...b])];

export function effectiveFilter(music: SceneMusic, active: ActiveValues): TagFilter | null {
  if (music.mode === "none") return null;
  let filter = music.filter;
  for (const rule of music.rules) {
    if (!conditionsMatch(rule.when, active)) continue;
    filter = {
      allOf: union(filter.allOf, rule.add.allOf),
      anyOf: union(filter.anyOf, rule.add.anyOf),
      noneOf: union(filter.noneOf, rule.add.noneOf),
    };
  }
  return filter;
}

export function trackFits(track: Pick<Track, "tagIds">, filter: TagFilter): boolean {
  const has = (tag: Id) => track.tagIds.includes(tag);
  return (
    filter.allOf.every(has) &&
    (filter.anyOf.length === 0 || filter.anyOf.some(has)) &&
    !filter.noneOf.some(has)
  );
}

/** Returns the tags that make a filter impossible to satisfy, or an empty list. */
export function contradictingTags(filter: TagFilter): Id[] {
  const direct = filter.allOf.filter((tag) => filter.noneOf.includes(tag));
  if (direct.length > 0) return direct;
  const anyExcluded = filter.anyOf.length > 0 && filter.anyOf.every((tag) => filter.noneOf.includes(tag));
  return anyExcluded ? filter.anyOf : [];
}

const MAX_COMBINATIONS = 4096;

/**
 * Finds parameter combinations whose filter can never match (MU-9). Only parameters used by the
 * scene's rules matter, so an entry with empty `values` means it is always impossible.
 */
export function findContradictions(
  music: SceneMusic,
  parameters: Parameter[],
): { values: ActiveValues; tagIds: Id[] }[] {
  if (music.mode === "none") return [];
  const base = contradictingTags(music.filter);
  if (base.length > 0) return [{ values: {}, tagIds: base }];
  const used = parameters.filter((p) => music.rules.some((rule) => Object.hasOwn(rule.when, p.id)));
  let combinations: ActiveValues[] = [{}];
  for (const parameter of used) {
    combinations = combinations
      .flatMap((c) => parameter.values.map((v) => ({ ...c, [parameter.id]: v.id })))
      .slice(0, MAX_COMBINATIONS);
  }
  return combinations.flatMap((values) => {
    const tagIds = contradictingTags(effectiveFilter(music, values)!);
    return tagIds.length > 0 ? [{ values, tagIds }] : [];
  });
}

export interface ResolvedScene {
  image: { ref: ImageRef; fit: Fit } | null;
  ambience: AmbienceRef | null;
  filter: TagFilter | null;
  imageFadeMs: number;
  audioFadeMs: number;
}

export function resolveScene(
  project: Pick<Project, "parameters" | "settings">,
  scene: Scene,
  active: ActiveValues,
  isUsable: (assetId: Id) => boolean = () => true,
): ResolvedScene {
  const imageVariant = chooseVariant(scene.image.variants, project.parameters, active);
  const ref = [imageVariant?.content, scene.image.default].find((r) => r && isUsable(r.assetId)) ?? null;
  const ambienceVariant = chooseVariant(scene.ambience.variants, project.parameters, active);
  return {
    image: ref && { ref, fit: scene.fit ?? "cover" },
    ambience: ambienceVariant ? ambienceVariant.content : scene.ambience.default,
    filter: effectiveFilter(scene.music, active),
    imageFadeMs: scene.imageFadeMs ?? project.settings.imageFadeMs,
    audioFadeMs: scene.audioFadeMs ?? project.settings.audioFadeMs,
  };
}
