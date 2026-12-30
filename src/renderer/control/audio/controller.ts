import type { TagFilter, Track } from "../../../shared/model.ts";
import { trackFits } from "../../../shared/resolve.ts";
import { pickTrack, PlayHistory } from "../../../shared/shuffle.ts";

export const SETTLE_MS = 300;
const PAUSE_FADE_MS = 150;
const MAX_FADING_VOICES = 4;

/** One playing track, as provided by the audio engine. */
export interface AudioVoice {
  /** Seconds, or NaN until known. */
  readonly duration: number;
  readonly position: number;
  onEnded: (() => void) | null;
  onError: (() => void) | null;
  setGain(gainDb: number): void;
  /** Starts or resumes, fading in from the current level. */
  play(fadeMs: number): unknown;
  pause(fadeMs: number): void;
  /** Fades out and then releases itself, unless `play` is called first. */
  fadeOut(fadeMs: number, onReleased: () => void): void;
}

export interface AudioHost {
  createVoice(track: Track): AudioVoice;
  /** Library tracks whose media is usable. */
  tracks(): Track[];
  onChange(): void;
  onBroken(track: Track): void;
}

interface Playing {
  track: Track;
  voice: AudioVoice;
  manual: boolean;
  ending: boolean;
}

const sameFilter = (a: TagFilter | null, b: TagFilter | null) => JSON.stringify(a) === JSON.stringify(b);

/** Decides what audio plays: section 3.4. */
export class AudioController {
  paused = false;
  stopped = false;
  noMatch = false;
  private readonly host: AudioHost;
  private readonly random: () => number;
  private readonly history = new PlayHistory();
  private filter: TagFilter | null = null;
  private fadeMs = 3000;
  private current: Playing | null = null;
  /** Still fading out after a scene change, and able to come back if the next scene fits it. */
  private leaving: Playing | null = null;
  private fading: AudioVoice[] = [];
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  /** A change arrived while paused or stopped, and must be evaluated on resume. */
  private stale = false;

  constructor(host: AudioHost, random: () => number = Math.random) {
    this.host = host;
    this.random = random;
  }

  get track(): Track | null {
    return this.current?.track ?? null;
  }

  get isManual(): boolean {
    return this.current?.manual ?? false;
  }

  get progress(): { position: number; duration: number } | null {
    const voice = this.current?.voice;
    return voice ? { position: voice.position, duration: voice.duration || 0 } : null;
  }

  /** Called for every scene or parameter change. */
  apply(filter: TagFilter | null, fadeMs: number): void {
    const unchanged = sameFilter(filter, this.filter);
    this.filter = filter;
    this.fadeMs = fadeMs;
    // A track chosen by the GM is only replaced by a change that requires a new pick (PL-5).
    if (unchanged && this.current?.manual) return;
    if (this.paused || this.stopped) this.stale = true;
    else this.evaluate();
    this.host.onChange();
  }

  /** Tracks or tags were edited. Playback is only affected while nothing fits (PL-4). */
  libraryChanged(): void {
    const { current } = this;
    if (current) {
      const track = this.latest(current.track);
      if (track !== current.track) {
        current.track = track;
        current.voice.setGain(track.gainDb);
        this.host.onChange();
      }
    }
    if (!this.noMatch) return;
    if (this.paused || this.stopped) this.stale = true;
    else if (this.candidates().length > 0) this.schedulePick();
  }

  skip(): void {
    if (this.stopped) return;
    this.paused = this.stale = false;
    if (!this.pick(this.fadeMs)) this.leave(this.fadeMs);
    this.host.onChange();
  }

  playTrack(track: Track): void {
    if (this.stopped) return;
    this.paused = this.stale = false;
    this.start(track, this.fadeMs, true);
    this.host.onChange();
  }

  togglePause(): void {
    this.paused = !this.paused;
    if (this.paused) {
      this.deferPick();
      this.current?.voice.pause(PAUSE_FADE_MS);
    } else if (!this.stopped) {
      this.resume(PAUSE_FADE_MS);
    }
    this.host.onChange();
  }

