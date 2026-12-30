import { createWriteStream } from "node:fs";
import { copyFile, link, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { z } from "zod";
import type { MediaIssue, RecoveryInfo } from "../shared/ipc.ts";
import {
  liveStateSchema,
  newId,
  referencedAssetIds,
  type Asset,
  type Id,
  type LiveState,
  type Project,
} from "../shared/model.ts";
import { appendToArchive, isWorthAppending, openForAppend } from "./savefile/append.ts";
import { Archive, mediaEntryName, thumbEntryName } from "./savefile/archive.ts";
import { Gate, Queue } from "./savefile/gate.ts";
import { parseManifest, UserError } from "./savefile/manifest.ts";
import {
  removeStaleTemporaries,
  replaceFile,
  writeTemporaryArchive,
  type ArchiveSource,
  type SaveHooks,
} from "./savefile/write.ts";

const STATE_FILE = "state.json";

const stateSchema = z.object({
  filePath: z.string().nullable(),
  /** More than one while a save is replacing the file, because either may be on disk after a crash. */
  saveIds: z.array(z.string()),
  unsaved: z.boolean(),
  modifiedAt: z.number(),
  live: liveStateSchema.nullable(),
  project: z.unknown(),
});
type State = Omit<z.infer<typeof stateSchema>, "project"> & { project: Project };

const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** The open project's files: its savefile, its working folder, and the media in both. */
export class ProjectSession {
  readonly workFolder: string;
  filePath: string | null = null;
  private archive: Archive | null = null;
  private saveIds: Id[] = [];
  private upgraded = false;
  private savefileChanged = false;
  private closed = false;
  private state: State | null = null;
  private autosaves = 0;
  private readonly assets = new Map<Id, Asset>();
  private readonly workMedia = new Map<Id, string>();
  private readonly workThumbs = new Set<Id>();
  private readonly extracting = new Map<Id, Promise<void>>();
  private readonly gate = new Gate();
  private readonly saves = new Queue();
  private readonly stateWrites = new Queue();

  private constructor(workFolder: string) {
    this.workFolder = workFolder;
  }

  private static async create(workRoot: string, id: string = newId()): Promise<ProjectSession> {
    const session = new ProjectSession(join(workRoot, id));
    await mkdir(session.mediaFolder, { recursive: true });
    await mkdir(session.thumbFolder, { recursive: true });
    return session;
  }

  static createEmpty(workRoot: string): Promise<ProjectSession> {
    return ProjectSession.create(workRoot);
  }

  static async open(
    workRoot: string,
    filePath: string,
  ): Promise<{ session: ProjectSession; project: Project; issues: MediaIssue[] }> {
    const archive = await openArchive(filePath);
    try {
      const { project, upgraded } = parseManifest(await archive.readManifest());
      const session = await ProjectSession.create(workRoot);
      session.archive = archive;
      session.filePath = filePath;
      session.saveIds = [project.saveId];
      session.upgraded = upgraded;
      await removeStaleTemporaries(filePath);
      return { session, project, issues: session.registerAssets(project) };
    } catch (error) {
      await archive.close();
      throw error;
    }
  }

  /** Lists projects left behind by a crash and removes folders with nothing to recover. */
  static async listRecoveries(workRoot: string): Promise<RecoveryInfo[]> {
    const recoveries: RecoveryInfo[] = [];
    for (const id of await readdir(workRoot).catch(() => [])) {
      const folder = join(workRoot, id);
      try {
        const state = await readState(folder);
        if (!state.unsaved && !state.live?.sceneId) throw new Error("Nothing to recover");
        recoveries.push({
          id,
          projectName: state.project.name,
          filePath: state.filePath,
          modifiedAt: state.modifiedAt,
          unsaved: state.unsaved,
        });
      } catch (error) {
        // A folder holding unreadable state may still contain imported media, so it is kept.
        if (error instanceof UserError) continue;
        await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return recoveries.sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  static async discardRecovery(workRoot: string, id: string): Promise<void> {
    await rm(join(workRoot, basename(id)), { recursive: true, force: true });
  }

  static async recover(workRoot: string, id: string) {
    const folderName = basename(id);
    const state = await readState(join(workRoot, folderName));
    const session = await ProjectSession.create(workRoot, folderName);
    for (const file of await readdir(session.mediaFolder)) {
      const match = /^([0-9a-f]{64})\.[a-z0-9]{1,5}$/.exec(file);
      if (match) session.workMedia.set(match[1]!, join(session.mediaFolder, file));
    }
    for (const file of await readdir(session.thumbFolder)) {
      const match = /^([0-9a-f]{64})\.webp$/.exec(file);
      if (match) session.workThumbs.add(match[1]!);
    }
    if (state.filePath) {
      try {
        const archive = await Archive.open(state.filePath);
        session.archive = archive;
        session.filePath = state.filePath;
        const { project, upgraded } = parseManifest(await archive.readManifest());
        session.savefileChanged = !state.saveIds.includes(project.saveId);
        session.upgraded = upgraded;
        session.saveIds = [project.saveId];
      } catch {
        // Missing or unreadable savefile: keep what the working folder has.
        await session.archive?.close();
        session.archive = null;
        session.savefileChanged = await exists(state.filePath);
        session.filePath = session.savefileChanged ? state.filePath : null;
      }
    }
    const issues = session.registerAssets(state.project);
    return {
      session,
      project: state.project,
      issues,
      live: state.live,
      unsaved: state.unsaved,
      savefileChanged: session.savefileChanged,
    };
  }

  private get mediaFolder() {
    return join(this.workFolder, "media");
  }

  private get thumbFolder() {
    return join(this.workFolder, "thumbs");
  }

  /** Whether the savefile ended in an interrupted save, so the one before it was opened. */
  get openedEarlierSave(): boolean {
    return this.archive?.isEarlierSave ?? false;
  }

  /** Whether "Save" can write to the current path, or a new name is needed. */
  get canSaveInPlace(): boolean {
    return this.filePath !== null && !this.savefileChanged;
  }

  asset(id: Id): Asset | undefined {
    return this.assets.get(id);
  }

  /** Waits out a save that is replacing the archive, so media never looks missing meanwhile. */
  hasMedia(id: Id): Promise<boolean> {
    return this.gate.shared(async () => {
      const asset = this.assets.get(id);
      return !!asset && this.mediaStatus(asset) === "ok";
    });
  }

  private mediaStatus(asset: Asset): "ok" | "missing" | "damaged" {
    if (this.workMedia.has(asset.id)) return "ok";
    return this.archive?.check(mediaEntryName(asset.id, asset.extension), asset.byteLength) ?? "missing";
  }

  private registerAssets(project: Project): MediaIssue[] {
    for (const asset of project.assets) this.assets.set(asset.id, asset);
    return project.assets.flatMap((asset) => {
      const problem = this.mediaStatus(asset);
      return problem === "ok" ? [] : [{ assetId: asset.id, originalName: asset.originalName, problem }];
    });
  }

  /** Takes ownership of a file already written inside the working folder. */
  async addMedia(asset: Asset, temporary: string): Promise<void> {
    if (await this.hasMedia(asset.id)) {
      await rm(temporary, { force: true });
      return;
    }
    const path = join(this.mediaFolder, `${asset.id}.${asset.extension}`);
    await rename(temporary, path);
    this.workMedia.set(asset.id, path);
    this.assets.set(asset.id, asset);
  }

  temporaryPath(): string {
    return join(this.workFolder, `import-${newId()}.tmp`);
  }

  async readMedia(id: Id, position: number, length: number): Promise<Buffer> {
    const asset = this.assets.get(id);
    if (!asset) throw new Error("Unknown asset");
    const name = mediaEntryName(id, asset.extension);
    if (!this.workMedia.has(id) && this.archive?.has(name) && !this.archive.isStored(name)) {
      await this.extract(asset);
    }
    return this.gate.shared(async () => {
      const path = this.workMedia.get(id);
      if (!path) {
        if (!this.archive) throw new Error("Media is missing");
        return this.archive.read(name, position, length);
      }
      const handle = await open(path, "r");
      try {
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        if (bytesRead < length) throw new Error("Unexpected end of file");
        return buffer;
      } finally {
        await handle.close();
      }
    });
  }

  /** Copies an asset out of the savefile, for repacked archives and to keep undo working after a save. */
  private extract(asset: Asset): Promise<void> {
    let running = this.extracting.get(asset.id);
    if (!running) {
      running = this.gate.shared(async () => {
        if (this.workMedia.has(asset.id)) return;
        const name = mediaEntryName(asset.id, asset.extension);
        if (this.archive?.check(name, asset.byteLength) !== "ok") return;
        const temporary = this.temporaryPath();
        try {
          await pipeline(await this.archive.stream(name), createWriteStream(temporary));
          const path = join(this.mediaFolder, `${asset.id}.${asset.extension}`);
          await rename(temporary, path);
          this.workMedia.set(asset.id, path);
        } catch (error) {
          await rm(temporary, { force: true });
          throw error;
        }
      });
      this.extracting.set(asset.id, running);
      void running.catch(() => undefined).then(() => this.extracting.delete(asset.id));
    }
    return running;
  }

  async saveThumbnail(id: Id, bytes: Uint8Array): Promise<void> {
    if (!this.assets.has(id) || this.closed) return;
    await writeFile(join(this.thumbFolder, `${id}.webp`), bytes);
    this.workThumbs.add(id);
  }

  async readThumbnail(id: Id): Promise<Buffer | null> {
    if (!this.assets.has(id)) return null;
    return this.gate.shared(async () => {
      if (this.workThumbs.has(id)) return readFile(join(this.thumbFolder, `${id}.webp`));
      const name = thumbEntryName(id);
      if (!this.archive || this.archive.check(name) !== "ok" || this.archive.sizeOf(name) > 4 * 1024 * 1024) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of await this.archive.stream(name)) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    });
  }

  autosave(project: Project, live: LiveState, unsaved: boolean): Promise<void> {
    this.autosaves++;
    return this.stateWrites.run(async () => {
      await this.writeState({
        filePath: this.filePath,
        saveIds: this.saveIds,
        unsaved,
        modifiedAt: Date.now(),
        live,
        project,
      });
    });
  }

  private async writeState(state: State): Promise<void> {
    if (this.closed) return;
    this.state = state;
    const temporary = join(this.workFolder, `${STATE_FILE}.tmp`);
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(JSON.stringify(state));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, join(this.workFolder, STATE_FILE));
  }

  /** Saves a snapshot following section 6.2. The session continues with `target` afterwards. */
  save(
    project: Project,
    target: string,
    onProgress: (fraction: number) => void = () => {},
    hooks: SaveHooks = {},
  ): Promise<{ saveId: Id; damaged: MediaIssue[] }> {
    return this.saves.run(async () => {
      if (this.savefileChanged && this.filePath && samePath(target, this.filePath)) {
        throw new UserError(
          "The savefile was changed since this work was recovered. Save under a different name so nothing is overwritten.",
        );
      }
      const autosavesBefore = this.autosaves;
      const referenced = referencedAssetIds(project);
      const snapshot: Project = {
        ...project,
        saveId: newId(),
        assets: project.assets.filter((a) => referenced.has(a.id)),
      };
      const damaged: MediaIssue[] = [];
      if (!(await this.saveByAppending(snapshot, target, onProgress, hooks))) {
        await this.saveByRewriting(snapshot, target, damaged, onProgress, hooks);
      }
      await this.stateWrites
        .run(() => {
          const editedSince = this.autosaves !== autosavesBefore;
          return this.writeState({
            ...this.state!,
            ...(!editedSince && { project: snapshot, unsaved: false }),
            filePath: target,
            saveIds: this.saveIds,
          });
        })
        .catch(() => undefined);
      return { saveId: snapshot.saveId, damaged };
    });
  }

  /** Either ID may be on disk if the app dies while the new save takes effect. */
  private recordSaveIds(snapshot: Project): Promise<void> {
    return this.stateWrites.run(async () => {
      const state = this.state ?? {
        filePath: this.filePath,
        saveIds: [],
        unsaved: true,
        modifiedAt: Date.now(),
        live: null,
        project: snapshot,
      };
      await this.writeState({ ...state, saveIds: [...this.saveIds, snapshot.saveId] });
    });
  }

  /** Adds only what changed to the current savefile. Returns false if it must be rewritten instead. */
  private async saveByAppending(
    snapshot: Project,
    target: string,
    onProgress: (fraction: number) => void,
    hooks: SaveHooks,
  ): Promise<boolean> {
    const previous = this.archive;
    if (!previous || !this.filePath || !samePath(target, this.filePath) || this.upgraded || hooks.rewrite) return false;
    const kept: string[] = [];
    const sources = await this.collectSources(snapshot, [], kept);
    if (!isWorthAppending(previous, kept, sources)) return false;
    const output = await openForAppend(previous, target);
    if (!output) return false;
    try {
      const saved = new Set([...kept, ...sources.map((s) => s.name)]);
      await this.keepForUndo(saved);
      const beforeCommit = () => this.recordSaveIds(snapshot);
      const next = await appendToArchive(output, target, previous, snapshot, kept, sources, beforeCommit, onProgress, hooks);
      await this.gate.exclusive(async () => {
        this.archive = next;
        this.saveIds = [snapshot.saveId];
        await previous.close().catch(() => undefined);
        await hooks.onStep?.("reopened");
        await this.removeSavedWork(snapshot, saved);
      });
      return true;
    } finally {
      await output.close();
    }
  }

  /** Writes a complete new archive and replaces the savefile with it. */
  private async saveByRewriting(
    snapshot: Project,
    target: string,
    damaged: MediaIssue[],
    onProgress: (fraction: number) => void,
    hooks: SaveHooks,
  ): Promise<void> {
    const sources = await this.collectSources(snapshot, damaged);
    const saved = new Set(sources.map((s) => s.name));
    await this.keepForUndo(saved);

    const temporary = await writeTemporaryArchive(target, snapshot, sources, onProgress, hooks);
    const inPlace = this.filePath !== null && samePath(target, this.filePath);
    try {
      if (this.upgraded && inPlace) await keepBackup(target);
      await this.recordSaveIds(snapshot);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }

    await this.gate.exclusive(async () => {
      const previous = this.archive;
      const previousPath = this.filePath;
      this.archive = null;
      await previous?.close();
      await hooks.onStep?.("closed");
      try {
        await replaceFile(temporary, target);
      } catch (error) {
        if (previous && previousPath) this.archive = await Archive.open(previousPath);
        throw error;
      }
      await hooks.onStep?.("replaced");
      this.archive = await reopen(target);
      this.filePath = target;
      this.saveIds = [snapshot.saveId];
      this.upgraded = false;
      this.savefileChanged = false;
      await hooks.onStep?.("reopened");
      await this.removeSavedWork(snapshot, saved);
    });
  }

  private async removeSavedWork(snapshot: Project, saved: Set<string>): Promise<void> {
    for (const asset of snapshot.assets) {
      const path = this.workMedia.get(asset.id);
      if (path && saved.has(mediaEntryName(asset.id, asset.extension))) {
        this.workMedia.delete(asset.id);
        await rm(path, { force: true }).catch(() => undefined);
      }
    }
  }

  /** With `kept`, entries the archive can go on using are listed there instead of among the sources. */
  private async collectSources(project: Project, damaged: MediaIssue[], kept?: string[]): Promise<ArchiveSource[]> {
    const archive = this.archive;
    const sources: ArchiveSource[] = [];
    for (const asset of project.assets) {
      // Missing or damaged media stays flagged in the manifest, but must not block saving.
      if (this.mediaStatus(asset) !== "ok") continue;
      const name = mediaEntryName(asset.id, asset.extension);
      const path = this.workMedia.get(asset.id);
      // A copy extracted from a repacked archive replaces the compressed entry.
      const canKeep = archive?.check(name, asset.byteLength) === "ok" && (!path || archive.isStored(name));
      if (kept && canKeep) {
        kept.push(name);
      } else {
        sources.push({
          name,
          size: asset.byteLength,
          label: asset.originalName,
          open: async () => {
            if (path) return (await open(path, "r")).createReadStream();
            const checked = checkCrc(archive!.crc32(name), () =>
              damaged.push({ assetId: asset.id, originalName: asset.originalName, problem: "damaged" }),
            );
            const stream = await archive!.stream(name);
            stream.once("error", (error) => checked.destroy(error));
            return stream.pipe(checked);
          },
        });
      }
      if (asset.kind !== "image") continue;
      const thumbName = thumbEntryName(asset.id);
      if (kept && archive?.check(thumbName) === "ok") {
        kept.push(thumbName);
        continue;
      }
      const thumbnail = await this.readThumbnail(asset.id).catch(() => null);
      if (thumbnail) {
        sources.push({
          name: thumbName,
          size: thumbnail.length,
          label: `Thumbnail of ${asset.originalName}`,
          open: async () => Readable.from([thumbnail]),
        });
      }
    }
    return sources;
  }

  /** Media the new file leaves out must stay available until the project closes, so undo works. */
  private async keepForUndo(saved: Set<string>): Promise<void> {
    for (const asset of this.assets.values()) {
      if (!saved.has(mediaEntryName(asset.id, asset.extension))) await this.extract(asset);
    }
  }

  /** Ends the session and deletes the working folder. */
  async close(): Promise<void> {
    await this.saves.run(async () => {});
    await this.stateWrites.run(async () => {
      this.closed = true;
    });
    await this.gate.exclusive(async () => {
      await this.archive?.close();
      this.archive = null;
      this.assets.clear();
    });
    await rm(this.workFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

async function openArchive(path: string): Promise<Archive> {
  try {
    return await Archive.open(path);
  } catch (error) {
    if (error instanceof UserError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new UserError(code === "ENOENT" ? "The file no longer exists." : `The file could not be opened (${code}).`);
  }
}

/** A virus scanner may briefly lock a file that was just replaced. */
async function reopen(path: string): Promise<Archive> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await Archive.open(path);
    } catch (error) {
      if (attempt >= 20 || error instanceof UserError) throw error;
      await sleep(100);
    }
  }
}

async function readState(folder: string): Promise<State> {
  const json = await readFile(join(folder, STATE_FILE), "utf8");
  try {
    const state = stateSchema.parse(JSON.parse(json));
    return { ...state, project: parseManifest(JSON.stringify(state.project)).project };
  } catch {
    throw new UserError("The recovery data is damaged and cannot be read.");
  }
}

/** Keeps the original of an upgraded project without ever leaving `target` missing. */
async function keepBackup(target: string): Promise<void> {
  let backup = `${target}.bak`;
  for (let i = 2; await exists(backup); i++) backup = `${target}.${i}.bak`;
  try {
    await link(target, backup);
  } catch {
    await copyFile(target, backup);
  }
}

function checkCrc(expected: number, onMismatch: () => void): Transform {
  let value = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      value = crc32(chunk, value);
      done(null, chunk);
    },
    flush(done) {
      if (value !== expected) onMismatch();
      done();
    },
  });
}
