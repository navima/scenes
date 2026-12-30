import { readFile } from "node:fs/promises";
import { basename, extname, join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session as electronSession } from "electron";
import { z } from "zod";
import type { AppSettings, OpenedProject, Result, SaveOutcome, StageCommand, StageReply } from "../shared/ipc.ts";
import { createProject, liveStateSchema, projectSchema, SAVEFILE_EXTENSION } from "../shared/model.ts";
import { importBytes, importFile } from "./importer.ts";
import { handleMediaRequest } from "./media.ts";
import { UserError } from "./savefile/manifest.ts";
import { ProjectSession } from "./session.ts";
import { SettingsStore, settingsSchema } from "./settings.ts";
import { Updater } from "./updater.ts";
import { Windows } from "./windows.ts";

if (process.env.SCENES_USER_DATA) app.setPath("userData", process.env.SCENES_USER_DATA);

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  {
    scheme: "media",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' media: blob: data:",
  "media-src media:",
  "connect-src media:",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** A crash sooner than this would probably repeat, so restarting could loop forever. */
const MIN_UPTIME_FOR_RESTART_MS = 15_000;

const openPathFrom = (argv: string[]) =>
  argv.slice(1).find((arg) => extname(arg).toLowerCase() === `.${SAVEFILE_EXTENSION}`) ?? null;

if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(start);

async function start(): Promise<void> {
  const workRoot = join(app.getPath("userData"), "working");
  const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"));
  await settings.load();
  const windows = new Windows(settings);
  const updater = new Updater((status) => windows.send({ type: "updateStatus", status }));
  // Listing also removes leftover folders, so it must run before this session gets its own.
  const recoveries = await ProjectSession.listRecoveries(workRoot);
  let session: ProjectSession = await ProjectSession.createEmpty(workRoot);

  Menu.setApplicationMenu(null);
  serveAppFiles();
  protocol.handle("media", (request) => handleMediaRequest(request, session));

  // Listing output devices with names needs the "media" check to pass; capture requests stay denied.
  electronSession.defaultSession.setPermissionCheckHandler((_contents, permission) =>
    ["media", "speaker-selection"].includes(permission),
  );
  electronSession.defaultSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback((permission as string) === "speaker-selection"),
  );

  const fromControl = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    event.sender === windows.control.webContents;
  const handle = <A extends unknown[], R>(channel: string, listener: (...args: A) => R) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromControl(event)) throw new Error("Not allowed");
      return listener(...(args as A));
    });

  const attempt = async <T>(work: () => Promise<T>): Promise<Result<T>> => {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      if (!(error instanceof UserError)) console.error(error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const replaceSession = async (next: ProjectSession) => {
    const previous = session;
    session = next;
    await previous.close();
  };
  const remember = (path: string) =>
    settings.update({ recentFiles: [path, ...settings.current.recentFiles.filter((p) => p !== path)].slice(0, 10) });

  let openPath = openPathFrom(process.argv);

  handle("startup", () => {
    if (settings.current.checkForUpdates) void updater.check(true);
    const result = {
      settings: settings.current,
      recoveries,
      display: windows.status(),
      openPath,
      version: app.getVersion(),
      update: updater.status,
    };
    openPath = null;
    return result;
  });

  handle("newProject", async (): Promise<OpenedProject> => {
    await replaceSession(await ProjectSession.createEmpty(workRoot));
    return { project: createProject(), filePath: null, issues: [], isEarlierSave: false, recovered: null };
  });

  handle("openProject", (path: unknown) =>
    attempt(async (): Promise<OpenedProject | null> => {
      let chosen = z.string().optional().parse(path);
      if (!chosen) {
        const picked = await dialog.showOpenDialog(windows.control, {
          properties: ["openFile"],
          filters: [{ name: "Scenes project", extensions: [SAVEFILE_EXTENSION] }],
        });
        if (picked.canceled || !picked.filePaths[0]) return null;
        chosen = picked.filePaths[0];
      }
      const opened = await ProjectSession.open(workRoot, chosen);
      await replaceSession(opened.session);
      remember(chosen);
      return { project: opened.project, filePath: chosen, issues: opened.issues, isEarlierSave: opened.session.openedEarlierSave, recovered: null };
    }),
  );

  handle("recoverProject", (id: unknown) =>
    attempt(async (): Promise<OpenedProject> => {
      const result = await ProjectSession.recover(workRoot, z.string().parse(id));
      await replaceSession(result.session);
      const { project, issues, live, savefileChanged, unsaved } = result;
      const recovered = { live, savefileChanged, unsaved };
      // The recovered project is newer than either save in the file, so there is nothing to warn about.
      return { project, filePath: result.session.filePath, issues, isEarlierSave: false, recovered };
    }),
  );
  handle("discardRecovery", (id: unknown) => ProjectSession.discardRecovery(workRoot, z.string().parse(id)));

  handle("saveProject", (rawProject: unknown, saveAs: unknown) =>
    attempt(async (): Promise<SaveOutcome | null> => {
      const saving = session;
      const project = projectSchema.parse(rawProject);
      let target = saving.canSaveInPlace && saveAs !== true ? saving.filePath : null;
      if (!target) {
        const picked = await dialog.showSaveDialog(windows.control, {
          defaultPath: saving.filePath ?? `${project.name.replace(/[<>:"/\\|?*]/g, "_").trim() || "Untitled"}.${SAVEFILE_EXTENSION}`,
          filters: [{ name: "Scenes project", extensions: [SAVEFILE_EXTENSION] }],
        });
        if (picked.canceled || !picked.filePath) return null;
        target = picked.filePath;
        if (project.name === "Untitled") project.name = basename(target, extname(target));
      }
      const { saveId, damaged } = await saving.save(
        project,
        target,
        (fraction) => windows.send({ type: "saveProgress", fraction }),
        // "Save as" always leaves out deleted media, even under the same name.
        { rewrite: saveAs === true },
      );
      remember(target);
      return { filePath: target, projectName: project.name, saveId, damaged };
    }),
  );

  handle("autosave", (project: unknown, live: unknown, unsaved: unknown) =>
    session.autosave(projectSchema.parse(project), liveStateSchema.parse(live), unsaved === true),
  );

  const prepareToQuit = async () => {
    windows.allowClose = true;
    settings.update({ displayOpen: windows.display !== null });
    await session.close();
  };
  handle("closeApp", async () => {
    await prepareToQuit();
    app.quit();
  });

  handle("checkForUpdates", () => updater.check(false));
  handle("downloadUpdate", () => updater.download());
  handle("installUpdate", async () => {
    if (updater.status.state !== "ready") throw new Error("No update is ready");
    await prepareToQuit();
    // The installer may end this process before it has quit by itself.
    await settings.flush();
    updater.install();
  });

  const kindSchema = z.enum(["image", "audio"]);
  handle("pickFiles", async (rawKind: unknown, multiple: unknown) => {
    const kind = kindSchema.parse(rawKind);
    const picked = await dialog.showOpenDialog(windows.control, {
      properties: multiple === true ? ["openFile", "multiSelections"] : ["openFile"],
      filters: [
        kind === "image"
          ? { name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "avif"] }
          : { name: "Audio", extensions: ["mp3", "ogg", "oga", "opus", "flac", "wav", "m4a", "mp4", "aac"] },
      ],
    });
    return picked.filePaths;
  });
  handle("importFiles", async (rawPaths: unknown, rawKind: unknown) => {
    const paths = z.array(z.string()).parse(rawPaths);
    const kind = kindSchema.parse(rawKind);
    const importing = session;
    const results = [];
    for (const [i, path] of paths.entries()) {
      windows.send({ type: "importProgress", done: i, total: paths.length });
      results.push(await importFile(importing, path, kind));
    }
    windows.send({ type: "importProgress", done: paths.length, total: paths.length });
    return results;
  });
  handle("importImageBytes", (bytes: unknown, name: unknown) =>
    importBytes(session, z.instanceof(Uint8Array).parse(bytes), z.string().parse(name)),
  );
  handle("saveThumbnail", (id: unknown, bytes: unknown) =>
    session.saveThumbnail(z.string().regex(/^[0-9a-f]{64}$/).parse(id), z.instanceof(Uint8Array).parse(bytes)),
  );

  handle("updateSettings", (patch: unknown) => {
    const parsed = settingsSchema.pick({ volumes: true, outputDeviceId: true, checkForUpdates: true }).partial().parse(patch);
    settings.update(parsed as Partial<AppSettings>);
  });

  handle("setDisplayOpen", (open: unknown) => (open === true ? windows.openDisplay() : windows.closeDisplay()));
  handle("toggleDisplayFullscreen", () => windows.toggleFullscreen());
  handle("setDisplayScreen", (id: unknown) => windows.setDisplayScreen(z.number().parse(id)));

  ipcMain.on("toDisplay", (event, command: StageCommand) => {
    if (fromControl(event)) windows.sendToDisplay(command);
  });
  const fromDisplay = (event: Electron.IpcMainEvent) => event.sender === windows.display?.webContents;
  ipcMain.on("display:ready", (event) => {
    if (fromDisplay(event)) windows.send({ type: "displayReady" });
  });
  ipcMain.on("display:reply", (event, reply: StageReply) => {
    if (fromDisplay(event)) windows.send({ type: "displayReply", reply });
  });
  ipcMain.on("display:toggleFullscreen", (event) => {
    if (fromDisplay(event)) windows.toggleFullscreen();
  });

  app.on("second-instance", (_event, argv) => {
    if (windows.control.isMinimized()) windows.control.restore();
    windows.control.focus();
    const path = openPathFrom(argv);
    if (path) windows.send({ type: "openRequested", path });
  });
  app.on("window-all-closed", () => app.quit());
  app.on("will-quit", (event) => {
    event.preventDefault();
    void settings.flush().finally(() => app.exit());
  });

  const startedAt = Date.now();
  let sessionEnding = false;
  windows.openControl();
  windows.control.on("session-end", () => (sessionEnding = true));
  windows.control.on("closed", () => {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  });
  windows.control.webContents.on("render-process-gone", (_event, details) => {
    if (windows.allowClose || sessionEnding || details.reason === "clean-exit") return;
    // The working folder holds the latest state, so a restart leads straight to recovery.
    if (Date.now() - startedAt > MIN_UPTIME_FOR_RESTART_MS) app.relaunch();
    else dialog.showErrorBox("Scenes could not start", `The control window stopped working (${details.reason}).`);
    app.exit(1);
  });
  if (settings.current.displayOpen) windows.control.once("show", () => windows.openDisplay());
}

function serveAppFiles(): void {
  const root = join(import.meta.dirname, "../renderer");
  const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  protocol.handle("app", async (request) => {
    const path = normalize(join(root, decodeURIComponent(new URL(request.url).pathname)));
    if (!path.startsWith(root + sep)) return new Response(null, { status: 404 });
    const type = types[extname(path)];
    if (!type) return net.fetch(pathToFileURL(path).toString());
    try {
      return new Response(new Uint8Array(await readFile(path)), {
        headers: { "Content-Type": `${type}; charset=utf-8`, "Content-Security-Policy": CONTENT_SECURITY_POLICY },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}
