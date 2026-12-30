import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { buildProject, expect, goLive, kill, launch, test, type RunningApp } from "./app.ts";

const INSTALLER = "Scenes-Setup-99.0.0.exe";

let running: RunningApp;
let hasQuit: boolean;
let server: Server;
let online: boolean;
let requests: string[];
const original = { ...process.env };

test.beforeEach(async ({ folder }) => {
  // Any program that ends by itself can stand in for the installer.
  const installer = await readFile(join(process.env.SystemRoot!, "System32", "whoami.exe"));
  const sha512 = createHash("sha512").update(installer).digest("base64");
  const manifest = `version: 99.0.0
files:
  - url: ${INSTALLER}
    sha512: ${sha512}
    size: ${installer.length}
path: ${INSTALLER}
sha512: ${sha512}
releaseDate: '2026-01-01T00:00:00.000Z'
`;
  hasQuit = false;
  online = true;
  requests = [];
  server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, "http://localhost");
    requests.push(pathname);
    if (online && pathname === "/latest.yml") response.end(manifest);
    else if (online && pathname === `/${INSTALLER}`) response.end(installer);
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = join(folder, "update.yml");
  const { port } = server.address() as AddressInfo;
  await writeFile(config, `provider: generic\nurl: http://127.0.0.1:${port}/\nupdaterCacheDirName: scenes-updates\n`);
  process.env.SCENES_UPDATE_CONFIG = config;
  process.env.LOCALAPPDATA = folder; // Downloads are kept below this folder.
});

test.afterEach(async () => {
  if (!hasQuit) await kill(running);
  process.env.LOCALAPPDATA = original.LOCALAPPDATA;
  delete process.env.SCENES_UPDATE_CONFIG;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** Performs the last click, and waits until the app has started the installer and quit. */
async function expectInstall(lastClick: () => Promise<void>): Promise<void> {
  const { app } = running;
  const log: string[] = [];
  app.on("console", (message) => log.push(message.text()));
  const closed = app.waitForEvent("close");
  await lastClick();
  await closed;
  hasQuit = true;
  expect(log.find((line) => line.startsWith("Executing:"))).toMatch(/Scenes-Setup-99\.0\.0\.exe with args: --updated,\/S,--force-run$/);
  expect(log.filter((line) => /failed|cannot run/i.test(line))).toEqual([]);
}

test("UP-2, UP-3 one button downloads, asks while live, offers to save, and installs", async ({ folder }) => {
  running = await launch(folder, await buildProject(folder));
  const { control } = running;
  const update = control.getByRole("banner").getByRole("button", { name: "Update and restart" });
  await expect(update).toBeVisible();
  expect(requests).not.toContain(`/${INSTALLER}`);

  await goLive(control, "Scene red");
  await update.click();
  const dialog = control.getByRole("dialog");
  await expect(dialog).toContainText("Restart now to update?");
  await dialog.getByRole("button", { name: "Later" }).click();
  await control.getByRole("button", { name: "Scenes", exact: true }).click();
  await control.getByRole("button", { name: "New scene" }).click();

  await control.getByRole("banner").getByRole("button", { name: "Restart to update" }).click();
  await dialog.getByRole("button", { name: "Restart now" }).click();
  await expect(dialog).toContainText("Save changes");
  await expectInstall(() => dialog.getByRole("button", { name: "Save" }).click());
  expect(requests.filter((path) => path === `/${INSTALLER}`)).toHaveLength(1);
  // A clean close leaves nothing to recover.
  expect(await readdir(join(folder, "user", "working"))).toEqual([]);
});

test("UP-1 a failed check is silent at startup, reported on request, and can be turned off", async ({ folder }) => {
  online = false;
  running = await launch(folder);
  let { control } = running;
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await control.getByRole("button", { name: "Settings" }).click();
  const updates = control.getByRole("region", { name: "Updates" });
  const check = updates.getByRole("button", { name: "Check for updates" });
  await expect(check).toBeEnabled();
  await expect(updates.getByRole("status")).toBeEmpty();
  await expect(control.locator(".toast")).toHaveCount(0);
  await check.click();
  await expect(updates.getByRole("status")).toContainText("Could not check for updates");

  await updates.getByRole("checkbox", { name: "Check when Scenes starts" }).uncheck();
  await control.waitForTimeout(1000); // Settings are written after a short delay.
  await kill(running);
  online = true;
  requests = [];
  running = await launch(folder);
  control = running.control;
  await control.getByRole("button", { name: "Settings" }).click();
  await expect(control.getByRole("checkbox", { name: "Check when Scenes starts" })).not.toBeChecked();
  await control.waitForTimeout(1000);
  expect(requests).toEqual([]);
  await control.getByRole("button", { name: "Check for updates" }).click();
  await expect(control.getByRole("status")).toContainText("Version 99.0.0 is available");
});

test("UP-2 a failed download can be tried again", async ({ folder }) => {
  running = await launch(folder);
  const { control } = running;
  const update = control.getByRole("banner").getByRole("button", { name: "Update and restart" });
  await expect(update).toBeVisible();
  online = false;
  await update.click();
  await expect(control.getByText("The update could not be downloaded")).toBeVisible();
  online = true;
  await expectInstall(() => update.click());
});
