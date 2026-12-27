import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect, test as base, type ElectronApplication, type Page } from "@playwright/test";
import { importFile } from "../../src/main/importer.ts";
import { ProjectSession } from "../../src/main/session.ts";
import { createProject, createScene, type Project } from "../../src/shared/model.ts";
import { makePng, makeWav } from "../helpers/media.ts";

export const COLOURS = {
  red: [220, 30, 30],
  green: [30, 200, 60],
  blue: [30, 60, 220],
  night: [20, 10, 60],
} as const satisfies Record<string, [number, number, number]>;

export const imageOf = (name: keyof typeof COLOURS) => makePng(320, 180, COLOURS[name]);
export const idOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Three scenes, a Time parameter, two tracks, a loop and an effect. */
export async function buildProject(folder: string, change?: (project: Project) => void): Promise<string> {
  const work = join(folder, "build");
  await mkdir(work, { recursive: true });
  const session = await ProjectSession.createEmpty(work);
  const project = createProject("Test campaign");
  const add = async (name: string, data: Buffer, kind: "image" | "audio") => {
    const path = join(folder, name);
    await writeFile(path, data);
    const result = await importFile(session, path, kind);
    if (!result.ok) throw new Error(result.error);
    project.assets.push(result.file.asset);
    return result.file.asset.id;
  };
  const images = {
    red: await add("red.png", imageOf("red"), "image"),
    green: await add("green.png", imageOf("green"), "image"),
    blue: await add("blue.png", imageOf("blue"), "image"),
    night: await add("night.png", imageOf("night"), "image"),
  };
  const focal = { x: 0.5, y: 0.5 };
  project.settings = { imageFadeMs: 200, audioFadeMs: 200 };
  project.parameters = [
    { id: "time", name: "Time", values: [{ id: "day", name: "Day" }, { id: "night", name: "Night" }], defaultValueId: "day" },
  ];
  project.tags = [{ id: "calm", name: "calm" }, { id: "combat", name: "combat" }];
  const track = async (id: string, frequency: number, tagIds: string[]) => ({
    id,
    assetId: await add(`${id}.wav`, makeWav(30, frequency), "audio"),
    title: id,
    durationMs: 30_000,
    gainDb: 0,
    tagIds,
  });
  project.tracks = [await track("Quiet inn", 220, ["calm"]), await track("Ambush", 440, ["combat"])];
  project.effects = [{ id: "door", assetId: await add("door.wav", makeWav(2, 660), "audio"), name: "Door", gainDb: 0 }];
  const loop = await add("rain.wav", makeWav(3, 110), "audio");

  const scenes = (["red", "green", "blue"] as const).map((colour, i) => {
    const scene = createScene(`Scene ${colour}`, null, i);
    scene.id = colour;
    scene.image.default = { assetId: images[colour], focal };
    scene.music = { mode: "filter", filter: { allOf: [colour === "blue" ? "combat" : "calm"], anyOf: [], noneOf: [] }, rules: [] };
    return scene;
  });
  scenes[0]!.image.variants = [{ id: "v", when: { time: ["night"] }, content: { assetId: images.night, focal } }];
  scenes[0]!.ambience.default = { assetId: loop, gainDb: 0 };
  scenes[0]!.pinnedEffectIds = ["door"];
  project.scenes = scenes;
  change?.(project);
  const file = join(folder, "campaign.scenes");
  await session.save(project, file);
  await session.close();
  return file;
}

export interface RunningApp {
  app: ElectronApplication;
  /** Electron itself. On Windows, Playwright only exposes the shell that started it. */
  pid: number;
  control: Page;
  display: Page;
  errors: string[];
}

const isDisplay = (page: Page) => page.url().includes("display.html");

export async function displayPage(app: ElectronApplication): Promise<Page> {
  const page = app.windows().find(isDisplay) ?? (await app.waitForEvent("window", { predicate: isDisplay }));
  await page.waitForLoadState("load");
  return page;
}

export async function launch(folder: string, ...args: string[]): Promise<RunningApp> {
  const app = await _electron.launch({
    args: [".", ...args],
    env: { ...(process.env as Record<string, string>), SCENES_USER_DATA: join(folder, "user") },
  });
  const errors: string[] = [];
  const watch = (page: Page) => {
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && !message.text().includes("404")) errors.push(message.text());
    });
  };
  app.windows().forEach(watch);
  app.on("window", watch);
  const isControl = (page: Page) => page.url().includes("control.html");
  const control = app.windows().find(isControl) ?? (await app.waitForEvent("window", { predicate: isControl }));
  await control.waitForSelector(".app");
  const pid = await app.evaluate(() => process.pid);
  return { app, pid, control, display: await displayPage(app), errors };
}

/** The asset shown on top once no transition is running, or "black". */
export const shownImage = (page: Page) =>
  page.evaluate(() => {
    const layers = [...document.querySelectorAll<HTMLElement>(".stage-layer")];
    return layers.length > 1 ? "transition" : (layers[0]?.dataset.assetId ?? "black");
  });

export const expectShown = (page: Page, name: keyof typeof COLOURS | "black") =>
  expect.poll(() => shownImage(page), { timeout: 5000 }).toBe(name === "black" ? "black" : idOf(imageOf(name)));

/** Closes without the prompt for unsaved work. */
export const kill = async ({ app, pid }: RunningApp) => {
  const wrapper = app.process();
  if (wrapper.exitCode !== null) return;
  const exited = new Promise((resolve) => wrapper.once("exit", resolve));
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return; // Already gone.
  }
  await exited;
};

export const goLive = (control: Page, name: string) => control.getByRole("button", { name: `Go live: ${name}` }).click();

export const test = base.extend<{ folder: string }>({
  // eslint-disable-next-line no-empty-pattern
  folder: async ({}, use) => {
    const folder = await mkdtemp(join(tmpdir(), "scenes-e2e-"));
    await use(folder);
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  },
});

export { expect };
