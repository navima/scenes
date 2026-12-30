import { readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makePng, makeWav } from "../helpers/media.ts";
import { buildProject, displayPage, expect, expectShown, goLive, idOf, imageOf, kill, launch, test, type RunningApp } from "./app.ts";

let running: RunningApp;
test.afterEach(() => kill(running));

/** Makes the next file dialogs return fixed answers. */
const answerDialogs = (paths: { open?: string[]; save?: string }) =>
  running.app.evaluate(({ dialog }, { open, save }) => {
    if (open) dialog.showOpenDialog = async () => ({ canceled: false, filePaths: open });
    if (save) dialog.showSaveDialog = async () => ({ canceled: false, filePath: save });
  }, paths);

test("opens black and silent, then goes live and ends on the last of many rapid clicks", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { control, display, errors } = running;
  await expect(control.getByText("Test campaign")).toBeVisible();
  await expectShown(display, "black");
  await expect(control.getByRole("button", { name: "Day" })).toHaveAttribute("aria-pressed", "true");

  await goLive(control, "Scene red");
  await expectShown(display, "red");
  await expect(control.locator(".track-title")).toHaveText("Quiet inn");
  expect(await display.title()).toBe("Display");

  for (let i = 0; i < 5; i++) for (const name of ["green", "red", "blue"]) await goLive(control, `Scene ${name}`);
  await expectShown(display, "blue");
  await expect(control.locator(".track-title")).toHaveText("Ambush");
  await expect(control.locator(".preview .stage-layer")).toHaveAttribute("data-asset-id", idOf(imageOf("blue")));
  expect(errors).toEqual([]);
});

test("never shows more than three layers, and fades above an opaque one", async ({ folder }) => {
  const file = await buildProject(folder, (p) => (p.settings.imageFadeMs = 600));
  running = await launch(folder, file);
  const { control, display } = running;
  await goLive(control, "Scene red");
  await expectShown(display, "red");
  await display.evaluate(() => {
    const seen = { most: 0, translucentBase: 0 };
    Object.assign(window, { seen });
    const watch = () => {
      const layers = [...document.querySelectorAll(".stage-layer")];
      seen.most = Math.max(seen.most, layers.length);
      if (layers[0] && getComputedStyle(layers[0]).opacity !== "1") seen.translucentBase++;
      requestAnimationFrame(watch);
    };
    watch();
  });
  for (const name of ["green", "blue", "red", "green", "blue", "green"]) {
    await goLive(control, `Scene ${name}`);
    await control.waitForTimeout(80);
  }
  await expectShown(display, "green");
  const seen = await display.evaluate(() => (window as unknown as { seen: { most: number; translucentBase: number } }).seen);
  expect(seen).toEqual({ most: 3, translucentBase: 0 });
});

test("parameters switch variants, and edits wait for Update live", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { control, display } = running;
  await goLive(control, "Scene red");
  await control.getByRole("button", { name: "Night" }).click();
  await expectShown(display, "night");
  await control.getByRole("button", { name: "Day" }).click();
  await expectShown(display, "red");

  await control.getByRole("button", { name: "Edit Scene red" }).click();
  await control.getByRole("article", { name: "Default image" }).getByRole("button", { name: "Remove" }).click();
  await expect(control.getByText("changes players do not see yet")).toBeVisible();
  await control.waitForTimeout(400);
  await expectShown(display, "red");
  await control.getByRole("button", { name: "Update live" }).click();
  await expectShown(display, "black");
  await control.keyboard.press("Control+z");
  await control.getByRole("button", { name: "Update live" }).click();
  await expectShown(display, "red");
});

test("closing and reopening the display restores the image and leaves audio alone", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { app, control, display } = running;
  await goLive(control, "Scene green");
  await expectShown(display, "green");
  await display.close();
  await expect(control.getByText("Display closed")).toBeVisible();
  await expect(control.locator(".track-title")).toHaveText("Quiet inn");
  await goLive(control, "Scene blue");
  await expect(control.locator(".track-title")).toHaveText("Ambush");
  await control.getByRole("button", { name: "Open display" }).click();
  await expectShown(await displayPage(app), "blue");
});

