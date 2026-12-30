import { create } from "zustand";
import type { AppSettings, Bus, ControlApi, UpdateStatus } from "../../../shared/ipc.ts";
import { newId, type Id } from "../../../shared/model.ts";

declare global {
  interface Window {
    scenes: ControlApi;
  }
}

export const api = window.scenes;

export type View = "live" | "scenes" | "audio" | "effects" | "settings";

export interface DialogOptions {
  title: string;
  message?: string;
  /** Shown as a scrollable list, for example the places where a tag is used. */
  details?: string[];
  buttons: { id: string; label: string; kind?: "primary" | "danger" }[];
}

interface UiState {
  view: View;
  selectedSceneId: Id | null;
  toasts: { id: string; kind: "info" | "error"; text: string }[];
  dialog: (DialogOptions & { resolve: (button: string) => void }) | null;
  recentFiles: string[];
  saving: number | null;
  importing: { done: number; total: number } | null;
  /** Share of the work done, from 0 to 1, while normalizing. */
  normalising: number | null;
  searchRequest: number;
  volumes: AppSettings["volumes"];
  outputDeviceId: string;
  version: string;
  update: UpdateStatus;
  checkForUpdates: boolean;
}

const bus = { level: 0.8, muted: false };

export const useUi = create<UiState>(() => ({
  view: "live",
  selectedSceneId: null,
  toasts: [],
  dialog: null,
  recentFiles: [],
  saving: null,
  importing: null,
  normalising: null,
  searchRequest: 0,
  volumes: { master: bus, audio: bus, effects: bus },
  outputDeviceId: "",
  version: "",
  update: { state: "unsupported" },
  checkForUpdates: true,
}));

export function toast(text: string, kind: "info" | "error" = "info"): void {
  const id = newId();
  useUi.setState(({ toasts }) => ({ toasts: [...toasts.slice(-4), { id, kind, text }] }));
  setTimeout(() => dismissToast(id), kind === "error" ? 15_000 : 5000);
}

export const dismissToast = (id: string) =>
  useUi.setState(({ toasts }) => ({ toasts: toasts.filter((t) => t.id !== id) }));

let dialogs: Promise<unknown> = Promise.resolve();

/** Resolves to the pressed button's ID, or "cancel" when dismissed. Dialogs queue up. */
export function ask(options: DialogOptions): Promise<string> {
  const answer = dialogs.then(
    () =>
      new Promise<string>((resolve) =>
        useUi.setState({
          dialog: {
            ...options,
            resolve: (button) => {
              useUi.setState({ dialog: null });
              resolve(button);
            },
          },
        }),
      ),
  );
  dialogs = answer;
  return answer;
}

export async function confirm(options: Omit<DialogOptions, "buttons"> & { action: string }): Promise<boolean> {
  const { action, ...rest } = options;
  const answer = await ask({
    ...rest,
    buttons: [
      { id: "cancel", label: "Cancel" },
      { id: "ok", label: action, kind: "danger" },
    ],
  });
  return answer === "ok";
}

export function setVolume(name: Bus, patch: Partial<{ level: number; muted: boolean }>): void {
  const volumes = { ...useUi.getState().volumes };
  volumes[name] = { ...volumes[name], ...patch };
  useUi.setState({ volumes });
  void api.updateSettings({ volumes });
}

export function editScene(sceneId: Id): void {
  useUi.setState({ view: "scenes", selectedSceneId: sceneId });
}
