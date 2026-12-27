import { contextBridge, ipcRenderer } from "electron";
import type { DisplayApi } from "../shared/ipc.ts";

const api: DisplayApi = {
  ready: () => ipcRenderer.send("display:ready"),
  reply: (reply) => ipcRenderer.send("display:reply", reply),
  toggleFullscreen: () => ipcRenderer.send("display:toggleFullscreen"),
  onCommand: (listener) => {
    ipcRenderer.on("command", (_event, command) => listener(command));
  },
};

contextBridge.exposeInMainWorld("stageApi", api);