test("shortcuts control the game, but not while typing", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { control, display } = running;
  await goLive(control, "Scene red");
  await expect(control.locator(".track-title")).toHaveText("Quiet inn");
  const opacity = () => display.locator(".stage-blackout").evaluate((e) => getComputedStyle(e).opacity);
  await control.keyboard.press("b");
  await expect.poll(opacity).toBe("1");
  await control.keyboard.press("b");
  await expect.poll(opacity).toBe("0");

  // Space must pause, not press the focused scene button again.
  await control.keyboard.press("Space");
  await expect(control.getByRole("button", { name: "Resume" })).toBeVisible();
  await control.keyboard.press("Space");
  await expect(control.getByRole("button", { name: "Pause" })).toBeVisible();

  await control.keyboard.press("1");
  await control.keyboard.press("1");
  await expect(control.getByRole("button", { name: "Stop effects (2)" })).toBeEnabled();
  await control.getByRole("button", { name: /Stop effects/ }).click();
  await expect(control.getByRole("button", { name: "Stop effects", exact: true })).toBeDisabled();

  await control.keyboard.press("Control+f");
  await control.keyboard.type("blue b1");
  await expect(control.getByRole("searchbox")).toHaveValue("blue b1");
  expect(await opacity()).toBe("0");
});

test("warns while no track fits, and resumes when a tag edit makes one fit", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder, (p) => (p.tracks[1]!.tagIds = [])));
  const { control } = running;
  await goLive(control, "Scene blue");
  await expect(control.getByText("no track fits this scene")).toBeVisible();
  await control.getByRole("button", { name: "Audio", exact: true }).click();
  await expect(control.getByText("no track fits this scene")).toBeVisible();
  const input = control.getByRole("group", { name: "Ambush" }).getByRole("combobox");
  await input.fill(" COMBAT ");
  await input.press("Enter");
  await expect(control.getByText("no track fits this scene")).toBeHidden();
  await expect(control.getByRole("button", { name: "Play Ambush now" })).toHaveAttribute("aria-current", "true");
});

test("builds, saves and reopens a project through the interface", async ({ folder }) => {
  running = await launch(folder);
  const { control, display, errors } = running;
  const image = join(folder, "castle.png");
  const song = join(folder, "march.wav");
  await writeFile(image, makePng(640, 200, [90, 90, 90]));
  await writeFile(song, makeWav(5));
  await writeFile(join(folder, "notes.wav"), "not audio");

  await control.getByRole("button", { name: "Create scenes" }).click();
  await control.getByRole("button", { name: "New scene" }).click();
  await control.getByLabel("Scene name").fill("Castle");
  await control.getByLabel("Scene name").press("Enter");
  await answerDialogs({ open: [image] });
  await control.getByRole("button", { name: "Choose image" }).click();
  await control.getByRole("button", { name: /Focal point: 50% across/ }).press("ArrowRight");
  await expect(control.getByRole("button", { name: /Focal point: 52% across/ })).toBeVisible();
  await control.getByLabel("Choose tracks by tag").check();

  await control.getByRole("button", { name: "Audio", exact: true }).click();
  await answerDialogs({ open: [song, join(folder, "notes.wav")] });
  await control.getByRole("button", { name: "Import tracks" }).click();
  await expect(control.getByLabel("Title", { exact: true })).toHaveValue("march");
  await expect(control.getByText(/notes.wav: Not a supported audio file/)).toBeVisible();

  await control.getByRole("button", { name: "Live", exact: true }).click();
  await goLive(control, "Castle");
  await expect(control.locator(".track-title")).toHaveText("march");
  await expect.poll(() => display.locator(".stage-layer img").count()).toBe(1);

  const file = join(folder, "mine.scenes");
  await answerDialogs({ save: file });
  await control.keyboard.press("Control+s");
  await expect(control.getByText(`Saved as ${file}`)).toBeVisible();
  await expect(control.locator(".project-name")).toHaveText("mine");
  expect((await stat(file)).size).toBeGreaterThan(80_000);
  expect(errors).toEqual([]);

  await running.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("control"))!.close();
  });
  await running.app.waitForEvent("close");
  expect(await readdir(join(folder, "user", "working"))).toEqual([]);

  running = await launch(folder, file);
  await goLive(running.control, "Castle");
  await expect.poll(() => running.display.locator(".stage-layer img").count()).toBe(1);
});

