import type { AppSettings, Bus } from "../../../shared/ipc.ts";
import { dbToGain, Fader } from "./fader.ts";

const BUSES = ["music", "ambience", "effects"] as const;

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };

/** Buses, master volume, output device and a pool of streaming players (section 5.4). */
export class AudioEngine {
  readonly context: SinkContext = new AudioContext({ latencyHint: "interactive" });
  private readonly master = new GainNode(this.context);
  private readonly stopGate = new Fader(this.context, 1);
  private readonly buses: Record<(typeof BUSES)[number], GainNode>;
  private readonly idle: MediaPlayer[] = [];
  private wantedDevice = "";

  constructor() {
    this.buses = {
      music: new GainNode(this.context),
      ambience: new GainNode(this.context),
      effects: new GainNode(this.context),
    };
    for (const bus of BUSES) this.buses[bus].connect(this.master);
    this.master.connect(this.stopGate.node).connect(this.context.destination);
    this.context.addEventListener("statechange", () => {
      if (this.context.state !== "running" && this.context.state !== "closed") void this.context.resume();
    });
    navigator.mediaDevices?.addEventListener("devicechange", () => void this.setOutputDevice(this.wantedDevice));
  }

  bus(name: (typeof BUSES)[number]): GainNode {
    return this.buses[name];
  }

  setVolumes(volumes: AppSettings["volumes"]): void {
    const apply = (node: GainNode, bus: Bus) => {
      const { level, muted } = volumes[bus];
      // Squaring makes the slider feel even across its range.
      node.gain.setTargetAtTime(muted ? 0 : level ** 2, this.context.currentTime, 0.02);
    };
    apply(this.master, "master");
    for (const bus of BUSES) apply(this.buses[bus], bus);
  }

  setStopped(stopped: boolean, fadeMs: number): void {
    this.stopGate.fadeTo(stopped ? 0 : 1, fadeMs);
  }

  async listOutputDevices(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "audiooutput" && !["default", "communications"].includes(d.deviceId));
  }

  /** Falls back to the system default while the chosen device is unplugged. */
  async setOutputDevice(deviceId: string): Promise<boolean> {
    this.wantedDevice = deviceId;
    try {
      const available = deviceId !== "" && (await this.listOutputDevices()).some((d) => d.deviceId === deviceId);
      await this.context.setSinkId?.(available ? deviceId : "");
      return available || deviceId === "";
    } catch {
      return false;
    }
  }

  acquire(output: AudioNode, url: string, gainDb: number): MediaPlayer {
    const player = this.idle.pop() ?? new MediaPlayer(this);
    player.open(output, url, gainDb);
    return player;
  }

  recycle(player: MediaPlayer): void {
    this.idle.push(player);
  }
}

/**
 * One streaming media element with its fade and trim. Players are pooled, because an element stays
 * bound to its audio node for life and a long session would otherwise create thousands.
 */
export class MediaPlayer {
  readonly fader: Fader;
  onEnded: (() => void) | null = null;
  onError: (() => void) | null = null;
  private readonly engine: AudioEngine;
  private readonly element = new Audio();
  private readonly trim: GainNode;
  private inUse = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Changes with every command, so a slow `play` cannot override a later pause or fade-out. */
  private command = 0;

  constructor(engine: AudioEngine) {
    this.engine = engine;
    this.element.crossOrigin = "anonymous";
    this.element.preload = "auto";
    this.fader = new Fader(engine.context);
    this.trim = new GainNode(engine.context);
    new MediaElementAudioSourceNode(engine.context, { mediaElement: this.element })
      .connect(this.fader.node)
      .connect(this.trim);
    this.element.addEventListener("ended", () => this.inUse && this.onEnded?.());
    this.element.addEventListener("error", () => this.inUse && this.onError?.());
  }

  open(output: AudioNode, url: string, gainDb: number): void {
    this.inUse = true;
    this.fader.set(0);
    this.trim.gain.cancelScheduledValues(0);
    this.trim.gain.value = dbToGain(gainDb);
    this.trim.connect(output);
    this.element.src = url;
  }

  /** Seconds, or NaN until known. */
  get duration(): number {
    return this.element.duration;
  }

  get position(): number {
    return this.element.currentTime;
  }

  setGain(gainDb: number): void {
    this.trim.gain.setTargetAtTime(dbToGain(gainDb), this.engine.context.currentTime, 0.05);
  }

  async play(fadeMs: number): Promise<void> {
    const command = this.begin();
    try {
      await this.element.play();
    } catch {
      return; // Interrupted by a later command, or failed, which the error event reports.
    }
    if (command === this.command) this.fader.fadeTo(1, fadeMs);
  }

  pause(fadeMs: number): void {
    this.begin();
    this.fader.fadeTo(0, fadeMs);
    this.timer = setTimeout(() => this.element.pause(), fadeMs + 20);
  }

  /** Fades out and then releases the player, unless another command arrives first. */
  fadeOut(fadeMs: number, onReleased: () => void): void {
    this.begin();
    this.fader.fadeTo(0, fadeMs);
    this.timer = setTimeout(() => {
      this.release();
      onReleased();
    }, fadeMs + 20);
  }

  rewind(): void {
    this.begin();
    this.element.pause();
    this.element.currentTime = 0;
    this.fader.set(0);
  }

  release(): void {
    if (!this.inUse) return;
    this.begin();
    this.inUse = false;
    this.onEnded = this.onError = null;
    this.element.pause();
    this.element.removeAttribute("src");
    this.element.load();
    this.trim.disconnect();
    this.engine.recycle(this);
  }

  private begin(): number {
    clearTimeout(this.timer);
    return ++this.command;
  }
}
