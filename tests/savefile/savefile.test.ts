import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import yazl from "yazl";
import { importFile } from "../../src/main/importer.ts";
import { handleMediaRequest, parseRange } from "../../src/main/media.ts";
import { upgradeManifest } from "../../src/main/savefile/manifest.ts";
import type { SaveStep } from "../../src/main/savefile/write.ts";
import { ProjectSession } from "../../src/main/session.ts";
import { createProject, createScene, type Asset, type Project } from "../../src/shared/model.ts";
import { makePng, makeWav } from "../helpers/media.ts";

let root: string;
let work: string;
let file: string;
const sessions: ProjectSession[] = [];
const noLive = { sceneId: null, activeValues: {}, blackout: false };
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "scenes-test-"));
  work = join(root, "work");
  file = join(root, "campaign.scenes");
  await mkdir(work);
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close().catch(() => undefined)));
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const track = <T extends { session: ProjectSession }>(opened: T): T => {
  sessions.push(opened.session);
  return opened;
};
const reopen = async (path = file) => track(await ProjectSession.open(work, path));

async function importTo(session: ProjectSession, name: string, data: Buffer, kind: Asset["kind"]) {
  const path = join(root, name);
  await writeFile(path, data);
  const result = await importFile(session, path, kind);
  if (!result.ok) throw new Error(result.error);
  return result.file;
}

async function readAll(session: ProjectSession, asset: Asset): Promise<Buffer> {
  return session.readMedia(asset.id, 0, asset.byteLength);
}

const png = makePng(32, 18, [200, 30, 30]);
const wav = makeWav(1);

/** A saved project with one image and one track, still open. */
async function makeSaved(): Promise<{ session: ProjectSession; project: Project; image: Asset; audio: Asset }> {
  const session = await ProjectSession.createEmpty(work);
  sessions.push(session);
  const { asset: image } = await importTo(session, "image.png", png, "image");
  const { asset: audio, audio: info } = await importTo(session, "song.wav", wav, "audio");
  expect(info?.durationMs).toBe(1000);
  const project = createProject("Campaign");
  const scene = createScene("Tavern", null, 0);
  scene.image.default = { assetId: image.id, focal: { x: 0.2, y: 0.8 } };
  project.scenes = [scene];
  project.assets = [image, audio];
  project.tracks = [{ id: "t", assetId: audio.id, title: "Song", durationMs: 1000, gainDb: 0, tagIds: [] }];
  const { saveId } = await session.save(project, file);
  return { session, project: { ...project, saveId }, image, audio };
}

const withEffect = (project: Project, asset: Asset): Project => ({
  ...project,
  assets: [...project.assets, asset],
  effects: [{ id: "added", assetId: asset.id, name: "Added", gainDb: 0 }],
});

async function writeZip(path: string, entries: [string, Buffer, boolean][], rename?: [string, string]): Promise<void> {
  const zip = new yazl.ZipFile();
  for (const [name, data, compress] of entries) zip.addBuffer(data, name, { compress });
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(path));
  if (rename) {
    const raw = (await readFile(path)).toString("latin1").replaceAll(rename[0], rename[1]);
    await writeFile(path, Buffer.from(raw, "latin1"));
  }
}

