import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { importFile } from "../../src/main/importer.ts";
import { ProjectSession } from "../../src/main/session.ts";
import { makeWav } from "../helpers/media.ts";
import { buildProject, expect, expectShown, goLive, kill, launch, test, type RunningApp } from "./app.ts";

let running: RunningApp;
test.afterEach(() => kill(running));

/** Noise, because a tone could cancel itself out where the ends of a loop overlap. */
function noiseWav(seconds: number): Buffer {
  const wav = makeWav(seconds, 1, 48_000);
  const noise = randomBytes(wav.length - 44);
  for (let i = 0; i < noise.length; i += 2) wav.writeInt16LE((noise.readInt16LE(i) / 4) | 0, 44 + i);
  return wav;
}

/** Measures the first thing something is connected to from now on, which is the bus. */
const tap = (control: Page) =>
  control.evaluate(() => {
    const original = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => AudioNode;
    let tapped = false;
    const levels: number[] = [];
    Object.assign(window, { levels });
    AudioNode.prototype.connect = function (this: AudioNode, target: AudioNode, ...rest: unknown[]) {
      if (this instanceof GainNode && target instanceof GainNode && !tapped) {
        tapped = true;
        const analyser = new AnalyserNode(target.context, { fftSize: 1024 });
        original.call(target, analyser);
        const samples = new Float32Array(analyser.fftSize);
        setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          levels.push(Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length));
        }, 10);
      }
      return original.call(this, target, ...rest);
    } as typeof AudioNode.prototype.connect;
  });
const levels = (control: Page) => control.evaluate(() => (window as unknown as { levels: number[] }).levels.splice(0));

test("ambience loops without a gap (AU-2), and Stop audio silences it", async ({ folder }) => {
  const file = await buildProject(folder, (p) => p.scenes.forEach((s) => (s.music = { mode: "none" })));
  const { session, project } = await ProjectSession.open(join(folder, "build"), file);
  await writeFile(join(folder, "noise.wav"), noiseWav(2));
  const loop = await importFile(session, join(folder, "noise.wav"), "audio");
  if (!loop.ok) throw new Error(loop.error);
  project.assets.push(loop.file.asset);
  project.scenes[0]!.ambience.default = { assetId: loop.file.asset.id, gainDb: 0 };
  await session.save(project, file);
  await session.close();

  running = await launch(folder, file);
  const { control } = running;
  await tap(control);
  await goLive(control, "Scene red");
  await control.waitForTimeout(1000);
  await levels(control);
  await control.waitForTimeout(7000);
  const measured = (await levels(control)).sort((a, b) => a - b);
  const median = measured[Math.floor(measured.length / 2)]!;
  expect(median).toBeGreaterThan(0.02);
  // Four or so loop points passed. Even the quietest 20 ms must stay close to the usual level.
  expect(measured[0]! / median).toBeGreaterThan(0.6);

  await control.getByRole("button", { name: "Stop audio" }).click();
  await control.waitForTimeout(600);
  await levels(control);
  await control.waitForTimeout(300);
  expect(Math.max(...(await levels(control)))).toBeLessThan(0.001);
  await control.getByRole("button", { name: "Stop audio" }).click();
  await control.waitForTimeout(500);
  expect((await levels(control)).at(-1)).toBeGreaterThan(0.02);
});

test("effects are audible and stop on request", async ({ folder }) => {
  const file = await buildProject(folder, (p) => (p.scenes[0]!.ambience.default = null));
  running = await launch(folder, file);
  const { control } = running;
  await tap(control);
  await control.getByRole("button", { name: "Door" }).click();
  await control.waitForTimeout(400);
  expect(Math.max(...(await levels(control)))).toBeGreaterThan(0.05);
  await control.getByRole("button", { name: /Stop effects/ }).click();
  await expect(control.getByRole("button", { name: "Stop effects", exact: true })).toBeDisabled();
});

test("every supported format can be decoded", async ({ folder }) => {
  running = await launch(folder);
  const support = await running.control.evaluate(() => {
    const types = ["audio/mpeg", 'audio/ogg; codecs="vorbis"', 'audio/ogg; codecs="opus"', "audio/flac", "audio/wav", 'audio/mp4; codecs="mp4a.40.2"', "audio/aac"];
    return types.map((type) => [type, new Audio().canPlayType(type)]);
  });
  for (const [type, answer] of support) expect(answer, type).not.toBe("");
});

test("fullscreen, and losing the display's screen (DW-3, DW-5)", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { app, control, display } = running;
  const isFullscreen = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("display"))!.isFullScreen());
  await goLive(control, "Scene red");
  await control.keyboard.press("F11");
  await expect.poll(isFullscreen).toBe(true);
  // Playwright's own key events skip Electron's native key handling.
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("display"))!;
    window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  });
  await expect.poll(isFullscreen).toBe(false);
  await display.locator("#stage").dblclick();
  await expect.poll(isFullscreen).toBe(true);
  await expect.poll(() => display.evaluate(() => document.body.classList.contains("idle")), { timeout: 4000 }).toBe(true);

  await app.evaluate(({ screen, BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("display"))!;
    screen.emit("display-removed", {}, screen.getDisplayMatching(window.getBounds()));
  });
  await expect.poll(isFullscreen).toBe(false);
  await expect(control.getByText(/players' screen was disconnected/)).toBeVisible();
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? "none"))
    .toContain("control");
  await expectShown(display, "red");
  expect(running.errors).toEqual([]);
});
