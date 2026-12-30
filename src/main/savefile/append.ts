import { open, stat, type FileHandle } from "node:fs/promises";
import { crc32, deflateRawSync } from "node:zlib";
import type { Project } from "../../shared/model.ts";
import { Archive, MANIFEST_NAME } from "./archive.ts";
import { checkFreeSpace, describeWriteError, readSource, verify, type ArchiveSource, type SaveHooks } from "./write.ts";

/** Above this share of unused bytes, the archive is rewritten instead of growing further. */
const MAX_WASTE = 0.25;
const MAX_16 = 0xffff;
const MAX_32 = 0xffffffff;
const DEFLATED = 8;
const UTF8_NAMES = 0x0800;

/** What a ZIP directory says about one entry. */
export interface DirectoryRecord {
  name: string;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc32: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** Appending suits this save only if it does not leave too much of the file unused. */
export function isWorthAppending(archive: Archive, kept: string[], sources: ArchiveSource[]): boolean {
  const used = kept.reduce((sum, name) => sum + archive.record(name).compressedSize, 0);
  const added = sources.reduce((sum, s) => sum + s.size, 0);
  const wasted = archive.size - used;
  return wasted <= (archive.size + added) * MAX_WASTE;
}

/**
 * Opens `target` for appending, or returns null if it is no longer exactly the file `archive` read:
 * replaced or changed by another program, or ending in the remains of an interrupted save.
 */
export async function openForAppend(archive: Archive, target: string): Promise<FileHandle | null> {
  let output: FileHandle;
  try {
    // Checked first, because opening must never create the file.
    await stat(target);
    output = await open(target, "r+");
  } catch {
    return null;
  }
  const same = await archive.endsAtSameFile(output).catch(() => false);
  if (same) return output;
  await output.close();
  return null;
}

/**
 * Adds new media, the manifest and a new directory after the end of the archive.
 * Bytes of the previous save are never overwritten, and it stays the valid one until the last
 * record is on disk. Returns the file as opened after the save. On failure the file is cut back.
 */
export async function appendToArchive(
  output: FileHandle,
  target: string,
  archive: Archive,
  project: Project,
  kept: string[],
  sources: ArchiveSource[],
  beforeCommit: () => Promise<void>,
  onProgress: (fraction: number) => void,
  hooks: SaveHooks,
): Promise<Archive> {
  const manifest = Buffer.from(JSON.stringify(project), "utf8");
  const packed = deflateRawSync(manifest);
  const added = sources.reduce((sum, s) => sum + s.size, 0);
  const headers = (kept.length + 2 * sources.length + 2) * 200;
  await checkFreeSpace(target, added + packed.length + headers, hooks);

  let end = archive.size;
  const write = async (data: Buffer) => {
    await writeFully(output, data, end);
    end += data.length;
  };
  try {
    await hooks.onStep?.("started");
    const now = dosTime(new Date());
    const records = kept.map((name) => archive.record(name));
    let done = 0;
    let reported = 0;
    for (const source of sources) {
      const record = { name: source.name, flags: UTF8_NAMES, method: 0, ...now, crc32: 0, compressedSize: source.size, size: source.size, offset: end };
      // The header needs the checksum, so its place is filled after the content.
      end += localHeader(record).length;
      for await (const chunk of readSource(source)) {
        record.crc32 = crc32(chunk, record.crc32);
        await write(chunk);
        done += chunk.length;
        if (done - reported > added / 200) {
          reported = done;
          onProgress(Math.min(1, done / added));
        }
      }
      await writeFully(output, localHeader(record), record.offset);
      records.push(record);
    }
    const record = {
      name: MANIFEST_NAME,
      flags: UTF8_NAMES,
      method: DEFLATED,
      ...now,
      crc32: crc32(manifest),
      compressedSize: packed.length,
      size: manifest.length,
      offset: end,
    };
    records.push(record);
    await write(Buffer.concat([localHeader(record), packed]));

    const { directory, endRecord } = buildDirectory(records, end);
    await write(directory);
    // Everything the end record refers to must be on disk before the record itself.
    await output.sync();
    await hooks.onStep?.("appended");
    await beforeCommit();
    await write(endRecord);
    await output.sync();
    await hooks.onStep?.("committed");
    const saved = await verify(target, project, [
      ...kept.map((name) => ({ name, size: archive.record(name).size })),
      ...sources,
    ]);
    onProgress(1);
    return saved;
  } catch (error) {
    // If this fails too, the remains are ignored when opening, and the next save rewrites the file.
    await output
      .truncate(archive.size)
      .then(() => output.sync())
      .catch(() => undefined);
    throw describeWriteError(error);
  }
}

async function writeFully(handle: FileHandle, data: Buffer, position: number): Promise<void> {
  let done = 0;
  while (done < data.length) {
    done += (await handle.write(data, done, data.length - done, position + done)).bytesWritten;
  }
}

function dosTime(date: Date): { time: number; date: number } {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

const uint64 = (...values: number[]): Buffer => {
  const buffer = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => buffer.writeBigUInt64LE(BigInt(value), i * 8));
  return buffer;
};

/** The ZIP64 extra field, which holds values that do not fit in 32 bits. */
function zip64Extra(...values: number[]): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16LE(1, 0);
  head.writeUInt16LE(values.length * 8, 2);
  return Buffer.concat([head, uint64(...values)]);
}