describe("save and open", () => {
  it("round-trips the project and its media", async () => {
    const { session, project, image, audio } = await makeSaved();
    await session.close();
    const opened = await reopen();
    expect(opened.project).toEqual(project);
    expect(opened.issues).toEqual([]);
    expect(await readAll(opened.session, image)).toEqual(png);
    expect(await readAll(opened.session, audio)).toEqual(wav);
  });

  it("stores identical files once, and leaves out unreferenced media but keeps it for undo", async () => {
    const { session, project, image, audio } = await makeSaved();
    const again = await importTo(session, "copy.wav", wav, "audio");
    expect(again.asset.id).toBe(audio.id);

    await session.save({ ...project, tracks: [] }, file);
    const without = await reopen();
    expect(without.project.assets).toEqual([image]);
    await without.session.close();
    expect(await readAll(session, audio)).toEqual(wav);

    await session.save(project, file);
    const restored = await reopen();
    expect(await readAll(restored.session, audio)).toEqual(wav);
  });

  it("keeps serving a stream while a save replaces the archive (SV-3)", async () => {
    const session = await ProjectSession.createEmpty(work);
    sessions.push(session);
    const data = makeWav(200);
    const { asset } = await importTo(session, "long.wav", data, "audio");
    const project = createProject();
    project.assets = [asset];
    project.effects = [{ id: "e", assetId: asset.id, name: "Long", gainDb: 0 }];
    await session.save(project, file);
    const reader = (await handleMediaRequest(new Request(`media://${asset.id}/`), session)).body!.getReader();
    const chunks: Uint8Array[] = [(await reader.read()).value!];
    await session.save(project, file);
    for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
    expect(sha(Buffer.concat(chunks))).toBe(asset.id);
  });

  it("continues with the new file after Save as", async () => {
    const { session, project, image } = await makeSaved();
    const other = join(root, "other.scenes");
    await session.save({ ...project, name: "Other" }, other);
    expect(session.filePath).toBe(other);
    await rm(file);
    expect(await readAll(session, image)).toEqual(png);
  });
});

describe("appending (6.2)", () => {
  it("adds only what changed and leaves earlier bytes alone", async () => {
    const { session, project, image, audio } = await makeSaved();
    const before = await readFile(file);
    await session.save({ ...project, name: "Renamed" }, file);
    const renamed = await readFile(file);
    expect(renamed.subarray(0, before.length)).toEqual(before);
    expect(renamed.length - before.length).toBeLessThan(5000);

    const { asset } = await importTo(session, "new.wav", makeWav(0.5), "audio");
    await session.save(withEffect(project, asset), file);
    const extended = await readFile(file);
    expect(extended.subarray(0, renamed.length)).toEqual(renamed);
    expect(extended.length - renamed.length).toBeLessThan(asset.byteLength + 5000);

    const opened = await reopen();
    expect(opened.issues).toEqual([]);
    expect(opened.session.openedEarlierSave).toBe(false);
    expect(await readAll(opened.session, image)).toEqual(png);
    expect(await readAll(opened.session, audio)).toEqual(wav);
    for (const s of [session, opened.session]) expect(sha(await readAll(s, asset))).toBe(asset.id);
  });

  it("rewrites the file when too much of it is unused", async () => {
    const { session, project } = await makeSaved();
    await session.save({ ...project, tracks: [] }, file);
    expect((await stat(file)).size).toBeLessThan(wav.length / 2);
  });

  it("rewrites the file when another program replaced it", async () => {
    const { session, project, audio } = await makeSaved();
    const { size } = await stat(file);
    await rename(file, join(root, "moved"));
    await writeFile(file, Buffer.alloc(size, 1));
    await session.save(project, file);
    expect(await readAll((await reopen()).session, audio)).toEqual(wav);
  });
});

