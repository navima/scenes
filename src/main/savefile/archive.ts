import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import type { DirectoryRecord } from "./append.ts";
import { MAX_MANIFEST_BYTES, UserError } from "./manifest.ts";

const CHUNK = 256 * 1024;
export const MANIFEST_NAME = "project.json";
// Only these names are ever looked at, and none of them is used as a path.
const KNOWN_NAME = /^(project\.json|media\/[0-9a-f]{64}\.[a-z0-9]{1,5}|thumbs\/[0-9a-f]{64}\.webp)$/;

export const mediaEntryName = (id: string, extension: string) => `media/${id}.${extension}`;
export const thumbEntryName = (id: string) => `thumbs/${id}.webp`;

async function readFully(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new Error("Unexpected end of file");
    done += bytesRead;
  }
  return buffer;
}

/** Reads through a handle we own, so closing it reliably releases the file before a replace. */
class HandleReader extends yauzl.RandomAccessReader {
  private readonly handle: FileHandle;

  constructor(handle: FileHandle) {
    super();
    this.handle = handle;
  }

  override _readStreamForRange(start: number, end: number): Readable {
    const handle = this.handle;
    async function* chunks() {
      for (let at = start; at < end; at += CHUNK) {
        yield await readFully(handle, at, Math.min(CHUNK, end - at));
      }
    }
    return Readable.from(chunks(), { objectMode: false });
  }

  override read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (err: Error | null) => void,
  ): void {
    readFully(this.handle, position, length).then(
      (data) => {
        data.copy(buffer, offset);
        callback(null);
      },
      (error: Error) => callback(error),
    );
  }

  override close(callback: (err: Error | null) => void): void {
    callback(null);
  }
}

const END_RECORD = Buffer.from("PK\x05\x06", "latin1");
const END_RECORD_SIZE = 22;
/** Media can contain the signature by chance, but only a crafted file contains it many times. */
const MAX_END_RECORDS = 100;

/** Finds the ends of earlier saves in a file, latest first. */
async function* earlierEnds(handle: FileHandle, fileSize: number): AsyncGenerator<number> {
  if (fileSize < END_RECORD_SIZE || !(await readFully(handle, 0, 4)).equals(Buffer.from("PK\x03\x04", "latin1"))) return;
  const step = 4 * 1024 * 1024;
  let found = 0;
  for (let end = fileSize; end > 0; end -= step) {
    const start = Math.max(0, end - step);
    // Overlaps the previous part, so a record across the boundary is complete in one of them.
    const part = await readFully(handle, start, Math.min(fileSize, end + END_RECORD_SIZE - 1) - start);
    for (let at = part.length - END_RECORD_SIZE; at >= 0; at--) {
      at = part.lastIndexOf(END_RECORD, at);
      if (at < 0) break;
      if (part.readUInt16LE(at + 20) !== 0) continue; // Our own records have no comment.
      if (++found > MAX_END_RECORDS) return;
      yield start + at + END_RECORD_SIZE;
    }
  }
}

async function readEntries(handle: FileHandle, size: number): Promise<{ zip: ZipFile; entries: Map<string, Entry> }> {
  const zip = await yauzl.fromRandomAccessReaderPromise(new HandleReader(handle), size, {
    lazyEntries: true,
    autoClose: false,
    // Names stay raw bytes. Unexpected ones are ignored instead of failing the whole file.
    decodeStrings: false,
    validateEntrySizes: true,
  });
  const entries = new Map<string, Entry>();
  for await (const entry of zip.eachEntry()) {
    const name = entry.fileNameRaw.toString("latin1");
    if (KNOWN_NAME.test(name) && !entries.has(name)) entries.set(name, entry);
  }
  return { zip, entries };
}

export class Archive {
  private readonly dataStarts = new Map<string, Promise<number>>();
  private readonly handle: FileHandle;
  private readonly zip: ZipFile;
  /** Where the archive ends. Anything after it is left from an interrupted save. */
  readonly size: number;
  /** Whether the end of the file was unusable, so an earlier save in it was opened instead. */
  readonly isEarlierSave: boolean;
  private readonly entries: Map<string, Entry>;

  private constructor(handle: FileHandle, zip: ZipFile, size: number, entries: Map<string, Entry>, isEarlierSave: boolean) {
    this.handle = handle;
    this.zip = zip;
    this.size = size;
    this.isEarlierSave = isEarlierSave;
    this.entries = entries;
  }

