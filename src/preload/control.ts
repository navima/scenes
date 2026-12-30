import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { ControlApi, MainEvent } from "../shared/ipc.ts";

const invoke =
  (channel: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(channel, ...args);

const api: ControlApi = {
  startup: invoke("startup"),
  newProject: invoke("newProject"),
  openProject: invoke("openProject"),
  recoverProject: invoke("recoverProject"),
  discardRecovery: invoke("discardRecovery"),
  saveProject: invoke("saveProject"),
  autosave: invoke("autosave"),
  closeApp: invoke("closeApp"),
  checkForUpdates: invoke("checkForUpdates"),
  downloadUpdate: invoke("downloadUpdate"),
  installUpdate: invoke("installUpdate"),
  pickFiles: invoke("pickFiles"),
  importFiles: invoke("importFiles"),
  importImageBytes: invoke("importImageBytes"),
  saveThumbnail: invoke("saveThumbnail"),
  pathForFile: (file) => webUtils.getPathForFile(file),
  updateSettings: invoke("updateSettings"),
  setDisplayOpen: invoke("setDisplayOpen"),
  toggleDisplayFullscreen: invoke("toggleDisplayFullscreen"),
  setDisplayScreen: invoke("setDisplayScreen"),
  sendToDisplay: (command) => ipcRenderer.send("toDisplay", command),
  onEvent: (listener) => {
    const handler = (_event: unknown, payload: MainEvent) => listener(payload);
    ipcRenderer.on("event", handler);
    return () => ipcRenderer.off("event", handler);
  },
};

contextBridge.exposeInMainWorld("scenes", api);
