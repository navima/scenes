import { join } from "node:path";
import { BrowserWindow, powerSaveBlocker, screen, type Display, type WebPreferences } from "electron";
import type { Bounds, DisplayStatus, MainEvent, StageCommand } from "../shared/ipc.ts";
import type { SettingsStore } from "./settings.ts";

const preload = (name: string): WebPreferences => ({
  preload: join(import.meta.dirname, `../preload/${name}.cjs`),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  backgroundThrottling: false,
  autoplayPolicy: "no-user-gesture-required",
  spellcheck: false,
});

function pageUrl(name: string): string {
  const dev = process.env.ELECTRON_RENDERER_URL;
  return dev ? `${dev}/${name}.html` : `app://scenes/${name}.html`;
}

function onSomeScreen(bounds: Bounds | null): Bounds | null {
  if (!bounds) return null;
  const visible = screen.getAllDisplays().some(({ workArea: a }) => {
    const width = Math.min(bounds.x + bounds.width, a.x + a.width) - Math.max(bounds.x, a.x);
    const height = Math.min(bounds.y + bounds.height, a.y + a.height) - Math.max(bounds.y, a.y);
    return width > 100 && height > 100;
  });
  return visible ? bounds : null;
}

function lockDown(window: BrowserWindow): void {
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
}

export class Windows {
  control!: BrowserWindow;
  display: BrowserWindow | null = null;
  allowClose = false;
  private displayScreen: number | null = null;
  private leftScreen: { id: number; at: number } | null = null;
  private sleepBlocker: number | null = null;
  private readonly settings: SettingsStore;

  constructor(settings: SettingsStore) {
    this.settings = settings;
    screen.on("display-removed", (_event, removed) => this.onScreenRemoved(removed));
    screen.on("display-added", () => this.sendStatus());
    screen.on("display-metrics-changed", () => this.sendStatus());
  }

  openControl(): void {
    const { controlBounds, controlMaximised } = this.settings.current;
    this.control = new BrowserWindow({
      width: 1360,
      height: 860,
      ...onSomeScreen(controlBounds),
      minWidth: 960,
      minHeight: 640,
      show: false,
      title: "Scenes",
      backgroundColor: "#16181d",
      autoHideMenuBar: true,
      webPreferences: preload("control"),
    });
    lockDown(this.control);
    if (controlMaximised) this.control.maximize();
    this.control.once("ready-to-show", () => this.control.show());
    this.control.on("close", (event) => {
      this.settings.update({
        controlBounds: this.control.getNormalBounds(),
        controlMaximised: this.control.isMaximized(),
      });
      if (this.allowClose) return;
      event.preventDefault();
      this.send({ type: "closeRequested" });
    });
    void this.control.loadURL(pageUrl("control"));
  }

  send(event: MainEvent): void {
    if (this.control && !this.control.isDestroyed()) this.control.webContents.send("event", event);
  }

  sendToDisplay(command: StageCommand): void {
    this.display?.webContents.send("command", command);
  }

  /** The chosen screen if it is connected, else one without the control window, else the only one. */
  private targetScreen(): Display {
    const all = screen.getAllDisplays();
    const chosen = all.find((d) => d.id === this.settings.current.displayScreenId);
    const controlScreen = this.controlScreen();
    return chosen ?? all.find((d) => d.id !== controlScreen.id) ?? controlScreen;
  }

  private controlScreen(): Display {
    return screen.getDisplayMatching(this.control.getBounds());
  }

