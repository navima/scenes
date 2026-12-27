import { mediaUrl, thumbUrl, type ImportedFile, type ImportResult } from "../../shared/ipc.ts";
import { newId, type Asset, type Id } from "../../shared/model.ts";
import { addAsset, edit, getProject } from "./state/project.ts";
import { api, ask, toast, useUi } from "./state/ui.ts";

const THUMB_WIDTH = 480;
const MAX_IMAGE_SIDE = 8192;

async function loadImage(assetId: Id): Promise<HTMLImageElement> {
  const image = new Image();
  image.crossOrigin = "anonymous";
  image.src = mediaUrl(assetId);
  await image.decode();
  return image;
}

async function resizeToWebp(image: HTMLImageElement, scale: number, quality: number): Promise<Uint8Array> {
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d")!;
  context.imageSmoothingQuality = "high";
  context.drawImage(image, 0, 0, width, height);
  const blob = await canvas.convertToBlob({ type: "image/webp", quality });
  return new Uint8Array(await blob.arrayBuffer());
}

const thumbnails = new Map<Id, Promise<boolean>>();
let thumbnailQueue: Promise<unknown> = Promise.resolve();

/** Resolves once a thumbnail can be loaded, creating it if needed. False when that is impossible. */
export function ensureThumbnail(assetId: Id): Promise<boolean> {
  let known = thumbnails.get(assetId);
  if (!known) {
    known = fetch(thumbUrl(assetId)).then((response) => {
      if (response.ok) return true;
      // One at a time: decoding many large images at once would exhaust memory.
      const created = thumbnailQueue.then(() => createThumbnail(assetId));
      thumbnailQueue = created;
      return created;
    });
    thumbnails.set(assetId, known);
    void known.then((ok) => ok || thumbnails.delete(assetId));
  }
  return known;
}

export const forgetThumbnails = () => thumbnails.clear();

async function createThumbnail(assetId: Id): Promise<boolean> {
  try {
    const image = await loadImage(assetId);
    await api.saveThumbnail(assetId, await resizeToWebp(image, Math.min(1, THUMB_WIDTH / image.naturalWidth), 0.8));
    return true;
  } catch {
    return false;
  }
}

function reportFailures(results: ImportResult[]): ImportedFile[] {
  const failures = results.flatMap((r) => (r.ok ? [] : [`${r.fileName}: ${r.error}`]));
  if (failures.length === 1) toast(failures[0]!, "error");
  else if (failures.length > 1) {
    void ask({
      title: `${failures.length} files could not be imported`,
      details: failures,
      buttons: [{ id: "ok", label: "OK", kind: "primary" }],
    });
  }
  return results.flatMap((r) => (r.ok ? [r.file] : []));
}

async function importFiles(paths: string[], kind: Asset["kind"]): Promise<ImportedFile[]> {
  if (paths.length === 0) return [];
  useUi.setState({ importing: { done: 0, total: paths.length } });
  const { projectId } = getProject();
  try {
    const files = reportFailures(await api.importFiles(paths, kind));
    // The files belong to the project that was open when the import started.
    return getProject().projectId === projectId ? files : [];
  } finally {
    useUi.setState({ importing: null });
  }
}

export const pickFiles = (kind: Asset["kind"], multiple: boolean) => api.pickFiles(kind, multiple);

/** Paths of files dropped onto the window. */
export const droppedPaths = (event: React.DragEvent) =>
  [...event.dataTransfer.files].map((file) => api.pathForFile(file)).filter(Boolean);

/** Imports one image, checks that it can be shown, and offers to shrink very large ones. */
export async function importImage(path: string): Promise<Asset | null> {
  const [file] = await importFiles([path], "image");
  if (!file) return null;
  let image: HTMLImageElement;
  try {
    image = await loadImage(file.asset.id);
  } catch {
    toast(`${file.asset.originalName}: The image is damaged or not supported.`, "error");
    return null;
  }
  let { asset } = file;
  const longest = Math.max(image.naturalWidth, image.naturalHeight);
  if (longest > MAX_IMAGE_SIDE) {
    const answer = await ask({
      title: "This image is very large",
      message: `${asset.originalName} is ${image.naturalWidth} x ${image.naturalHeight} pixels. Reducing it to ${MAX_IMAGE_SIDE} pixels on its longest side makes transitions smoother and saves space.`,
      buttons: [
        { id: "keep", label: "Keep original" },
        { id: "shrink", label: "Reduce size", kind: "primary" },
      ],
    });
    if (answer === "cancel") return null;
    if (answer === "shrink") {
      const bytes = await resizeToWebp(image, MAX_IMAGE_SIDE / longest, 0.92);
      const [reduced] = reportFailures([await api.importImageBytes(bytes, asset.originalName)]);
      if (!reduced) return null;
      asset = reduced.asset;
    }
  }
  void ensureThumbnail(asset.id);
  return asset;
}

export async function importLoop(path: string): Promise<Asset | null> {
  const [file] = await importFiles([path], "audio");
  return file?.asset ?? null;
}

export async function importTracks(paths: string[]): Promise<Id[]> {
  const files = await importFiles(paths, "audio");
  if (files.length === 0) return [];
  const added = edit((project) => {
    const ids: Id[] = [];
    for (const { asset, baseName, audio } of files) {
      addAsset(project, asset);
      if (project.tracks.some((t) => t.assetId === asset.id)) continue;
      const id = newId();
      ids.push(id);
      project.tracks.push({
        id,
        assetId: asset.id,
        title: audio?.title ?? baseName,
        ...(audio?.artist && { artist: audio.artist }),
        durationMs: audio?.durationMs ?? 0,
        gainDb: 0,
        tagIds: [],
      });
    }
    return ids;
  });
  const skipped = files.length - added.length;
  toast(
    `${added.length} ${added.length === 1 ? "track" : "tracks"} imported.${skipped > 0 ? ` ${skipped} already in the library.` : ""}`,
  );
  return added;
}

export async function importEffects(paths: string[]): Promise<void> {
  const files = await importFiles(paths, "audio");
  if (files.length === 0) return;
  edit((project) => {
    for (const { asset, baseName } of files) {
      addAsset(project, asset);
      project.effects.push({ id: newId(), assetId: asset.id, name: baseName, gainDb: 0 });
    }
  });
}