test("asks before closing with unsaved changes", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { app, control } = running;
  const requestClose = () =>
    app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("control"))!.close();
    });
  await control.getByRole("button", { name: "Scenes", exact: true }).click();
  await control.getByRole("button", { name: "New scene" }).click();
  await requestClose();
  const dialog = control.getByRole("dialog");
  await expect(dialog).toContainText("Save changes");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await requestClose();
  const closed = app.waitForEvent("close");
  await dialog.getByRole("button", { name: "Save" }).click();
  await closed;
  running = await launch(folder, join(folder, "campaign.scenes"));
  await expect(running.control.getByText("New scene")).toBeVisible();
});

test("recovers unsaved work, the live scene and parameters after a forced exit", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  await goLive(running.control, "Scene red");
  await running.control.getByRole("button", { name: "Night" }).click();
  await running.control.getByRole("button", { name: "Scenes", exact: true }).click();
  await running.control.getByRole("button", { name: "New scene" }).click();
  await running.control.waitForTimeout(2000);
  await kill(running);

  running = await launch(folder);
  const { control, display } = running;
  await expect(control.getByRole("dialog")).toContainText('Recover "Test campaign"?');
  await control.getByRole("button", { name: "Recover" }).click();
  await expectShown(display, "night");
  await expect(control.getByText("New scene")).toBeVisible();
  await expect(control.getByText("(unsaved)")).toBeVisible();
  await expect(control.getByText("All audio is stopped.")).toBeVisible();
  await expect(control.locator(".track-title")).toHaveCount(0);
  await control.getByRole("button", { name: "Stop audio" }).click();
  await expect(control.locator(".track-title")).toHaveText("Quiet inn");
  await control.keyboard.press("Control+s");
  await expect(control.getByText("Project saved.")).toBeVisible();
});

test("streams audible audio through Web Audio, with seeking", async ({ folder }) => {
  const file = await buildProject(folder);
  running = await launch(folder, file);
  const id = idOf(makeWav(30, 440));
  const result = await running.control.evaluate(async (assetId) => {
    const context = new AudioContext();
    const element = new Audio();
    element.crossOrigin = "anonymous";
    element.src = `media://${assetId}/`;
    const analyser = new AnalyserNode(context);
    const silent = new GainNode(context, { gain: 0 });
    new MediaElementAudioSourceNode(context, { mediaElement: element }).connect(analyser).connect(silent).connect(context.destination);
    await element.play();
    element.currentTime = 20;
    await new Promise((resolve) => setTimeout(resolve, 700));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const answer = { peak: Math.max(...samples), position: element.currentTime };
    await context.close();
    return answer;
  }, id);
  // The CORS headers are what keeps this from being silence.
  expect(result.peak).toBeGreaterThan(0.1);
  expect(result.position).toBeGreaterThan(20);
});

test("windows are locked down", async ({ folder }) => {
  running = await launch(folder);
  for (const page of [running.control, running.display]) {
    const result = await page.evaluate(async () => ({
      node: "require" in window || "process" in window,
      remote: await fetch("https://example.com").then(() => "allowed", () => "blocked"),
      bridge: Object.keys(window).filter((k) => ["scenes", "stageApi"].includes(k)),
    }));
    expect(result.node).toBe(false);
    expect(result.remote).toBe("blocked");
    expect(result.bridge).toHaveLength(1);
  }
});