describe("saving never damages the existing file (SV-2)", () => {
  const steps: Record<"append" | "rewrite", SaveStep[]> = {
    append: ["started", "appended", "committed", "reopened"],
    rewrite: ["started", "written", "flushed", "verified", "closed", "replaced", "reopened"],
  };
  const cases = (["append", "rewrite"] as const).flatMap((mode) => steps[mode].map((step) => [mode, step] as const));

  it.each(cases)("survives being killed during %s at step %s", async (mode, step) => {
    const { session, image, audio } = await makeSaved();
    await session.close();
    const child = join(import.meta.dirname, "crash-child.ts");
    const failure = await promisify(execFile)(process.execPath, [child, work, file, step, mode]).catch((error) => error);
    expect(failure.code).not.toBe(3);

    const [recovery] = await ProjectSession.listRecoveries(work);
    expect(recovery).toMatchObject({ projectName: "Edited", unsaved: true });

    const replaced = step === "committed" || step === "replaced" || step === "reopened";
    const opened = await reopen();
    expect(opened.project.name).toBe(replaced ? "Edited" : "Campaign");
    expect(await readAll(opened.session, image)).toEqual(png);
    expect(await readAll(opened.session, audio)).toEqual(wav);
    expect((await readdir(root)).filter((n) => n.endsWith(".tmp"))).toEqual([]);

    const recovered = track(await ProjectSession.recover(work, recovery!.id));
    expect(recovered.savefileChanged).toBe(false);
    expect(recovered.issues).toEqual([]);
  });

  it("refuses to start without enough space, and cleans up when the disk fills", async () => {
    const { session, project } = await makeSaved();
    const before = await readFile(file);
    for (const rewrite of [false, true]) {
      await expect(session.save(project, file, undefined, { rewrite, freeBytes: async () => 100 })).rejects.toThrow(/free space/);
    }
    const createOutput = () =>
      new Writable({
        write: (_chunk, _encoding, done) => done(Object.assign(new Error("full"), { code: "ENOSPC" })),
      });
    await expect(session.save(project, file, undefined, { rewrite: true, createOutput })).rejects.toThrow(/disk is full/);
    expect(await readFile(file)).toEqual(before);
    expect((await readdir(root)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    await session.save(project, file);
  });

  it.each(["appended", "committed"])("cuts the file back when appending fails at step %s", async (step) => {
    const { session, project, audio } = await makeSaved();
    const before = await readFile(file);
    const added = await importTo(session, "new.wav", makeWav(2), "audio");
    const edited = withEffect(project, added.asset);
    const onStep = (at: SaveStep) => {
      if (at === step) throw Object.assign(new Error("full"), { code: "ENOSPC" });
    };
    await expect(session.save(edited, file, undefined, { onStep })).rejects.toThrow(/disk is full/);
    expect(await readFile(file)).toEqual(before);
    expect(await readAll(session, audio)).toEqual(wav);

    await session.save(edited, file);
    const opened = await reopen();
    expect(opened.issues).toEqual([]);
    expect(sha(await readAll(opened.session, added.asset))).toBe(added.asset.id);
  });

  it("opens the previous save wherever an append was cut off, and repairs the file at the next save", async () => {
    const { session, project, audio } = await makeSaved();
    const oldSize = (await stat(file)).size;
    const added = await importTo(session, "new.wav", makeWav(0.1), "audio");
    await session.save({ ...withEffect(project, added.asset), name: "New" }, file);
    await session.close();
    const complete = await readFile(file);

    const cuts = [oldSize + 1, oldSize + 21, oldSize + 22, oldSize + 30, complete.length - 23, complete.length - 22, complete.length - 21, complete.length - 1];
    for (let cut = oldSize + 50; cut < complete.length; cut += 997) cuts.push(cut);
    for (const cut of cuts) {
      // After a power loss the file may be short, or have its full length with zeros at the end.
      const zeros = Buffer.from(complete).fill(0, cut);
      // The last bytes of the end record are zero anyway, so then the save is complete.
      const damaged = zeros.equals(complete) ? [complete.subarray(0, cut)] : [complete.subarray(0, cut), zeros];
      for (const content of damaged) {
        await writeFile(file, content);
        const opened = await ProjectSession.open(work, file);
        expect(opened.session.openedEarlierSave).toBe(true);
        expect(opened.project).toEqual(project);
        expect(opened.issues).toEqual([]);
        await opened.session.close();
      }
    }
    const opened = await reopen();
    await opened.session.save({ ...opened.project, name: "Repaired" }, file);
    const repaired = await reopen();
    expect(repaired.session.openedEarlierSave).toBe(false);
    expect(repaired.project.name).toBe("Repaired");
    expect(await readAll(repaired.session, audio)).toEqual(wav);
  });

  it("reports content that no longer matches its checksum when rewriting", async () => {
    const { session, project, image } = await makeSaved();
    await session.close();
    const raw = await readFile(file);
    const at = raw.indexOf(png);
    raw[at + 50]! ^= 0xff;
    await writeFile(file, raw);
    const opened = await reopen();
    const { damaged } = await opened.session.save(project, file, undefined, { rewrite: true });
    expect(damaged).toEqual([{ assetId: image.id, originalName: "image.png", problem: "damaged" }]);
  });
});

describe("untrusted and damaged files", () => {
  it("refuses newer versions and damaged archives with a clear message", async () => {
    await writeZip(file, [["project.json", Buffer.from(JSON.stringify({ ...createProject(), formatVersion: 99 })), true]]);
    await expect(ProjectSession.open(work, file)).rejects.toThrow(/newer version/);
    await writeFile(file, "not a zip");
    await expect(ProjectSession.open(work, file)).rejects.toThrow(/damaged or is not/);
    await writeZip(file, [["project.json", Buffer.from('{"formatVersion":1}'), true]]);
    await expect(ProjectSession.open(work, file)).rejects.toThrow(/not valid/);
    await writeZip(file, [["other.txt", Buffer.from("x"), true]]);
    await expect(ProjectSession.open(work, file)).rejects.toThrow(/does not contain/);
    const { session } = await makeSaved();
    await session.close();
    await truncate(file, (await stat(file)).size - 40);
    await expect(ProjectSession.open(work, file)).rejects.toThrow(/damaged/);
  });

  it("ignores malicious entry names", async () => {
    const project = createProject();
    await writeZip(
      file,
      [
        ["project.json", Buffer.from(JSON.stringify(project)), true],
        ["xx/xx/evil.txt", Buffer.from("evil"), false],
      ],
      ["xx/xx/evil.txt", "../../evil.txt"],
    );
    const opened = await reopen();
    expect(opened.project).toEqual(project);
    expect((await readdir(root)).sort()).toEqual(["campaign.scenes", "work"]);
  });

  it("opens with missing or damaged media, flags it, and heals on re-import (SV-7)", async () => {
    const { session, project, image, audio } = await makeSaved();
    await session.close();
    await writeZip(file, [
      ["project.json", Buffer.from(JSON.stringify(project)), true],
      [`media/${audio.id}.wav`, wav.subarray(0, 100), false],
    ]);
    const opened = await reopen();
    expect(opened.issues.map((i) => [i.assetId, i.problem])).toEqual([[image.id, "missing"], [audio.id, "damaged"]]);
    await opened.session.save(opened.project, file);
    expect((await reopen()).issues).toHaveLength(2);
    await importTo(opened.session, "found.png", png, "image");
    expect(await readAll(opened.session, image)).toEqual(png);
  });

  it("reads archives repacked with compression", async () => {
    const { session, project, image, audio } = await makeSaved();
    await session.close();
    await writeZip(file, [
      ["project.json", Buffer.from(JSON.stringify(project)), true],
      [`media/${image.id}.png`, png, true],
      [`media/${audio.id}.wav`, wav, true],
    ]);
    const opened = await reopen();
    expect(await opened.session.readMedia(audio.id, 1000, 500)).toEqual(wav.subarray(1000, 1500));
    await opened.session.save(opened.project, file);
    expect(await readAll((await reopen()).session, image)).toEqual(png);
  });

  it("upgrades step by step", () => {
    const steps = { 1: (m: object) => ({ ...m, a: 1 }), 2: (m: object) => ({ ...m, b: 2 }) };
    expect(upgradeManifest({ formatVersion: 1 }, steps, 3)).toEqual({ manifest: { formatVersion: 3, a: 1, b: 2 }, upgraded: true });
    expect(upgradeManifest({ formatVersion: 3 }, steps, 3).upgraded).toBe(false);
  });

  it("upgrades version 1: drops ambience and renames music to audio", () => {
    const music = { mode: "filter", filter: { allOf: ["calm"], anyOf: [], noneOf: [] }, rules: [] };
    const scene = { id: "s", name: "Inn", ambience: { default: null, variants: [] }, music };
    const { manifest, upgraded } = upgradeManifest({ formatVersion: 1, scenes: [scene] });
    expect(upgraded).toBe(true);
    expect(manifest).toEqual({ formatVersion: 2, scenes: [{ id: "s", name: "Inn", audio: music }] });
  });

  it("keeps the original as .bak at the first save after an upgrade (SV-6)", async () => {
    const { session, project } = await makeSaved();
    const before = await readFile(file);
    (session as unknown as { upgraded: boolean }).upgraded = true;
    await session.save(project, file);
    await session.save(project, file);
    expect(await readFile(`${file}.bak`)).toEqual(before);
    expect((await readdir(root)).filter((n) => n.endsWith(".bak"))).toHaveLength(1);
  });

  it("rejects unsupported imports by content", async () => {
    const session = await ProjectSession.createEmpty(work);
    sessions.push(session);
    const path = join(root, "fake.png");
    await writeFile(path, "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    expect(await importFile(session, path, "image")).toMatchObject({ ok: false, fileName: "fake.png" });
    await writeFile(path, wav);
    expect((await importFile(session, path, "image")).ok).toBe(false);
  });
});

describe("crash recovery (6.3)", () => {
  it("restores imports, project and live state", async () => {
    const { session, project } = await makeSaved();
    const { asset } = await importTo(session, "new.wav", makeWav(2), "audio");
    const edited = { ...project, name: "Edited", assets: [...project.assets, asset] };
    const live = { sceneId: project.scenes[0]!.id, activeValues: { p: "v" }, blackout: true };
    await session.autosave(edited, live, true);

    const [info] = await ProjectSession.listRecoveries(work);
    const recovered = track(await ProjectSession.recover(work, info!.id));
    expect(recovered).toMatchObject({ project: edited, live, unsaved: true, savefileChanged: false, issues: [] });
    expect(sha(await readAll(recovered.session, asset))).toBe(asset.id);
    expect(recovered.session.canSaveInPlace).toBe(true);
  });

  it("requires a new name when the savefile changed since", async () => {
    const { session, project } = await makeSaved();
    await session.autosave(project, noLive, true);
    const other = await reopen();
    const elsewhere = join(root, "elsewhere.scenes");
    await other.session.save({ ...project, name: "Changed elsewhere" }, elsewhere);
    await copyFile(elsewhere, file);

    const infos = await ProjectSession.listRecoveries(work);
    const recovered = track(await ProjectSession.recover(work, infos[0]!.id));
    expect(recovered.savefileChanged).toBe(true);
    expect(recovered.session.canSaveInPlace).toBe(false);
    await expect(recovered.session.save(project, file)).rejects.toThrow(/different name/);
    await recovered.session.save(project, join(root, "recovered.scenes"));
    expect(recovered.session.canSaveInPlace).toBe(true);
  });

  it("removes the working folder on a clean close, and offers nothing afterwards", async () => {
    const { session, project } = await makeSaved();
    await session.autosave(project, noLive, true);
    await session.close();
    expect(await readdir(work)).toEqual([]);
  });
});

describe("media protocol (5.5)", () => {
  it("parses ranges", () => {
    expect(parseRange(null, 10)).toBeNull();
    expect(parseRange("bytes=0-", 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=2-4", 10)).toEqual({ start: 2, end: 4 });
    expect(parseRange("bytes=5-99", 10)).toEqual({ start: 5, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    for (const bad of ["bytes=10-", "bytes=4-2", "bytes=-", "bytes=0-1,3-4", "items=0-1"]) {
      expect(parseRange(bad, 10)).toBe("invalid");
    }
  });

  it("serves only assets of the open project, with CORS and range headers", async () => {
    const { session, audio } = await makeSaved();
    const get = (url: string, range?: string) =>
      handleMediaRequest(new Request(url, { headers: range ? { range } : {} }), session);
    const partial = await get(`media://${audio.id}/`, "bytes=10-19");
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 10-19/${wav.length}`);
    expect(partial.headers.get("access-control-allow-origin")).toBe("*");
    expect(Buffer.from(await partial.arrayBuffer())).toEqual(wav.subarray(10, 20));
    expect((await get(`media://${audio.id}/`, "bytes=999999-")).status).toBe(416);
    expect((await get(`media://${sha(randomBytes(8))}/`)).status).toBe(404);
    expect((await get(`media://${audio.id}/thumb`)).status).toBe(404);
  });
});
