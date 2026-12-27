import { z } from "zod";

export const FORMAT_VERSION = 1;
export const SAVEFILE_EXTENSION = "scenes";

const id = z.string().min(1).max(100);
const name = z.string().max(1000);
const assetId = z.string().regex(/^[0-9a-f]{64}$/);
const gainDb = z.number().min(-60).max(24);
const fadeMs = z.number().min(0).max(60_000);
const unit = z.number().min(0).max(1);

const conditions = z.record(id, z.array(id));
const tagFilter = z.object({ allOf: z.array(id), anyOf: z.array(id), noneOf: z.array(id) });
const imageRef = z.object({ assetId, focal: z.object({ x: unit, y: unit }) });
const ambienceRef = z.object({ assetId, gainDb });
const variant = <T extends z.ZodType>(content: T) => z.object({ id, when: conditions, content });

const parameterSchema = z.object({
  id,
  name,
  values: z.array(z.object({ id, name })).min(1),
  defaultValueId: id,
});

const assetSchema = z.object({
  id: assetId,
  kind: z.enum(["image", "audio"]),
  extension: z.string().regex(/^[a-z0-9]{1,5}$/),
  byteLength: z.number().int().nonnegative(),
  originalName: name,
});

const trackSchema = z.object({
  id,
  assetId,
  title: name,
  artist: name.optional(),
  durationMs: z.number().nonnegative(),
  gainDb,
  tagIds: z.array(id),
});

const effectSchema = z.object({ id, assetId, name, gainDb });

const fitSchema = z.enum(["cover", "contain-blur", "contain-black"]);

const sceneSchema = z.object({
  id,
  name,
  folderId: id.nullable(),
  order: z.number(),
  image: z.object({ default: imageRef.nullable(), variants: z.array(variant(imageRef)) }),
  ambience: z.object({
    default: ambienceRef.nullable(),
    variants: z.array(variant(ambienceRef.nullable())),
  }),
  music: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("none") }),
    z.object({
      mode: z.literal("filter"),
      filter: tagFilter,
      rules: z.array(z.object({ id, when: conditions, add: tagFilter })),
    }),
  ]),
  pinnedEffectIds: z.array(id),
  fit: fitSchema.optional(),
  imageFadeMs: fadeMs.optional(),
  audioFadeMs: fadeMs.optional(),
});

export const projectSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  projectId: id,
  saveId: id,
  name,
  parameters: z.array(parameterSchema),
  tags: z.array(z.object({ id, name })),
  assets: z.array(assetSchema),
  tracks: z.array(trackSchema),
  effects: z.array(effectSchema),
  folders: z.array(z.object({ id, name, parentId: id.nullable(), order: z.number() })),
  scenes: z.array(sceneSchema),
  settings: z.object({ imageFadeMs: fadeMs, audioFadeMs: fadeMs }),
});

export const liveStateSchema = z.object({
  sceneId: id.nullable(),
  activeValues: z.record(id, id),
  blackout: z.boolean(),
});

export type Id = string;
export type Project = z.infer<typeof projectSchema>;
export type Parameter = Project["parameters"][number];
export type Tag = Project["tags"][number];
export type Asset = Project["assets"][number];
export type Track = Project["tracks"][number];
export type Effect = Project["effects"][number];
export type Folder = Project["folders"][number];
export type Scene = Project["scenes"][number];
export type SceneMusic = Scene["music"];
/** Parameter ID to accepted value IDs. An empty list is a broken condition and never matches. */
export type Conditions = Record<Id, Id[]>;
export type ImageRef = z.infer<typeof imageRef>;
export type AmbienceRef = z.infer<typeof ambienceRef>;
export type TagFilter = z.infer<typeof tagFilter>;
export type MusicRule = Extract<SceneMusic, { mode: "filter" }>["rules"][number];
export type Fit = z.infer<typeof fitSchema>;
export interface Variant<T> {
  id: Id;
  when: Conditions;
  content: T;
}
/** Parameter ID to its active value ID. */
export type ActiveValues = Record<Id, Id>;
export type LiveState = z.infer<typeof liveStateSchema>;

export const newId = (): Id => crypto.randomUUID();

export const emptyFilter = (): TagFilter => ({ allOf: [], anyOf: [], noneOf: [] });

export function createProject(projectName = "Untitled"): Project {
  return {
    formatVersion: FORMAT_VERSION,
    projectId: newId(),
    saveId: newId(),
    name: projectName,
    parameters: [],
    tags: [],
    assets: [],
    tracks: [],
    effects: [],
    folders: [],
    scenes: [],
    settings: { imageFadeMs: 2000, audioFadeMs: 3000 },
  };
}

export function createScene(sceneName: string, folderId: Id | null, order: number): Scene {
  return {
    id: newId(),
    name: sceneName,
    folderId,
    order,
    image: { default: null, variants: [] },
    ambience: { default: null, variants: [] },
    music: { mode: "none" },
    pinnedEffectIds: [],
  };
}

export function referencedAssetIds(project: Project): Set<Id> {
  const ids = new Set<Id>();
  for (const scene of project.scenes) {
    if (scene.image.default) ids.add(scene.image.default.assetId);
    for (const v of scene.image.variants) ids.add(v.content.assetId);
    if (scene.ambience.default) ids.add(scene.ambience.default.assetId);
    for (const v of scene.ambience.variants) if (v.content) ids.add(v.content.assetId);
  }
  for (const track of project.tracks) ids.add(track.assetId);
  for (const effect of project.effects) ids.add(effect.assetId);
  return ids;
}

/**
 * Makes a schema-valid project from an untrusted file internally consistent.
 * Unknown IDs in conditions and filters are kept: dropping them could widen what matches.
 */
export function repairProject(project: Project): Project {
  const unique = <T extends { id: Id }>(items: T[]): T[] => {
    const seen = new Set<Id>();
    return items.filter((item) => !seen.has(item.id) && seen.add(item.id));
  };
  const parameters = unique(project.parameters).map((p) => {
    const values = unique(p.values);
    const valid = values.some((v) => v.id === p.defaultValueId);
    return { ...p, values, defaultValueId: valid ? p.defaultValueId : values[0]!.id };
  });
  const tags = unique(project.tags);
  const tagIds = new Set(tags.map((t) => t.id));
  const folders = unique(project.folders);
  const parents = new Map(folders.map((f) => [f.id, f.parentId]));
  for (const folder of folders) {
    const visited = new Set<Id>([folder.id]);
    let parent = parents.get(folder.id) ?? null;
    while (parent !== null) {
      if (visited.has(parent) || !parents.has(parent)) {
        parents.set(folder.id, null);
        break;
      }
      visited.add(parent);
      parent = parents.get(parent) ?? null;
    }
  }
  return {
    ...project,
    parameters,
    tags,
    assets: unique(project.assets),
    tracks: unique(project.tracks).map((t) => ({
      ...t,
      tagIds: [...new Set(t.tagIds)].filter((tag) => tagIds.has(tag)),
    })),
    effects: unique(project.effects),
    folders: folders.map((f) => ({ ...f, parentId: parents.get(f.id) ?? null })),
    scenes: unique(project.scenes).map((s) => ({
      ...s,
      folderId: s.folderId !== null && parents.has(s.folderId) ? s.folderId : null,
    })),
  };
}