  openDisplay(): void {
    if (this.display) {
      this.display.show();
      return;
    }
    const target = this.targetScreen();
    const saved = onSomeScreen(this.settings.current.displayBounds);
    const onTarget = saved && screen.getDisplayMatching(saved).id === target.id;
    const window = new BrowserWindow({
      ...(onTarget ? saved : centredOn(target)),
      minWidth: 320,
      minHeight: 180,
      show: false,
      title: "Display",
      backgroundColor: "#000000",
      autoHideMenuBar: true,
      webPreferences: preload("display"),
    });
    this.display = window;
    this.displayScreen = target.id;
    window.removeMenu();
    lockDown(window);
    window.on("page-title-updated", (event) => event.preventDefault());
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.isAutoRepeat) return;
      if (input.key === "F11") {
        event.preventDefault();
        this.toggleFullscreen();
      } else if (input.key === "Escape" && window.isFullScreen()) {
        event.preventDefault();
        this.setFullscreen(false);
      }
    });
    window.once("ready-to-show", () => {
      window.showInactive();
      // Never start by covering the control window.
      if (this.settings.current.displayFullscreen && target.id !== this.controlScreen().id) this.setFullscreen(true);
      else this.control.moveTop();
    });
    for (const event of ["enter-full-screen", "leave-full-screen", "resized", "moved"] as const) {
      window.on(event as "moved", () => {
        this.noteScreen(screen.getDisplayMatching(window.getBounds()).id);
        if (!window.isFullScreen()) this.settings.update({ displayBounds: window.getNormalBounds() });
        this.sendStatus();
      });
    }
    window.on("resize", () => this.sendStatus());
    window.on("closed", () => {
      this.display = null;
      this.displayScreen = null;
      if (this.sleepBlocker !== null) powerSaveBlocker.stop(this.sleepBlocker);
      this.sleepBlocker = null;
      if (!this.allowClose) this.settings.update({ displayOpen: false });
      this.sendStatus();
    });
    window.webContents.on("render-process-gone", () => {
      if (!window.isDestroyed()) window.reload();
    });
    this.sleepBlocker = powerSaveBlocker.start("prevent-display-sleep");
    this.settings.update({ displayOpen: true });
    void window.loadURL(pageUrl("display"));
    this.sendStatus();
  }

  closeDisplay(): void {
    this.display?.close();
  }

  toggleFullscreen(): void {
    if (!this.display) this.openDisplay();
    else this.setFullscreen(!this.display.isFullScreen());
  }

  setFullscreen(on: boolean): void {
    const window = this.display;
    if (!window) return;
    this.settings.update({ displayFullscreen: on });
    if (on) {
      const target = this.targetScreen();
      if (screen.getDisplayMatching(window.getBounds()).id !== target.id) window.setBounds(centredOn(target));
      window.setFullScreen(true);
      // On a single screen, keyboard focus must follow so Esc works.
      if (target.id === this.controlScreen().id) window.focus();
    } else {
      window.setFullScreen(false);
      this.control.focus();
    }
  }

  setDisplayScreen(screenId: number): void {
    this.settings.update({ displayScreenId: screenId });
    const window = this.display;
    if (window) {
      const target = this.targetScreen();
      const wasFullscreen = window.isFullScreen();
      const move = () => {
        window.setBounds(centredOn(target));
        if (wasFullscreen) window.setFullScreen(true);
      };
      if (wasFullscreen) {
        window.once("leave-full-screen", move);
        window.setFullScreen(false);
      } else move();
    }
    this.sendStatus();
  }

  private noteScreen(id: number): void {
    if (id === this.displayScreen) return;
    if (this.displayScreen !== null) this.leftScreen = { id: this.displayScreen, at: Date.now() };
    this.displayScreen = id;
  }

  private onScreenRemoved(removed: Display): void {
    const window = this.display;
    // Windows may move the window to another screen just before reporting that its screen is gone.
    const justLeft = this.leftScreen?.id === removed.id && Date.now() - this.leftScreen.at < 3000;
    if (window && (this.displayScreen === removed.id || justLeft)) {
      this.leftScreen = null;
      const settle = () => {
        if (window.isDestroyed()) return;
        window.setBounds(centredOn(screen.getPrimaryDisplay()));
        this.control.moveTop();
        this.control.focus();
        this.sendStatus();
      };
      if (window.isFullScreen()) {
        window.once("leave-full-screen", settle);
        window.setFullScreen(false);
      }
      settle();
      this.send({ type: "displayScreenLost" });
    }
    this.sendStatus();
  }

  status(): DisplayStatus {
    const controlScreen = this.controlScreen().id;
    const primary = screen.getPrimaryDisplay().id;
    const [width, height] = this.display?.getContentSize() ?? [16, 9];
    return {
      open: this.display !== null,
      fullscreen: this.display?.isFullScreen() ?? false,
      aspectRatio: width && height ? width / height : 16 / 9,
      screenId: this.targetScreen().id,
      screens: screen.getAllDisplays().map((d, i) => ({
        id: d.id,
        label: `${i + 1}: ${d.label || "Screen"} (${d.size.width} x ${d.size.height})`,
        isPrimary: d.id === primary,
        hasControl: d.id === controlScreen,
      })),
    };
  }

  private sendStatus(): void {
    if (this.control && !this.control.isDestroyed()) this.send({ type: "displayStatus", status: this.status() });
  }
}

function centredOn({ workArea: a }: Display): Bounds {
  const width = Math.round(Math.min(960, a.width * 0.7));
  const height = Math.round((width * 9) / 16);
  return {
    x: Math.round(a.x + (a.width - width) / 2),
    y: Math.round(a.y + (a.height - height) / 2),
    width,
    height,
  };
}
