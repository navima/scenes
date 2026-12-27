import {
  createScene,
  newId,
  type Conditions,
  type Folder,
  type Id,
  type Project,
  type Scene,
  type TagFilter,
} from "../../../shared/model.ts";

/** Edits below change the project they are given. Run them through `edit` in project.ts. */

const nextOrder = (items: { order: number }[]) => Math.max(-1, ...items.map((i) => i.order)) + 1;

export const byOrder = <T extends { order: number; name: string }>(a: T, b: T) =>
  a.order - b.order || a.name.localeCompare(b.name);

export const scenesIn = (project: Project, folderId: Id | null) =>
  project.scenes.filter((s) => s.folderId === folderId).sort(byOrder);

export const foldersIn = (folders: Folder[], parentId: Id | null) =>
  folders.filter((f) => f.parentId === parentId).sort(byOrder);

export function descendantFolderIds(folders: Folder[], id: Id): Set<Id> {
  const ids = new Set([id]);
  for (let size = 0; size !== ids.size; ) {
    size = ids.size;
    for (const f of folders) if (f.parentId !== null && ids.has(f.parentId)) ids.add(f.id);
  }
  return ids;
}

export function addScene(project: Project, folderId: Id | null, name = "New scene"): Id {
  const scene = createScene(name, folderId, nextOrder(scenesIn(project, folderId)));
  project.scenes.push(scene);
  return scene.id;
}

export function duplicateScene(project: Project, id: Id): Id | null {
  const source = project.scenes.find((s) => s.id === id);
  if (!source) return null;
  // JSON copy: the source may be a draft, which structuredClone cannot handle.
  const copy = JSON.parse(JSON.stringify(source)) as Scene;
  copy.id = newId();
  copy.name = `${source.name} copy`;
  for (const variant of [...copy.image.variants, ...copy.ambience.variants]) variant.id = newId();
  if (copy.music.mode === "filter") for (const rule of copy.music.rules) rule.id = newId();
  project.scenes.push(copy);
  placeScene(project, copy.id, source.folderId, source.id);
  return copy.id;
}

/** Moves a scene into a folder, directly after another scene, or first when `afterId` is null. */
export function placeScene(project: Project, id: Id, folderId: Id | null, afterId: Id | null): void {
  const scene = project.scenes.find((s) => s.id === id);
  if (!scene || id === afterId) return;
  const siblings = scenesIn(project, folderId).filter((s) => s.id !== id);
  siblings.splice(siblings.findIndex((s) => s.id === afterId) + 1, 0, scene);
  scene.folderId = folderId;
  siblings.forEach((s, i) => (s.order = i));
}

export function moveSceneBy(project: Project, id: Id, delta: -1 | 1): void {
  const scene = project.scenes.find((s) => s.id === id);
  if (!scene) return;
  const siblings = scenesIn(project, scene.folderId);
  const from = siblings.indexOf(scene);
  const to = from + delta;
  if (to < 0 || to >= siblings.length) return;
  siblings.splice(to, 0, ...siblings.splice(from, 1));
  siblings.forEach((s, i) => (s.order = i));
}

export function moveSceneToFolder(project: Project, id: Id, folderId: Id | null): void {
  placeScene(project, id, folderId, scenesIn(project, folderId).filter((s) => s.id !== id).at(-1)?.id ?? null);
}

export function deleteScene(project: Project, id: Id): void {
  project.scenes = project.scenes.filter((s) => s.id !== id);
}

export function addFolder(project: Project, parentId: Id | null, name = "New folder"): Id {
  const id = newId();
  project.folders.push({ id, name, parentId, order: nextOrder(foldersIn(project.folders, parentId)) });
  return id;
}

/** Returns false when the move would put a folder inside itself. */
export function moveFolder(project: Project, id: Id, parentId: Id | null): boolean {
  if (parentId !== null && descendantFolderIds(project.folders, id).has(parentId)) return false;
  const folder = project.folders.find((f) => f.id === id);
  if (!folder || folder.parentId === parentId) return false;
  folder.order = nextOrder(foldersIn(project.folders, parentId));
  folder.parentId = parentId;
  return true;
}

/** Deletes a folder. Its contents move up to the parent folder. */
export function deleteFolder(project: Project, id: Id): void {
  const folder = project.folders.find((f) => f.id === id);
  if (!folder) return;
  for (const child of foldersIn(project.folders, id)) moveFolder(project, child.id, folder.parentId);
  for (const scene of scenesIn(project, id)) moveSceneToFolder(project, scene.id, folder.parentId);
  project.folders = project.folders.filter((f) => f.id !== id);
}

export function addParameter(project: Project, name: string, valueNames: string[]): Id {
  const values = valueNames.map((value) => ({ id: newId(), name: value }));
  const id = newId();
  project.parameters.push({ id, name, values, defaultValueId: values[0]!.id });
  return id;
}

