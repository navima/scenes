import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import { handleMediaRequest } from "../../src/main/media.ts";
import { ProjectSession } from "../../src/main/session.ts";
import { createProject, type Asset } from "../../src/shared/model.ts";
import { makeWav } from "../helpers/media.ts";

const MB = 1024 * 1024;

/** One asset is itself over 4 GB, and another sits beyond the 4 GB offset. */
it("saves, opens and streams an archive over 4 GB", async () => {
  const root = await mkdtemp(join(tmpdir(), "scenes-large-"));
  try {
    const work = join(root, "work");
    await mkdir(work);
    const session = await ProjectSession.createEmpty(work);
    const add = async (chunks: Iterable<Buffer>, name: string): Promise<Asset> => {
      const temporary = session.temporaryPath();
      const hash = createHash("sha256");
      const out = createWriteStream(temporary);
      let byteLength = 0;
      for (const chunk of chunks) {
        hash.update(chunk);
        byteLength += chunk.length;
        if (!out.write(chunk)) await once(out, "drain");
      }
      out.end();
      await once(out, "close");
      const asset: Asset = { id: hash.digest("hex"), kind: "audio", extension: "wav", byteLength, originalName: name };
      await session.addMedia(asset, temporary);
      return asset;
    };
    const block = randomBytes(MB);
    const huge = await add(
      (function* () {
        for (let i = 0; i < 4200; i++) {
          const chunk = Buffer.from(block);
          chunk.writeUInt32LE(i, 0);
          yield chunk;
        }
      })(),
      "huge.wav",
    );
    const wav = makeWav(3);
    const small = await add([wav], "small.wav");
    const project = createProject();
    project.assets = [huge, small];
    project.effects = [huge, small].map((a, i) => ({ id: `e${i}`, assetId: a.id, name: a.originalName, gainDb: 0 }));

    const file = join(root, "large.scenes");
    await session.save(project, file);
    expect((await stat(file)).size).toBeGreaterThan(2 ** 32);
    await session.close();

    const started = performance.now();
    const opened = await ProjectSession.open(work, file);
    const elapsed = performance.now() - started;
    console.log(`Opened in ${elapsed.toFixed(0)} ms`);
    expect(elapsed).toBeLessThan(1000);
    expect(opened.issues).toEqual([]);

    const last = 4199 * MB;
    const response = await handleMediaRequest(
      new Request(`media://${huge.id}/`, { headers: { range: `bytes=${last}-${last + 3}` } }),
      opened.session,
    );
    expect(Buffer.from(await response.arrayBuffer()).readUInt32LE(0)).toBe(4199);
    expect(await opened.session.readMedia(small.id, 0, wav.length)).toEqual(wav);

    // Appending beyond 4 GB must not copy the media that is already there.
    const before = (await stat(file)).size;
    const saving = performance.now();
    await opened.session.save({ ...opened.project, name: "Appended" }, file);
    console.log(`Appended in ${(performance.now() - saving).toFixed(0)} ms`);
    expect((await stat(file)).size - before).toBeLessThan(MB);
    const appended = await ProjectSession.open(work, file);
    expect(appended.project.name).toBe("Appended");
    expect(appended.issues).toEqual([]);
    expect((await appended.session.readMedia(huge.id, last, 4)).readUInt32LE(0)).toBe(4199);
    expect(await appended.session.readMedia(small.id, 0, wav.length)).toEqual(wav);
    await appended.session.close();

    // Rewriting copies from an archive over 4 GB.
    const { damaged } = await opened.session.save(opened.project, file, undefined, { rewrite: true });
    expect(damaged).toEqual([]);
    expect(await opened.session.readMedia(small.id, 0, wav.length)).toEqual(wav);
    await opened.session.close();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