/** The part that local headers and directory records share, from "version needed" to "extra length". */
function commonFields(record: DirectoryRecord, large: boolean, extraLength: number): Buffer {
  const fields = Buffer.alloc(26);
  fields.writeUInt16LE(large ? 45 : 20, 0);
  fields.writeUInt16LE(record.flags, 2);
  fields.writeUInt16LE(record.method, 4);
  fields.writeUInt16LE(record.time, 6);
  fields.writeUInt16LE(record.date, 8);
  fields.writeUInt32LE(record.crc32, 10);
  fields.writeUInt32LE(large ? MAX_32 : record.compressedSize, 14);
  fields.writeUInt32LE(large ? MAX_32 : record.size, 18);
  fields.writeUInt16LE(Buffer.byteLength(record.name), 22);
  fields.writeUInt16LE(extraLength, 24);
  return fields;
}

function localHeader(record: DirectoryRecord): Buffer {
  const large = record.size >= MAX_32 || record.compressedSize >= MAX_32;
  const extra = large ? zip64Extra(record.size, record.compressedSize) : Buffer.alloc(0);
  const signature = Buffer.from("PK\x03\x04", "latin1");
  return Buffer.concat([signature, commonFields(record, large, extra.length), Buffer.from(record.name), extra]);
}

function directoryRecord(record: DirectoryRecord): Buffer {
  const large = record.size >= MAX_32 || record.compressedSize >= MAX_32 || record.offset >= MAX_32;
  const extra = large ? zip64Extra(record.size, record.compressedSize, record.offset) : Buffer.alloc(0);
  const head = Buffer.from("PK\x01\x02\x2d\x00", "latin1");
  const tail = Buffer.alloc(14); // Comment length, disk number and attributes stay zero.
  tail.writeUInt32LE(large ? MAX_32 : record.offset, 10);
  return Buffer.concat([head, commonFields(record, large, extra.length), tail, Buffer.from(record.name), extra]);
}

/** The end record is separate, because writing it is what makes the new directory count. */
function buildDirectory(records: DirectoryRecord[], start: number): { directory: Buffer; endRecord: Buffer } {
  const parts = records.map(directoryRecord);
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const large = records.length >= MAX_16 || size >= MAX_32 || start >= MAX_32;
  if (large) {
    const zip64End = Buffer.alloc(24);
    zip64End.write("PK\x06\x06", 0, "latin1");
    zip64End.writeUInt32LE(44, 4);
    zip64End.writeUInt16LE(45, 12);
    zip64End.writeUInt16LE(45, 14);
    const locator = Buffer.alloc(20);
    locator.write("PK\x06\x07", 0, "latin1");
    locator.writeBigUInt64LE(BigInt(start + size), 8);
    locator.writeUInt32LE(1, 16);
    parts.push(zip64End, uint64(records.length, records.length, size, start), locator);
  }
  const endRecord = Buffer.alloc(22);
  endRecord.write("PK\x05\x06", 0, "latin1");
  endRecord.writeUInt16LE(large ? MAX_16 : records.length, 8);
  endRecord.writeUInt16LE(large ? MAX_16 : records.length, 10);
  endRecord.writeUInt32LE(large ? MAX_32 : size, 12);
  endRecord.writeUInt32LE(large ? MAX_32 : start, 16);
  return { directory: Buffer.concat(parts), endRecord };
}
