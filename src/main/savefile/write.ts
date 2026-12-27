import { createWriteStream } from "node:fs";
import { open, readdir, rename, rm, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Transform, type Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import yazl from "yazl";
import type { Project } from "../../shared/model.ts";
import { Archive } from "./archive.ts";
import { parseManifest, UserError } from "./manifest.ts";

export interface ArchiveSource {
  name: string;
  size: number;
  label: string;
  open: () => Promise<Readable>;
}

export type SaveStep = "started" | "written" | "flushed" | "verified" | "closed" | "replaced" | "reopened";

/** Seams for tests: crashes at each step, full disks and failing writes. */
export interface SaveHooks {
  onStep?: (step: SaveStep) => void | Promise<void>;
  freeBytes?: (folder: string) => Promise<number>;
  createOutput?: (path: string) => Writable;
}

const defaultFreeBytes = async (folder: string) => {
  const stats = await statfs(folder);
  return stats.bavail * stats.bsize;
};

const temporaryPattern = (target: string) => ({ prefix: `.${basename(target)}.`, suffix: ".tmp" });

/** Removes temporary files left behind by a save that was interrupted. */
export async function removeStaleTemporaries(target: string): Promise<void> {
  const { prefix, suffix } = temporaryPattern(target);
  const names = await readdir(dirname(target)).catch(() => []);
  for (const name of names) {
    if (name.startsWith(prefix) && name.endsWith(suffix)) {
      await rm(join(dirname(target), name), { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Writes a complete archive next to `target`, flushes it and verifies it.
 * Returns the temporary path. Nothing is left behind on failure.
 */
export async function writeTemporaryArchive(
  target: string,
  project: Project,
  sources: ArchiveSource[],
  onProgress: (fraction: number) => void,
  hooks: SaveHooks,
): Promise<string> {
  const manifest = Buffer.from(JSON.stringify(project), "utf8");
  const total = sources.reduce((sum, s) => sum + s.size + 300, manifest.length + 1024);
  const free = await (hooks.freeBytes ?? defaultFreeBytes)(dirname(target));
  if (free < total) {
    const megabytes = (n: number) => `${Math.ceil(n / 1024 / 1024).toLocaleString("en")} MB`;
    throw new UserError(
      `There is not enough free space to save. ${megabytes(total)} is needed and ${megabytes(free)} is available. Your existing file has not been changed.`,
    );
  }
  await removeStaleTemporaries(target);
  const { prefix, suffix } = temporaryPattern(target);
  const temporary = join(dirname(target), `${prefix}${project.saveId}${suffix}`);
  try {
    await hooks.onStep?.("started");
    await writeZip(temporary, manifest, sources, total, onProgress, hooks);
    await hooks.onStep?.("written");
    const handle = await open(temporary, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await hooks.onStep?.("flushed");
    await verify(temporary, project, sources);
    await hooks.onStep?.("verified");
    return temporary;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw describeWriteError(error);
  }
}

async function writeZip(
  path: string,
  manifest: Buffer,
  sources: ArchiveSource[],
  total: number,
  onProgress: (fraction: number) => void,
  hooks: SaveHooks,
): Promise<void> {
  const zip = new yazl.ZipFile();
  zip.addBuffer(manifest, "project.json", { compress: true });
  for (const source of sources) {
    zip.addReadStreamLazy(source.name, { compress: false, size: source.size }, (callback) => {
      source.open().then(
        (stream) => {
          stream.once("error", (error) => zip.emit("error", unreadable(source, error)));
          callback(null, stream);
        },
        (error) => callback(unreadable(source, error), null as never),
      );
    });
  }
  let written = 0;
  let reported = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      written += chunk.length;
      if (written - reported > total / 200) {
        reported = written;
        onProgress(Math.min(1, written / total));
      }
      done(null, chunk);
    },
  });
  zip.on("error", (error: Error) => counter.destroy(error));
  zip.end();
  const output = hooks.createOutput?.(path) ?? createWriteStream(path, { flags: "wx", highWaterMark: 1 << 20 });
  await pipeline(zip.outputStream, counter, output);
}

const unreadable = (source: ArchiveSource, error: unknown) =>
  error instanceof UserError
    ? error
    : new UserError(
        `"${source.label}" could not be read, so the project was not saved (${error instanceof Error ? error.message : error}). Your existing file has not been changed.`,
      );

async function verify(path: string, project: Project, sources: ArchiveSource[]): Promise<void> {
  const archive = await Archive.open(path);
  try {
    const written = parseManifest(await archive.readManifest()).project;
    const intact =
      written.saveId === project.saveId && sources.every((s) => archive.check(s.name, s.size) === "ok");
    if (!intact) throw new UserError("The new file could not be verified. Your existing file has not been changed.");
  } finally {
    await archive.close();
  }
}

/** Replaces `target` in one step. Antivirus and indexers can hold files briefly, so it retries. */
export async function replaceFile(temporary: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(code)) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw describeWriteError(error);
      }
      await sleep(100);
    }
  }
}

function describeWriteError(error: unknown): Error {
  if (error instanceof UserError) return error;
  const { code, message } = error as NodeJS.ErrnoException;
  const reason =
    code === "ENOSPC"
      ? "The disk is full."
      : code === "EPERM" || code === "EACCES" || code === "EBUSY"
        ? "The file is in use by another program, or you do not have permission to change it."
        : message;
  return new UserError(`The project was not saved. ${reason} Your existing file has not been changed.`);
}
