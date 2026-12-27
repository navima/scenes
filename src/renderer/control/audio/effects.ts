import { mediaUrl } from "../../../shared/ipc.ts";
import type { Effect, Id } from "../../../shared/model.ts";
import type { AudioEngine } from "./engine.ts";
import { dbToGain } from "./fader.ts";

const STREAM_ABOVE_S = 60;
const MAX_CACHE_BYTES = 200 * 1024 * 1024;

/** One-shot effects. Short ones are decoded ahead of time, long ones are streamed (section 5.4). */
export class EffectsPlayer {
  private readonly engine: AudioEngine;
  private readonly onBroken: (assetId: Id) => void;
  private readonly onChange: () => void;
  private readonly cache = new Map<Id, AudioBuffer>();
  private readonly streamed = new Set<Id>();
  private readonly loading = new Map<Id, Promise<void>>();
  private readonly playing = new Set<() => void>();
  private output: GainNode;
  private generation = 0;

  constructor(engine: AudioEngine, onBroken: (assetId: Id) => void, onChange: () => void) {
    this.engine = engine;
    this.onBroken = onBroken;
    this.onChange = onChange;
    this.output = this.createOutput();
  }

  get playingCount(): number {
    return this.playing.size;
  }

  trigger(effect: Effect): void {
    const buffer = this.cache.get(effect.assetId);
    if (buffer) {
      this.remember(effect.assetId, buffer);
      this.playBuffer(buffer, effect.gainDb);
      return;
    }
    // Streaming starts slightly later than a decoded buffer, but much sooner than decoding first.
    this.playStream(effect);
    void this.preload([effect.assetId]);
  }

  stopAll(fadeMs = 150): void {
    const { output } = this;
    const stops = [...this.playing];
    this.output = this.createOutput();
    output.gain.setTargetAtTime(0, this.engine.context.currentTime, fadeMs / 4000);
    setTimeout(() => {
      for (const stop of stops) stop();
      output.disconnect();
    }, fadeMs + 50);
  }

  /**
   * Decodes effects one after another. With `onlySpare`, stops before others would be pushed out
   * of the cache.
   */
  async preload(assetIds: Id[], onlySpare = false): Promise<void> {
    const { generation } = this;
    for (const id of assetIds) {
      if (generation !== this.generation) return;
      if (onlySpare && this.cachedBytes > MAX_CACHE_BYTES / 2) return;
      const cached = this.cache.get(id);
      if (cached && !onlySpare) this.remember(id, cached);
      if (cached || this.streamed.has(id)) continue;
      let loading = this.loading.get(id);
      if (!loading) {
        loading = this.load(id).finally(() => this.loading.delete(id));
        this.loading.set(id, loading);
      }
      await loading;
    }
  }

  reset(): void {
    this.generation++;
    this.stopAll(50);
    this.cache.clear();
    this.streamed.clear();
  }

  private createOutput(): GainNode {
    const node = new GainNode(this.engine.context);
    node.connect(this.engine.bus("effects"));
    return node;
  }

  private async load(id: Id): Promise<void> {
    const { generation } = this;
    try {
      const duration = await readDuration(mediaUrl(id));
      if (!(duration <= STREAM_ABOVE_S)) {
        this.streamed.add(id);
        return;
      }
      const response = await fetch(mediaUrl(id));
      if (!response.ok) throw new Error(`Status ${response.status}`);
      const buffer = await this.engine.context.decodeAudioData(await response.arrayBuffer());
      if (generation === this.generation) this.remember(id, buffer);
    } catch {
      this.streamed.add(id); // The media element may still cope. Its error handler reports real damage.
    }
  }

  private get cachedBytes(): number {
    return [...this.cache.values()].reduce((sum, b) => sum + b.length * b.numberOfChannels * 4, 0);
  }

  private remember(id: Id, buffer: AudioBuffer): void {
    this.cache.delete(id);
    this.cache.set(id, buffer);
    while (this.cache.size > 1 && this.cachedBytes > MAX_CACHE_BYTES) this.cache.delete(this.cache.keys().next().value!);
  }

  private playBuffer(buffer: AudioBuffer, gainDb: number): void {
    const { context } = this.engine;
    const source = new AudioBufferSourceNode(context, { buffer });
    const trim = new GainNode(context, { gain: dbToGain(gainDb) });
    source.connect(trim).connect(this.output);
    source.onended = this.register(() => {
      source.onended = null;
      source.stop();
      trim.disconnect();
    });
    source.start();
  }

  private playStream(effect: Effect): void {
    const player = this.engine.acquire(this.output, mediaUrl(effect.assetId), effect.gainDb);
    const stop = this.register(() => player.release());
    player.onEnded = stop;
    player.onError = () => {
      stop();
      this.onBroken(effect.assetId);
    };
    void player.play(0);
  }

  /** Counts a running effect and returns a function that ends it once. */
  private register(end: () => void): () => void {
    const stop = () => {
      if (!this.playing.delete(stop)) return;
      end();
      this.onChange();
    };
    this.playing.add(stop);
    this.onChange();
    return stop;
  }
}

function readDuration(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = new Audio();
    const finish = (settle: () => void) => {
      probe.onloadedmetadata = probe.onerror = null;
      settle();
      probe.removeAttribute("src");
      probe.load();
    };
    probe.preload = "metadata";
    probe.crossOrigin = "anonymous";
    probe.onloadedmetadata = () => {
      const { duration } = probe;
      finish(() => resolve(duration));
    };
    probe.onerror = () => finish(() => reject(new Error("Unreadable audio")));
    probe.src = url;
  });
}