  /** The engine fades the output. This keeps tracks from advancing meanwhile. */
  setStopped(stopped: boolean, fadeMs: number): void {
    if (stopped === this.stopped) return;
    this.stopped = stopped;
    clearTimeout(this.stopTimer);
    if (stopped) {
      this.deferPick();
      this.stopTimer = setTimeout(() => this.current?.voice.pause(0), fadeMs);
    } else if (!this.paused) {
      this.resume(0);
    }
    this.host.onChange();
  }

  /** Call several times per second, so tracks crossfade before they end (PL-3). */
  tick(): void {
    const { current } = this;
    if (!current || !this.filter || this.paused || this.stopped || current.ending) return;
    const { duration, position } = current.voice;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const fade = Math.min(this.fadeMs, (duration * 1000) / 4);
    if ((duration - position) * 1000 > fade) return;
    // Without a fitting successor the track simply plays to its end.
    current.ending = true;
    this.pick(fade);
    this.host.onChange();
  }

  /** Silences everything and forgets the history, for example when another project opens. */
  reset(): void {
    clearTimeout(this.stopTimer);
    this.cancelPick();
    this.leave(100);
    this.leaving = null;
    this.filter = null;
    this.history.clear();
    this.paused = this.stopped = this.stale = this.noMatch = false;
    this.host.onChange();
  }

  private resume(fadeMs: number): void {
    this.current?.voice.play(fadeMs);
    if (this.stale) this.evaluate();
    this.stale = false;
  }

  private evaluate(): void {
    this.cancelPick();
    const { filter } = this;
    const candidate = this.current ?? this.leaving;
    if (candidate && filter && trackFits(this.latest(candidate.track), filter)) {
      this.noMatch = false;
      if (candidate === this.leaving) {
        this.leaving = null;
        this.current = candidate;
        this.fading = this.fading.filter((v) => v !== candidate.voice);
        candidate.voice.play(this.fadeMs);
      }
      return;
    }
    // The old track starts fading together with the image. Only the pick waits for things to settle.
    this.leave(this.fadeMs);
    if (filter) this.schedulePick();
    else this.noMatch = false;
  }

  private schedulePick(): void {
    this.cancelPick();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      this.pick(this.fadeMs);
      this.host.onChange();
    }, SETTLE_MS);
  }

  private cancelPick(): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
  }

  private deferPick(): void {
    if (this.settleTimer !== undefined) this.stale = true;
    this.cancelPick();
  }

  private latest(track: Track): Track {
    return this.host.tracks().find((t) => t.id === track.id) ?? track;
  }

  private candidates(): Track[] {
    const { filter } = this;
    return filter ? this.host.tracks().filter((t) => trackFits(t, filter)) : [];
  }

  private pick(fadeMs: number): boolean {
    this.cancelPick();
    const candidates = this.candidates();
    const id = pickTrack(
      candidates.map((t) => t.id),
      this.history,
      this.random,
    );
    const track = candidates.find((t) => t.id === id);
    this.noMatch = this.filter !== null && !track;
    if (track) this.start(track, fadeMs, false);
    return !!track;
  }

  private start(track: Track, fadeMs: number, manual: boolean): void {
    this.cancelPick();
    this.leave(fadeMs);
    this.leaving = null;
    this.noMatch = false;
    const voice = this.host.createVoice(track);
    const playing: Playing = { track, voice, manual, ending: false };
    this.current = playing;
    this.history.record(track.id);
    voice.onEnded = () => this.finished(playing, false);
    voice.onError = () => this.finished(playing, true);
    voice.play(fadeMs);
  }

  private finished(playing: Playing, broken: boolean): void {
    if (broken) this.host.onBroken(playing.track);
    if (this.current !== playing) return;
    this.current = null;
    playing.voice.fadeOut(0, () => {});
    if (this.filter && !this.noMatch) {
      if (this.paused || this.stopped) this.stale = true;
      else this.pick(this.fadeMs);
    }
    this.host.onChange();
  }

  private leave(fadeMs: number): void {
    const playing = this.current;
    if (!playing) return;
    this.current = null;
    this.leaving = playing;
    const { voice } = playing;
    this.fading.push(voice);
    voice.fadeOut(fadeMs, () => {
      this.fading = this.fading.filter((v) => v !== voice);
      if (this.leaving === playing) this.leaving = null;
    });
    // Skipping rapidly must not pile up streams.
    if (this.fading.length > MAX_FADING_VOICES) this.fading.shift()!.fadeOut(50, () => {});
  }
}