/** Every condition in the project, with a description of where it is. */
function* allConditions(project: Project): Generator<{ when: Conditions; where: string }> {
  for (const scene of project.scenes) {
    for (const [i, v] of scene.image.variants.entries()) {
      yield { when: v.when, where: `${scene.name}: image variant ${i + 1}` };
    }
    for (const [i, v] of scene.ambience.variants.entries()) {
      yield { when: v.when, where: `${scene.name}: ambience variant ${i + 1}` };
    }
    if (scene.music.mode === "filter") {
      for (const [i, r] of scene.music.rules.entries()) yield { when: r.when, where: `${scene.name}: music rule ${i + 1}` };
    }
  }
}

export function parameterUsage(project: Project, parameterId: Id, valueId?: Id): string[] {
  return [...allConditions(project)]
    .filter(({ when }) => {
      const accepted = when[parameterId];
      return accepted !== undefined && (valueId === undefined || accepted.includes(valueId));
    })
    .map(({ where }) => where);
}

/** Conditions left without values stay in place as empty lists, which never match (PA-6). */
export function deleteParameterValue(project: Project, parameterId: Id, valueId: Id): void {
  const parameter = project.parameters.find((p) => p.id === parameterId);
  if (!parameter || parameter.values.length < 2) return;
  parameter.values = parameter.values.filter((v) => v.id !== valueId);
  if (parameter.defaultValueId === valueId) parameter.defaultValueId = parameter.values[0]!.id;
  for (const { when } of allConditions(project)) {
    const accepted = when[parameterId];
    if (accepted) when[parameterId] = accepted.filter((id) => id !== valueId);
  }
}

export function deleteParameter(project: Project, parameterId: Id): void {
  project.parameters = project.parameters.filter((p) => p.id !== parameterId);
  for (const { when } of allConditions(project)) if (when[parameterId]) when[parameterId] = [];
}

export function moveItem<T>(items: T[], from: number, delta: -1 | 1): void {
  const to = from + delta;
  if (from < 0 || to < 0 || to >= items.length) return;
  items.splice(to, 0, ...items.splice(from, 1));
}

export const normaliseTag = (name: string) => name.trim().replace(/\s+/g, " ");

export const findTag = (project: Project, name: string) => {
  const wanted = normaliseTag(name).toLowerCase();
  return project.tags.find((t) => t.name.toLowerCase() === wanted);
};

/** Returns the tag with this name, creating it if needed. Null for an empty name. */
export function ensureTag(project: Project, name: string): Id | null {
  const clean = normaliseTag(name);
  if (!clean) return null;
  const existing = findTag(project, clean);
  if (existing) return existing.id;
  const id = newId();
  project.tags.push({ id, name: clean });
  return id;
}

function* allFilters(project: Project): Generator<{ filter: TagFilter; where: string }> {
  for (const scene of project.scenes) {
    if (scene.music.mode !== "filter") continue;
    yield { filter: scene.music.filter, where: `${scene.name}: music filter` };
    for (const [i, r] of scene.music.rules.entries()) yield { filter: r.add, where: `${scene.name}: music rule ${i + 1}` };
  }
}

const LISTS = ["allOf", "anyOf", "noneOf"] as const;

export function tagUsage(project: Project, tagId: Id): { tracks: number; filters: string[] } {
  return {
    tracks: project.tracks.filter((t) => t.tagIds.includes(tagId)).length,
    filters: [...allFilters(project)]
      .filter(({ filter }) => LISTS.some((list) => filter[list].includes(tagId)))
      .map(({ where }) => where),
  };
}

/** Merges a tag into another, or deletes it when `into` is null. */
export function replaceTag(project: Project, tagId: Id, into: Id | null): void {
  if (tagId === into) return;
  const swap = (ids: Id[]) => [...new Set(ids.flatMap((id) => (id !== tagId ? [id] : into ? [into] : [])))];
  for (const track of project.tracks) if (track.tagIds.includes(tagId)) track.tagIds = swap(track.tagIds);
  for (const { filter } of allFilters(project)) for (const list of LISTS) filter[list] = swap(filter[list]);
  project.tags = project.tags.filter((t) => t.id !== tagId);
}

export function setTrackTag(project: Project, trackIds: Set<Id>, tagId: Id, on: boolean): void {
  for (const track of project.tracks) {
    if (!trackIds.has(track.id) || track.tagIds.includes(tagId) === on) continue;
    track.tagIds = on ? [...track.tagIds, tagId] : track.tagIds.filter((id) => id !== tagId);
  }
}

export function deleteEffect(project: Project, id: Id): void {
  project.effects = project.effects.filter((e) => e.id !== id);
  for (const scene of project.scenes) {
    if (scene.pinnedEffectIds.includes(id)) scene.pinnedEffectIds = scene.pinnedEffectIds.filter((e) => e !== id);
  }
}
