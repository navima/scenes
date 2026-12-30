import { readFile, rename, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { AppSettings } from "../shared/ipc.ts";

const bus = z.object({ level: z.number().min(0).max(1), muted: z.boolean() });
const bounds = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});

const DEFAULTS: AppSettings = {
  volumes: {
    master: { level: 0.8, muted: false },
    audio: { level: 0.8, muted: false },
    effects: { level: 0.8, muted: false },
  },
  outputDeviceId: "",
  displayScreenId: null,
  displayFullscreen: false,
  displayOpen: true,
  displayBounds: null,
  controlBounds: null,
  controlMaximised: false,
  recentFiles: [],
  checkForUpdates: true,
};

/** Settings written before the music bus was renamed keep their volume. */
function renameMusicBus(volumes: unknown) {
  if (typeof volumes !== "object" || volumes === null || !("music" in volumes)) return volumes;
  return { ...volumes, audio: volumes.music };
}

export const settingsSchema = z.object({
  volumes: z.preprocess(renameMusicBus, z.object({ master: bus, audio: bus, effects: bus })).catch(DEFAULTS.volumes),
  outputDeviceId: z.string().catch(DEFAULTS.outputDeviceId),
  displayScreenId: z.number().nullable().catch(DEFAULTS.displayScreenId),
  displayFullscreen: z.boolean().catch(DEFAULTS.displayFullscreen),
  displayOpen: z.boolean().catch(DEFAULTS.displayOpen),
  displayBounds: bounds.nullable().catch(DEFAULTS.displayBounds),
  controlBounds: bounds.nullable().catch(DEFAULTS.controlBounds),
  controlMaximised: z.boolean().catch(DEFAULTS.controlMaximised),
  recentFiles: z.array(z.string()).max(20).catch(DEFAULTS.recentFiles),
  checkForUpdates: z.boolean().catch(DEFAULTS.checkForUpdates),
});

/** Settings that belong to this computer rather than to a project. */
export class SettingsStore {
  current: AppSettings = DEFAULTS;
  private readonly path: string;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      this.current = settingsSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch {
      this.current = DEFAULTS;
    }
  }

  update(patch: Partial<AppSettings>): void {
    this.current = settingsSchema.parse({ ...this.current, ...patch });
    this.timer ??= setTimeout(() => void this.flush(), 500);
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.writing = this.writing
      .then(async () => {
        await writeFile(`${this.path}.tmp`, JSON.stringify(this.current, null, 2));
        await rename(`${this.path}.tmp`, this.path);
      })
      .catch((error) => console.error("Could not write settings", error));
    return this.writing;
  }
}