  /** Opens the last complete save in the file. With `exact`, the file must end with it. */
  static async open(path: string, { exact = false } = {}): Promise<Archive> {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      try {
        const { zip, entries } = await readEntries(handle, size);
        return new Archive(handle, zip, size, entries, false);
      } catch (error) {
        if (!exact) {
          const earlier = await Archive.findEarlierSave(handle, size);
          if (earlier) return earlier;
        }
        throw error;
      }
    } catch (error) {
      await handle.close();
      throw new UserError(
        `This file is damaged or is not a Scenes project (${error instanceof Error ? error.message : error}).`,
      );
    }
  }

  /** An interrupted save leaves an incomplete tail, but never touches the save before it. */
  private static async findEarlierSave(handle: FileHandle, fileSize: number): Promise<Archive | null> {
    for await (const end of earlierEnds(handle, fileSize)) {
      try {
        const { zip, entries } = await readEntries(handle, end);
        const archive = new Archive(handle, zip, end, entries, true);
        JSON.parse(await archive.readManifest());
        return archive;
      } catch {
        // Not the end of a save, or a damaged one.
      }
    }
    return null;
  }

  /** Whether `other` is the same file and still ends where this archive does. */
  async endsAtSameFile(other: FileHandle): Promise<boolean> {
    const [mine, theirs] = await Promise.all([this.handle.stat({ bigint: true }), other.stat({ bigint: true })]);
    return (
      mine.dev === theirs.dev &&
      mine.ino === theirs.ino &&
      mine.mtimeNs === theirs.mtimeNs && // Some network drives report no file IDs.
      theirs.size === BigInt(this.size)
    );
  }

  async readManifest(): Promise<string> {
    const entry = this.entries.get(MANIFEST_NAME);
    if (!entry) throw new UserError("This file does not contain a Scenes project.");
    if (entry.uncompressedSize > MAX_MANIFEST_BYTES) {
      throw new UserError("The project data in this file is too large to be valid.");
    }
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of await this.zip.openReadStreamPromise(entry)) {
        total += (chunk as Buffer).length;
        if (total > MAX_MANIFEST_BYTES) throw new Error("too large");
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks).toString("utf8");
    } catch {
      throw new UserError("The project data in this file is damaged and cannot be read.");
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Whether an entry exists, is readable, and has the expected size, judged from the directory only. */
  check(name: string, expectedSize?: number): "ok" | "missing" | "damaged" {
    const entry = this.entries.get(name);
    if (!entry) return "missing";
    const fits = entry.relativeOffsetOfLocalHeader + 30 + entry.compressedSize <= this.size;
    const sizeMatches = expectedSize === undefined || entry.uncompressedSize === expectedSize;
    return fits && sizeMatches && entry.canDecodeFileData() ? "ok" : "damaged";
  }

  sizeOf(name: string): number {
    return this.entry(name).uncompressedSize;
  }

  record(name: string): DirectoryRecord {
    const entry = this.entry(name);
    return {
      name,
      flags: entry.generalPurposeBitFlag,
      method: entry.compressionMethod,
      time: entry.lastModFileTime,
      date: entry.lastModFileDate,
      crc32: entry.crc32,
      compressedSize: entry.compressedSize,
      size: entry.uncompressedSize,
      offset: entry.relativeOffsetOfLocalHeader,
    };
  }

  crc32(name: string): number {
    return this.entry(name).crc32;
  }

  isStored(name: string): boolean {
    return this.entry(name).compressionMethod === 0;
  }

  /** Reads bytes of an uncompressed entry straight from the archive. */
  async read(name: string, position: number, length: number): Promise<Buffer> {
    const entry = this.entry(name);
    if (position < 0 || position + length > entry.uncompressedSize) throw new Error("Range out of bounds");
    let start = this.dataStarts.get(name);
    if (!start) {
      start = this.zip.readLocalFileHeaderPromise(entry, { minimal: true }).then((h) => h.fileDataStart);
      this.dataStarts.set(name, start);
    }
    return readFully(this.handle, (await start) + position, length);
  }

  /** Streams the decompressed content of any entry. */
  stream(name: string): Promise<Readable> {
    return this.zip.openReadStreamPromise(this.entry(name));
  }

  async close(): Promise<void> {
    this.zip.close();
    await this.handle.close();
  }

  private entry(name: string): Entry {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`No such entry: ${name}`);
    return entry;
  }
}
