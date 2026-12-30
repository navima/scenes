import { app } from "electron";
import { NsisUpdater } from "electron-updater";
import type { UpdateStatus } from "../shared/ipc.ts";

/** Finds, downloads and installs new versions (section 3.10). Nothing is downloaded or installed unasked. */
export class Updater {
  status: UpdateStatus = { state: "unsupported" };
  private readonly updater: NsisUpdater | null = null;
  private readonly onStatus: (status: UpdateStatus) => void;
  private installing = false;

  constructor(onStatus: (status: UpdateStatus) => void) {
    this.onStatus = onStatus;
    // Lets tests use a local server. An installed app always uses the address it was built with.
    const testConfig = app.isPackaged ? undefined : process.env.SCENES_UPDATE_CONFIG;
    if (!app.isPackaged && !testConfig) return;

    const updater = new NsisUpdater();
    if (testConfig) {
      updater.forceDevUpdateConfig = true;
      updater.updateConfigPath = testConfig;
    }
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.on("download-progress", ({ percent }) => {
      if (this.status.state === "downloading") this.set({ ...this.status, fraction: percent / 100 });
    });
    updater.on("error", (error) => {
      console.error("Update failed", error);
      // The project is already closed by now, so start again rather than leave a dead window.
      if (this.installing) {
        app.relaunch();
        app.quit();
      }
    });
    this.updater = updater;
    this.status = { state: "idle" };
  }

  /** A failed automatic check stays silent, because the app must work offline. */
  async check(automatic: boolean): Promise<void> {
    if (!this.updater || ["checking", "downloading", "ready"].includes(this.status.state)) return;
    this.set({ state: "checking" });
    try {
      const result = await this.updater.checkForUpdates();
      if (result?.isUpdateAvailable) {
        this.set({ state: "available", version: result.updateInfo.version, downloadFailed: false });
      } else this.set({ state: "current" });
    } catch {
      this.set({ state: automatic ? "idle" : "failed" });
    }
  }

  /** Resolves to true once the update is ready to install. The download is verified against its checksum. */
  async download(): Promise<boolean> {
    if (!this.updater || this.status.state !== "available") return this.status.state === "ready";
    const { version } = this.status;
    this.set({ state: "downloading", version, fraction: 0 });
    try {
      await this.updater.downloadUpdate();
      this.set({ state: "ready", version });
      return true;
    } catch {
      this.set({ state: "available", version, downloadFailed: true });
      return false;
    }
  }

  /** Quits, installs without questions into the same folder, and starts the new version. */
  install(): void {
    this.installing = true;
    this.updater?.quitAndInstall(true, true);
  }

  private set(status: UpdateStatus): void {
    this.status = status;
    this.onStatus(status);
  }
}
