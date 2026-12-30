import type { OpenedProject, RecoveryInfo } from "../../shared/ipc.ts";
import { forgetThumbnails } from "./media.ts";
import { engine, liveState, onDisplayReady, onDisplayReply, resetLive, startLiveServices, useLive } from "./state/live.ts";
import { getProject, isUnsaved, loadProject, markSaved, useProject } from "./state/project.ts";
import { api, ask, toast, useUi } from "./state/ui.ts";

const AUTOSAVE_MS = 1000;

let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
let lastAutosaveFailed = false;
/** While true, the main process may already have another project open than the one shown here. */
let switching = false;

/** Writes the recovery copy within 2 seconds of a change (section 6.3). */
function scheduleAutosave(): void {
  autosaveTimer ??= setTimeout(() => {
    autosaveTimer = undefined;
    if (switching) return;
    api.autosave(getProject(), liveState(), isUnsaved()).then(
      () => (lastAutosaveFailed = false),
      () => {
        if (!lastAutosaveFailed) toast("The recovery copy could not be written. Save your project soon.", "error");
        lastAutosaveFailed = true;
      },
    );
  }, AUTOSAVE_MS);
}

/** Holds back autosaves, so one project is never written into the recovery folder of another. */
async function whileSwitching<T>(work: () => Promise<T>): Promise<T> {
  switching = true;
  try {
    return await work();
  } finally {
    switching = false;
    scheduleAutosave();
  }
}

function show(opened: OpenedProject): void {
  forgetThumbnails();
  loadProject(opened);
  useUi.setState({ view: "live", selectedSceneId: null });
  resetLive(opened.recovered?.live ?? null);
  if (opened.filePath) rememberFile(opened.filePath);
  if (opened.isEarlierSave) {
    toast("The last save of this file is incomplete, so the save before it was opened.", "error");
  }
  if (opened.issues.length > 0) {
    void ask({
      title: `${opened.issues.length} media ${opened.issues.length === 1 ? "file is" : "files are"} missing or damaged`,
      message: "The rest of the project works normally. Import the same files again to repair them.",
      details: opened.issues.map((i) => `${i.originalName} (${i.problem})`),
      buttons: [{ id: "ok", label: "OK", kind: "primary" }],
    });
  }
}

const rememberFile = (path: string) =>
  useUi.setState(({ recentFiles }) => ({ recentFiles: [path, ...recentFiles.filter((p) => p !== path)].slice(0, 10) }));

/** Text fields commit when they lose focus, so pending text is included. */
function commitPendingText(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

let saving: Promise<boolean> | null = null;

/** Resolves to true when the project was saved. Editing and playback continue meanwhile (SV-3). */
export function save(saveAs = false): Promise<boolean> {
  saving ??= runSave(saveAs).finally(() => (saving = null));
  return saving;
}

async function runSave(saveAs: boolean): Promise<boolean> {
  commitPendingText();
  const snapshot = getProject();
  const wasOpen = useProject.getState().filePath;
  try {
    const result = await api.saveProject(snapshot, saveAs);
    if (!result.ok) {
      await ask({
        title: "The project could not be saved",
        message: result.error,
        buttons: [{ id: "ok", label: "OK", kind: "primary" }],
      });
      return false;
    }
    if (!result.value) return false;
    const { projectName, filePath, damaged } = result.value;
    markSaved(snapshot, projectName, filePath, damaged);
    rememberFile(filePath);
    toast(filePath === wasOpen ? "Project saved." : `Saved as ${filePath}`);
    if (damaged.length > 0) {
      toast(`Damaged media was found: ${damaged.map((d) => d.originalName).join(", ")}. Import it again to repair it.`, "error");
    }
    return true;
  } finally {
    useUi.setState({ saving: null });
  }
}

/** Offers to save. Resolves to false when the GM cancels (SV-5). */
async function settleUnsaved(action: string): Promise<boolean> {
  commitPendingText();
  if (saving) await saving;
  if (!isUnsaved()) return true;
  const answer = await ask({
    title: `Save changes to "${getProject().name}"?`,
    message: `Your changes will be lost if you ${action} without saving.`,
    buttons: [
      { id: "cancel", label: "Cancel" },
      { id: "discard", label: "Discard", kind: "danger" },
      { id: "save", label: "Save", kind: "primary" },
    ],
  });
  if (answer === "save") return save();
  return answer === "discard";
}

export async function newProject(): Promise<void> {
  if (await settleUnsaved("start a new project")) await whileSwitching(async () => show(await api.newProject()));
}

export async function openProject(path?: string): Promise<void> {
  if (!(await settleUnsaved("open another project"))) return;
  const result = await whileSwitching(async () => {
    const opened = await api.openProject(path);
    if (opened.ok && opened.value) show(opened.value);
    return opened;
  });
  if (result.ok) return;
  await ask({
    title: "The project could not be opened",
    message: result.error,
    buttons: [{ id: "ok", label: "OK", kind: "primary" }],
  });
}

let closing = false;

async function closeApp(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    if (!(await settleUnsaved("close"))) return;
    clearTimeout(autosaveTimer);
    await api.closeApp();
  } finally {
    closing = false;
  }
}

