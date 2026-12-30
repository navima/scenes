import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioController, SETTLE_MS, type AudioVoice } from "../../src/renderer/control/audio/controller.ts";
import type { TagFilter, Track } from "../../src/shared/model.ts";

class FakeVoice implements AudioVoice {
  duration = 100;
  position = 0;
  state: "playing" | "paused" | "fading" | "released" = "paused";
  fade = 0;
  onEnded: (() => void) | null = null;
  onError: (() => void) | null = null;
  readonly track: Track;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(track: Track) {
    this.track = track;
  }
  play(fade: number) {
    clearTimeout(this.timer);
    this.fade = fade;
    this.state = "playing";
  }
  setGain() {}
  pause() {
    clearTimeout(this.timer);
    this.state = "paused";
  }
  fadeOut(fade: number, onReleased: () => void) {
    clearTimeout(this.timer);
    this.fade = fade;
    this.state = "fading";
    this.timer = setTimeout(() => {
      this.state = "released";
      onReleased();
    }, fade);
  }
}

const track = (id: string, ...tagIds: string[]): Track => ({ id, assetId: id, title: id, durationMs: 0, gainDb: 0, tagIds });
const needs = (...allOf: string[]): TagFilter => ({ allOf, anyOf: [], noneOf: [] });
const FADE = 3000;

let library: Track[];
let voices: FakeVoice[];
let audio: AudioController;
const playing = () => voices.filter((v) => v.state === "playing").map((v) => v.track.id);
const settle = () => vi.advanceTimersByTime(SETTLE_MS);

beforeEach(() => {
  vi.useFakeTimers();
  library = [track("calm1", "calm"), track("calm2", "calm"), track("fight1", "combat"), track("fight2", "combat")];
  voices = [];
  audio = new AudioController({
    createVoice: (t) => {
      const voice = new FakeVoice(t);
      voices.push(voice);
      return voice;
    },
    tracks: () => library,
    onChange: () => {},
    onBroken: (t) => {
      library = library.filter((other) => other.id !== t.id);
    },
  });
});
afterEach(() => vi.useRealTimers());

const start = (filter: TagFilter | null) => {
  audio.apply(filter, FADE);
  settle();
};

describe("audio on a scene change (3.4)", () => {
  it("keeps a fitting track, and otherwise crossfades after things settle (PL-1, PL-2)", () => {
    start(needs("calm"));
    const first = audio.track!;
    audio.apply({ allOf: [], anyOf: ["calm"], noneOf: [] }, FADE);
    settle();
    expect(audio.track).toBe(first);

    audio.apply(needs("combat"), FADE);
    expect(voices[0]!.state).toBe("fading");
    expect(voices).toHaveLength(1);
    settle();
    expect(audio.track!.tagIds).toEqual(["combat"]);
    expect(voices[1]!.fade).toBe(FADE);
  });

  it("does not use up tracks when clicking quickly through scenes (PL-2)", () => {
    start(needs("calm"));
    for (const tag of ["combat", "calm", "combat", "none", "combat"]) {
      audio.apply(needs(tag), FADE);
      vi.advanceTimersByTime(SETTLE_MS - 50);
    }
    expect(voices).toHaveLength(1);
    settle();
    expect(voices).toHaveLength(2);
  });

  it("brings back a track that is still fading out when the GM returns (TR-4)", () => {
    start(needs("calm"));
    audio.apply(needs("combat"), FADE);
    vi.advanceTimersByTime(100);
    audio.apply(needs("calm"), FADE);
    vi.advanceTimersByTime(10_000);
    expect(voices).toHaveLength(1);
    expect(voices[0]!.state).toBe("playing");
  });

  it("fades out for scenes without audio, without a warning", () => {
    start(needs("calm"));
    start(null);
    expect(audio.track).toBeNull();
    expect(audio.noMatch).toBe(false);
  });
});

