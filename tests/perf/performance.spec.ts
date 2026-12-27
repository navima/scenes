import { crc32, deflateSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { importFile } from "../../src/main/importer.ts";
import { ProjectSession } from "../../src/main/session.ts";
import { createProject, createScene } from "../../src/shared/model.ts";
import { makeWav } from "../helpers/media.ts";
import { buildProject, expect, goLive, kill, launch, test } from "../e2e/app.ts";

/** A detailed picture: a gradient with noise, so it does not compress or decode unrealistically fast. */
function detailedPng(width: number, height: number, tint: number): Buffer {
  const stride = 1 + width * 3;
  const noise = randomBytes(65536);
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    for (let x = 1; x < stride; x++) raw[y * stride + x] = (tint + (y >> 4) + (x >> 6) + (noise[(y * 31 + x) & 65535]! & 7)) & 255;
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

async function recordLayers(display: Page): Promise<void> {
  await display.evaluate(() => {
    const times: number[] = [];
    Object.assign(window, { layerTimes: times });
    new MutationObserver((changes) => {
      if (changes.some((c) => c.addedNodes.length > 0)) times.push(performance.timeOrigin + performance.now());
    }).observe(document.querySelector("#stage")!, { childList: true });
  });
}

/** Clicks through the page itself, so test overhead is not part of the measurement. */
async function clickToTransition(control: Page, display: Page, name: string): Promise<number> {
  const before = await display.evaluate(() => (window as unknown as { layerTimes: number[] }).layerTimes.length);
  const clicked = await control.evaluate((label) => {
    const at = performance.timeOrigin + performance.now();
    document.querySelector<HTMLElement>(`[aria-label="Go live: ${label}"]`)!.click();
    return at;
  }, name);
  await display.waitForFunction((n) => (window as unknown as { layerTimes: number[] }).layerTimes.length > n, before);
  return (await display.evaluate(() => (window as unknown as { layerTimes: number[] }).layerTimes.at(-1)!)) - clicked;
}

test("transitions start in time and run smoothly", async ({ folder }) => {
  const session = await ProjectSession.createEmpty(join(folder, "build"));
  const project = createProject("Speed");
  project.settings.imageFadeMs = 2000;
  for (let i = 0; i < 6; i++) {
    const path = join(folder, `${i}.png`);
    await writeFile(path, detailedPng(2560, 1440, i * 40));
    const result = await importFile(session, path, "image");
    if (!result.ok) throw new Error(result.error);
    project.assets.push(result.file.asset);
    const scene = createScene(`S${i}`, null, i);
    scene.image.default = { assetId: result.file.asset.id, focal: { x: 0.5, y: 0.5 } };
    project.scenes.push(scene);
  }
  const file = join(folder, "speed.scenes");
  await session.save(project, file);
  await session.close();

  const running = await launch(folder, file);
  const { control, display, app } = running;
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("display"))!.setFullScreen(true);
  });
  await expect(control.locator("img.thumb")).toHaveCount(6);
  await control.waitForTimeout(3000);
  await recordLayers(display);

  const cold: number[] = [];
  for (const name of ["S0", "S1", "S2"]) {
    cold.push(await clickToTransition(control, display, name));
    await control.waitForTimeout(2300);
  }
  const warm: number[] = [];
  for (const name of ["S3", "S4", "S5"]) {
    await control.getByRole("button", { name: `Go live: ${name}` }).hover();
    await control.waitForTimeout(1500);
    warm.push(await clickToTransition(control, display, name));
    await control.waitForTimeout(2300);
  }

  await goLive(control, "S0");
  const frames = await display.evaluate(async () => {
    const stamps: number[] = [];
    await new Promise<void>((resolve) => {
      const step = (t: number) => {
        stamps.push(t);
        if (t - stamps[0]! < 1800) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!);
    return { fps: (1000 * gaps.length) / (stamps.at(-1)! - stamps[0]!), worst: Math.max(...gaps), pixels: `${innerWidth * devicePixelRatio}x${innerHeight * devicePixelRatio}` };
  });
  const list = (ms: number[]) => ms.map((n) => n.toFixed(0)).join(", ");
  console.log(`Click to transition, not preloaded: ${list(cold)} ms (target 500)`);
  console.log(`Click to transition, preloaded: ${list(warm)} ms (target 100)`);
  console.log(`Crossfade at ${frames.pixels}: ${frames.fps.toFixed(1)} fps, longest frame ${frames.worst.toFixed(0)} ms (target 60)`);
  await kill(running);
  expect(Math.max(...cold)).toBeLessThan(500);
  expect(Math.max(...warm)).toBeLessThan(100);
  expect(frames.fps).toBeGreaterThan(55);
});

test("stays responsive with 1,000 scenes and 5,000 tracks", async ({ folder }) => {
  const file = await buildProject(folder, (p) => {
    const [scene, track] = [p.scenes[1]!, p.tracks[0]!];
    p.tags = Array.from({ length: 60 }, (_, i) => ({ id: `tag${i}`, name: `Tag ${i}` }));
    p.folders = Array.from({ length: 50 }, (_, i) => ({ id: `f${i}`, name: `Folder ${i}`, parentId: i < 10 ? null : `f${i % 10}`, order: i }));
    for (let i = 0; i < 1000; i++) p.scenes.push({ ...scene, id: `s${i}`, name: `Place ${i}`, folderId: `f${i % 50}`, order: i });
    for (let i = 0; i < 5000; i++) p.tracks.push({ ...track, id: `t${i}`, title: `Song ${i}`, tagIds: [`tag${i % 60}`, `tag${(i * 7) % 60}`] });
  });
  const started = performance.now();
  const running = await launch(folder, file);
  const { control } = running;
  await expect(control.getByText("Test campaign")).toBeVisible();
  console.log(`Start to usable window: ${(performance.now() - started).toFixed(0)} ms`);

  /** Time from an action until the next painted frame after it. */
  const time = (label: string, action: string, argument = "") =>
    control
      .evaluate(
        async ([kind, value]) => {
          const begin = performance.now();
          if (kind === "click") {
            [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === value || b.ariaLabel === value)!.click();
          } else {
            const field = document.querySelector<HTMLInputElement>("input[type=search]")!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
            field.dispatchEvent(new Event("input", { bubbles: true }));
          }
          await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
          return performance.now() - begin;
        },
        [action, argument] as const,
      )
      .then((ms) => {
        console.log(`${label}: ${ms.toFixed(0)} ms`);
        return ms;
      });
  const results = [
    await time("Search scenes", "type", "place 9"),
    await time("Clear search", "type", ""),
    await time("Go live", "click", "Go live: Place 500"),
    await time("Open Scenes", "click", "Scenes"),
    await time("Open Music", "click", "Music"),
    await time("Search tracks", "type", "song 49"),
    await time("Open Live", "click", "Live"),
  ];
  await kill(running);
  expect(Math.max(...results)).toBeLessThan(300);
});

test("does not keep growing during continuous playback", async ({ folder }) => {
  // Very short tracks and loops: 3 minutes here start about as many players as 8 hours of normal use.
  const file = await buildProject(folder, (p) => (p.settings.audioFadeMs = 300));
  const session = await ProjectSession.open(join(folder, "build"), file);
  const { project } = session;
  const add = async (seconds: number, frequency: number) => {
    const path = join(folder, `short${frequency}.wav`);
    await writeFile(path, makeWav(seconds, frequency));
    const result = await importFile(session.session, path, "audio");
    if (!result.ok) throw new Error(result.error);
    project.assets.push(result.file.asset);
    return result.file.asset.id;
  };
  project.tracks = [];
  for (let i = 0; i < 6; i++) {
    project.tracks.push({ id: `short${i}`, assetId: await add(1.5, 200 + i * 50), title: `Short ${i}`, durationMs: 1500, gainDb: 0, tagIds: ["calm", "combat"] });
  }
  const loop = await add(0.6, 90);
  for (const scene of project.scenes) scene.ambience.default = { assetId: loop, gainDb: 0 };
  await session.session.save(project, file);
  await session.session.close();

  const running = await launch(folder, file);
  const { app, control, errors } = running;
  await goLive(control, "Scene red");
  const memory = () => app.evaluate(({ app: electron }) => electron.getAppMetrics().reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024);
  const samples: number[] = [];
  const names = ["green", "blue", "red"];
  const titles = new Set<string>();
  for (let i = 0; i < 180; i++) {
    await control.waitForTimeout(1000);
    if (i % 5 === 0) await goLive(control, `Scene ${names[(i / 5) % 3]}`);
    titles.add((await control.locator(".track-title").textContent({ timeout: 2000 })) ?? "");
    if (i % 20 === 19) samples.push(await memory());
  }
  await kill(running);
  console.log(`Memory every 20 s: ${samples.map((n) => n.toFixed(0)).join(", ")} MB`);
  expect(titles.size).toBe(6);
  expect(errors).toEqual([]);
  expect(samples.at(-1)! - samples[2]!).toBeLessThan(60);
});