async function offerRecovery(recoveries: RecoveryInfo[]): Promise<boolean> {
  for (const info of recoveries) {
    const when = new Date(info.modifiedAt).toLocaleString();
    const answer = await ask({
      title: `Recover "${info.projectName}"?`,
      message: info.unsaved
        ? `Scenes did not close properly. Unsaved work from ${when} can be recovered.`
        : `Scenes did not close properly. The live scene from ${when} can be restored.`,
      buttons: [
        { id: "discard", label: "Discard", kind: "danger" },
        { id: "cancel", label: "Decide later" },
        { id: "recover", label: "Recover", kind: "primary" },
      ],
    });
    if (answer === "discard") {
      await api.discardRecovery(info.id);
    } else if (answer === "recover") {
      const result = await whileSwitching(async () => {
        const opened = await api.recoverProject(info.id);
        if (opened.ok) show(opened.value);
        return opened;
      });
      if (!result.ok) {
        toast(result.error, "error");
        continue;
      }
      if (result.value.recovered?.live?.sceneId) toast("Recovered. Audio is stopped until you turn it back on.");
      if (result.value.recovered?.savefileChanged) {
        await ask({
          title: "The savefile has changed since",
          message: "To avoid overwriting newer work, the recovered project can only be saved under a new name.",
          buttons: [{ id: "ok", label: "OK", kind: "primary" }],
        });
      }
      return true;
    }
  }
  return false;
}

export async function setOutputDevice(outputDeviceId: string): Promise<void> {
  useUi.setState({ outputDeviceId });
  await api.updateSettings({ outputDeviceId });
  if (!(await engine.setOutputDevice(outputDeviceId))) {
    toast("That audio device is not available. Using the system default.", "error");
  }
}

export async function startApp(): Promise<void> {
  startLiveServices();
  api.onEvent((event) => {
    switch (event.type) {
      case "closeRequested":
        return void closeApp();
      case "openRequested":
        return void openProject(event.path);
      case "saveProgress":
        return useUi.setState({ saving: event.fraction });
      case "importProgress":
        return useUi.setState({ importing: event.done < event.total ? { done: event.done, total: event.total } : null });
      case "displayStatus":
        return useLive.setState({ display: event.status });
      case "displayReady":
        return onDisplayReady();
      case "displayReply":
        return onDisplayReply(event.reply);
      case "displayScreenLost":
        return toast("The players' screen was disconnected. The display is now a window on this screen.", "error");
    }
  });
  const { settings, recoveries, display, openPath, version } = await api.startup();
  useUi.setState({
    volumes: settings.volumes,
    outputDeviceId: settings.outputDeviceId,
    recentFiles: settings.recentFiles,
    version,
  });
  useLive.setState({ display });
  engine.setVolumes(settings.volumes);
  if (settings.outputDeviceId) void engine.setOutputDevice(settings.outputDeviceId);
  useProject.subscribe((state, previous) => {
    if (state.project !== previous.project || state.saved !== previous.saved) scheduleAutosave();
  });
  useLive.subscribe((state, previous) => {
    if (state.applied !== previous.applied || state.active !== previous.active || state.blackout !== previous.blackout) {
      scheduleAutosave();
    }
  });
  const recovered = await offerRecovery(recoveries);
  if (openPath && !recovered) await openProject(openPath);
}