describe("end of a track (PL-3)", () => {
  it("crossfades into the next pick, with a shorter fade for short tracks", () => {
    start(needs("calm"));
    voices[0]!.position = 96.9;
    audio.tick();
    expect(voices).toHaveLength(1);
    voices[0]!.position = 97.1;
    audio.tick();
    expect(voices[1]!.track.id).not.toBe(voices[0]!.track.id);
    expect(voices[0]!.fade).toBe(3000);

    Object.assign(voices[1]!, { duration: 4, position: 2.9 });
    audio.tick();
    expect(voices).toHaveLength(2);
    voices[1]!.position = 3;
    audio.tick();
    expect(voices[2]!.fade).toBe(1000);
  });

  it("repeats the only fitting track", () => {
    library = [track("only", "calm")];
    start(needs("calm"));
    voices[0]!.position = 99;
    audio.tick();
    expect(voices.map((v) => v.track.id)).toEqual(["only", "only"]);
  });

  it("moves on when a track ends early or cannot be played", () => {
    start(needs("calm"));
    voices[0]!.onEnded!();
    expect(voices).toHaveLength(2);
    voices[1]!.onError!();
    voices[2]!.onError!();
    expect(library.filter((t) => t.tagIds.includes("calm"))).toEqual([]);
    expect(audio.noMatch).toBe(true);
    expect(playing()).toEqual([]);
  });
});

describe("no fitting track (PL-4)", () => {
  it("fades out, warns, and resumes once an edit makes a track fit", () => {
    start(needs("calm"));
    start(needs("eerie"));
    expect(voices[0]!.state).toBe("fading");
    expect(audio.noMatch).toBe(true);

    audio.apply(needs("eerie", "x"), FADE);
    expect(audio.noMatch).toBe(true);
    audio.apply(needs("eerie"), FADE);
    settle();

    library = [...library, track("ghost", "eerie")];
    audio.libraryChanged();
    settle();
    expect(audio.track?.id).toBe("ghost");
    expect(audio.noMatch).toBe(false);
  });

  it("does not interrupt a playing track when tags are edited", () => {
    start(needs("calm"));
    library = library.map((t) => ({ ...t, tagIds: [] }));
    audio.libraryChanged();
    vi.advanceTimersByTime(10_000);
    expect(playing()).toHaveLength(1);
  });
});

describe("manual control (PL-5)", () => {
  it("plays a chosen track that does not fit, until it ends or a pick is required", () => {
    start(needs("calm"));
    const chosen = library[2]!;
    audio.playTrack(chosen);
    start(needs("calm"));
    expect(audio.track).toBe(chosen);

    voices.at(-1)!.position = 99;
    audio.tick();
    expect(audio.track!.tagIds).toEqual(["calm"]);

    audio.playTrack(chosen);
    start(needs("calm", "calm"));
    expect(audio.track?.id).not.toBe(chosen.id);
  });

  it("defers picks while paused, and evaluates the latest scene on resume", () => {
    start(needs("calm"));
    audio.togglePause();
    expect(playing()).toEqual([]);
    start(needs("combat"));
    start(needs("calm"));
    expect(voices).toHaveLength(1);
    audio.togglePause();
    settle();
    expect(playing()).toEqual([voices[0]!.track.id]);

    audio.togglePause();
    start(needs("combat"));
    audio.togglePause();
    settle();
    expect(audio.track!.tagIds).toEqual(["combat"]);
  });

  it("does not lose a pick that was pending when the audio was paused", () => {
    audio.apply(needs("calm"), FADE);
    audio.togglePause();
    settle();
    expect(voices).toHaveLength(0);
    audio.togglePause();
    settle();
    expect(playing()).toHaveLength(1);
  });

  it("skips, resuming if paused, and limits how many tracks fade at once", () => {
    start(needs("calm"));
    audio.togglePause();
    audio.skip();
    expect(audio.paused).toBe(false);
    for (let i = 0; i < 20; i++) audio.skip();
    vi.advanceTimersByTime(60);
    expect(voices.filter((v) => v.state === "fading").length).toBeLessThanOrEqual(4);
    expect(playing()).toHaveLength(1);
  });

  it("stops and resumes all audio without using up tracks (CW-3)", () => {
    start(needs("calm"));
    audio.setStopped(true, 1000);
    vi.advanceTimersByTime(1000);
    expect(voices[0]!.state).toBe("paused");
    start(needs("combat"));
    audio.skip();
    expect(voices).toHaveLength(1);
    audio.setStopped(false, 1000);
    settle();
    expect(audio.track!.tagIds).toEqual(["combat"]);
  });
});
