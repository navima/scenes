import { mediaUrl } from "../../../shared/ipc.ts";
import type { AmbienceRef, Id } from "../../../shared/model.ts";
import type { AudioEngine, MediaPlayer } from "./engine.ts";
import { Fader } from "./fader.ts";

const TICK_MS = 50;
const MAX_OVERLAP_S = 1.5;

/** A seamless loop: the end of one player overlaps the start of the other, hiding MP3 padding (AU-2). */
class LoopVoice {
  private readonly fader: Fader;
  private readonly players: [MediaPlayer, MediaPlayer];
  private readonly ticker: ReturnType<typeof setInterval>;
  private active: 0 | 1 = 0;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;
  private rewindTimer: ReturnType<typeof setTimeout> | undefined;
  private paused = false;

  constructor(engine: AudioEngine, assetId: Id, gainDb: number, onError: () => void) {
    this.fader = new Fader(engine.context);
    this.fader.node.connect(engine.bus("ambience"));
    const create = () => engine.acquire(this.fader.node, mediaUrl(assetId), gainDb);
    this.players = [create(), create()];
    for (const [i, player] of this.players.entries()) {
      player.onError = onError;
      // Reached only if a tick was missed.
      player.onEnded = () => {
        if (i === this.active && !this.paused) this.advance(0);
      };
    }
    void this.players[0].play(0);
    this.ticker = setInterval(() => this.check(), TICK_MS);
  }

  setGain(gainDb: number): void {
    for (const player of this.players) player.setGain(gainDb);
  }

  fadeIn(fadeMs: number): void {
    clearTimeout(this.releaseTimer);
    this.fader.fadeTo(1, fadeMs);
  }

  fadeOut(fadeMs: number, onReleased: () => void): void {
    this.fader.fadeTo(0, fadeMs);
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      this.release();
      onReleased();
    }, fadeMs + 50);
  }

  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    clearTimeout(this.rewindTimer);
    this.players[this.active === 0 ? 1 : 0].rewind();
    if (paused) this.players[this.active].pause(0);
    else void this.players[this.active].play(30);
  }

  release(): void {
    clearInterval(this.ticker);
    clearTimeout(this.releaseTimer);
    clearTimeout(this.rewindTimer);
    for (const player of this.players) player.release();
    this.fader.node.disconnect();
  }

  private check(): void {
    if (this.paused) return;
    const { duration, position } = this.players[this.active];
    if (!Number.isFinite(duration) || duration <= 0) return;
    const remaining = duration - position;
    if (remaining <= Math.min(MAX_OVERLAP_S, duration / 4)) this.advance(remaining * 1000);
  }

  private advance(overlapMs: number): void {
    const previous = this.players[this.active];
    this.active = this.active === 0 ? 1 : 0;
    void this.players[this.active].play(overlapMs);
    previous.fader.fadeTo(0, overlapMs);
    clearTimeout(this.rewindTimer);
    this.rewindTimer = setTimeout(() => previous.rewind(), overlapMs + 60);
  }
}

/** Plays the selected ambience loop and crossfades when the selection changes (AU-1). */
export class AmbienceController {
  private readonly engine: AudioEngine;
  private readonly onBroken: (assetId: Id) => void;
  private readonly voices = new Map<Id, LoopVoice>();
  private wanted: AmbienceRef | null = null;
  private fadeMs = 0;
  private stopped = false;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(engine: AudioEngine, onBroken: (assetId: Id) => void) {
    this.engine = engine;
    this.onBroken = onBroken;
  }

  apply(wanted: AmbienceRef | null, fadeMs: number): void {
    const previous = this.wanted?.assetId ?? null;
    this.wanted = wanted;
    this.fadeMs = fadeMs;
    if (!this.stopped) this.update(previous, fadeMs);
  }

  setStopped(stopped: boolean, fadeMs: number): void {
    if (stopped === this.stopped) return;
    this.stopped = stopped;
    clearTimeout(this.stopTimer);
    const pauseAll = (paused: boolean) => {
      for (const voice of this.voices.values()) voice.setPaused(paused);
    };
    if (stopped) {
      this.stopTimer = setTimeout(() => pauseAll(true), fadeMs);
    } else {
      pauseAll(false);
      this.update("all", this.fadeMs);
    }
  }

  reset(): void {
    clearTimeout(this.stopTimer);
    this.stopped = false;
    this.wanted = null;
    this.update("all", 100);
  }

  /** Loops other than `previous` are already fading out, and keep their pace. */
  private update(previous: Id | "all" | null, fadeMs: number): void {
    const { wanted } = this;
    for (const [assetId, voice] of this.voices) {
      if (assetId !== wanted?.assetId && (previous === "all" || assetId === previous)) {
        voice.fadeOut(fadeMs, () => this.voices.delete(assetId));
      }
    }
    if (!wanted) return;
    const { assetId, gainDb } = wanted;
    const existing = this.voices.get(assetId);
    if (existing) {
      existing.setGain(gainDb);
      if (previous !== assetId) existing.fadeIn(fadeMs);
      return;
    }
    const voice = new LoopVoice(this.engine, assetId, gainDb, () => {
      if (this.voices.get(assetId) !== voice) return;
      this.voices.delete(assetId);
      voice.release();
      this.onBroken(assetId);
    });
    this.voices.set(assetId, voice);
    voice.fadeIn(fadeMs);
  }
}
