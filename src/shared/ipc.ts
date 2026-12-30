import type { Asset, Fit, Id, LiveState, Project } from "./model.ts";

export type Bus = "master" | "audio" | "effects";

export interface AppSettings {
  volumes: Record<Bus, { level: number; muted: boolean }>;
  outputDeviceId: string;
  /** Null means "choose automatically": the first screen without the control window. */
  displayScreenId: number | null;
  displayFullscreen: boolean;
  displayOpen: boolean;
  displayBounds: Bounds | null;
  controlBounds: Bounds | null;
  controlMaximised: boolean;
  recentFiles: string[];
  /** Whether to look for a new version at startup (UP-1). */
  checkForUpdates: boolean;
}

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MediaIssue {
  assetId: Id;
  originalName: string;
  problem: "missing" | "damaged";
}

export interface OpenedProject {
  project: Project;
  filePath: string | null;
  issues: MediaIssue[];
  /** The last save in the file was incomplete, so the one before it was opened. */
  isEarlierSave: boolean;
  /** Present when the project was recovered after a crash. */
  recovered: { live: LiveState | null; savefileChanged: boolean; unsaved: boolean } | null;
}

export interface RecoveryInfo {
  id: string;
  projectName: string;
  filePath: string | null;
  modifiedAt: number;
  unsaved: boolean;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SaveOutcome {
  filePath: string;
  projectName: string;
  saveId: Id;
  /** Media whose content no longer matches its checksum, found while copying. */
  damaged: MediaIssue[];
}

export interface ImportedFile {
  asset: Asset;
  /** File name without its extension. */
  baseName: string;
  audio: { title?: string; artist?: string; durationMs: number } | null;
}

export type ImportResult =
  | { ok: true; file: ImportedFile }
  | { ok: false; fileName: string; error: string };

export interface ScreenInfo {
  id: number;
  label: string;
  isPrimary: boolean;
  hasControl: boolean;
}

export interface DisplayStatus {
  open: boolean;
  fullscreen: boolean;
  aspectRatio: number;
  screenId: number | null;
  screens: ScreenInfo[];
}

export interface StageImage {
  assetId: Id;
  fit: Fit;
  focal: { x: number; y: number };
}

/** Everything the display window may be told. It never receives project data. */
export type StageCommand =
  | { type: "prepare"; seq: number; image: StageImage | null }
  | { type: "start"; seq: number; fadeMs: number }
  | { type: "blackout"; on: boolean; fadeMs: number }
  | { type: "preload"; assetIds: Id[] }
  | { type: "clearCache" };

export type StageReply = { type: "ready"; seq: number; ok: boolean };

export type UpdateStatus =
  /** Not an installed copy, for example during development. */
  | { state: "unsupported" }
  | { state: "idle" }
  | { state: "checking" }
  | { state: "current" }
  | { state: "failed" }
  | { state: "available"; version: string; downloadFailed: boolean }
  | { state: "downloading"; version: string; fraction: number }
  | { state: "ready"; version: string };

export type MainEvent =
  | { type: "closeRequested" }
  | { type: "openRequested"; path: string }
  | { type: "saveProgress"; fraction: number }
  | { type: "importProgress"; done: number; total: number }
  | { type: "displayStatus"; status: DisplayStatus }
  | { type: "displayReady" }
  | { type: "displayReply"; reply: StageReply }
  | { type: "displayScreenLost" }
  | { type: "updateStatus"; status: UpdateStatus };

export interface ControlApi {
  startup(): Promise<{
    settings: AppSettings;
    recoveries: RecoveryInfo[];
    display: DisplayStatus;
    openPath: string | null;
    version: string;
    update: UpdateStatus;
  }>;
  newProject(): Promise<OpenedProject>;
  /** Without a path the user picks a file. Resolves to null when cancelled. */
  openProject(path?: string): Promise<Result<OpenedProject | null>>;
  recoverProject(id: string): Promise<Result<OpenedProject>>;
  discardRecovery(id: string): Promise<void>;
  saveProject(project: Project, saveAs: boolean): Promise<Result<SaveOutcome | null>>;
  autosave(project: Project, live: LiveState, unsaved: boolean): Promise<void>;
  closeApp(): Promise<void>;
  checkForUpdates(): Promise<void>;
  /** Resolves to true once the update is ready to install. */
  downloadUpdate(): Promise<boolean>;
  /** Closes the app without asking, installs the downloaded update and starts it. */
  installUpdate(): Promise<void>;
  pickFiles(kind: "image" | "audio", multiple: boolean): Promise<string[]>;
  importFiles(paths: string[], kind: "image" | "audio"): Promise<ImportResult[]>;
  importImageBytes(bytes: Uint8Array, originalName: string): Promise<ImportResult>;
  saveThumbnail(assetId: Id, bytes: Uint8Array): Promise<void>;
  pathForFile(file: File): string;
  updateSettings(patch: Partial<AppSettings>): Promise<void>;
  setDisplayOpen(open: boolean): Promise<void>;
  toggleDisplayFullscreen(): Promise<void>;
  setDisplayScreen(screenId: number): Promise<void>;
  sendToDisplay(command: StageCommand): void;
  onEvent(listener: (event: MainEvent) => void): () => void;
}

export interface DisplayApi {
  ready(): void;
  reply(reply: StageReply): void;
  toggleFullscreen(): void;
  onCommand(listener: (command: StageCommand) => void): void;
}

export const mediaUrl = (assetId: Id): string => `media://${assetId}/`;
export const thumbUrl = (assetId: Id): string => `media://${assetId}/thumb`;
