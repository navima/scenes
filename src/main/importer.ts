import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rm, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseFile } from "music-metadata";
import type { ImportedFile, ImportResult } from "../shared/ipc.ts";
import type { Asset } from "../shared/model.ts";
import { UserError } from "./savefile/manifest.ts";
import { SNIFF_BYTES, sniffMedia } from "./savefile/media-types.ts";
import type { ProjectSession } from "./session.ts";

type Kind = Asset["kind"];

const SUPPORTED: Record<Kind, string> = {
  image: "PNG, JPEG, WebP or AVIF",
  audio: "MP3, Ogg Vorbis, Opus, FLAC, WAV, M4A or AAC",
};

export async function importFile(session: ProjectSession, path: string, kind: Kind): Promise<ImportResult> {
  const fileName = basename(path);
  try {
    return { ok: true, file: await copyIn(session, path, fileName, kind) };
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return {
      ok: false,
      fileName,
      error:
        error instanceof UserError ? message : code === "ENOSPC" ? "The disk is full." : `Could not be read (${code ?? message}).`,
    };
  }
}

/** Imports an image that was downscaled in the control window. */
export async function importBytes(
  session: ProjectSession,
  bytes: Uint8Array,
  originalName: string,
): Promise<ImportResult> {
  const temporary = session.temporaryPath();
  try {
    await writeFile(temporary, bytes);
    const result = await importFile(session, temporary, "image");
    if (!result.ok) return { ...result, fileName: originalName };
    result.file.asset.originalName = originalName;
    return { ok: true, file: { ...result.file, baseName: basename(originalName, extname(originalName)) } };
  } finally {
    await rm(temporary, { force: true });
  }
}

async function copyIn(session: ProjectSession, path: string, fileName: string, kind: Kind): Promise<ImportedFile> {
  const format = sniffMedia(await readHead(path));
  if (format?.kind !== kind) {
    throw new UserError(`Not a supported ${kind === "image" ? "image" : "audio file"}. Use ${SUPPORTED[kind]}.`);
  }
  const temporary = session.temporaryPath();
  try {
    const hash = createHash("sha256");
    let byteLength = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        hash.update(chunk);
        byteLength += chunk.length;
        done(null, chunk);
      },
    });
    await pipeline(createReadStream(path, { highWaterMark: 1 << 20 }), hasher, createWriteStream(temporary, { flush: true }));
    const audio = kind === "audio" ? await readAudioInfo(path) : null;
    const asset: Asset = {
      id: hash.digest("hex"),
      kind,
      extension: format.extension,
      byteLength,
      originalName: fileName,
    };
    await session.addMedia(asset, temporary);
    return { asset, baseName: basename(fileName, extname(fileName)), audio };
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readHead(path: string): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readAudioInfo(path: string): Promise<NonNullable<ImportedFile["audio"]>> {
  try {
    const { common, format } = await parseFile(path, { duration: true, skipCovers: true });
    return {
      title: common.title?.trim().slice(0, 1000) || undefined,
      artist: common.artist?.trim().slice(0, 1000) || undefined,
      durationMs: Math.round((format.duration ?? 0) * 1000),
    };
  } catch {
    return { durationMs: 0 };
  }
}
