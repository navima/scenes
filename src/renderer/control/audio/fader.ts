const CURVE_POINTS = 65;
const MIN_FADE_S = 0.012;

/** Equal-power gain for a fade position between 0 (silent) and 1 (full). */
export const gainAt = (position: number) => Math.sin((Math.min(1, Math.max(0, position)) * Math.PI) / 2);

export const dbToGain = (db: number) => 10 ** (db / 20);

/** An equal-power fade that can be redirected at any moment, continuing from what is audible (TR-4). */
export class Fader {
  readonly node: GainNode;
  private from: number;
  private to: number;
  private startedAt = 0;
  private duration = 0;

  constructor(context: AudioContext, initial: 0 | 1 = 0) {
    this.node = new GainNode(context, { gain: initial });
    this.from = this.to = initial;
  }

  get position(): number {
    if (this.duration === 0) return this.to;
    const elapsed = (this.node.context.currentTime - this.startedAt) / this.duration;
    return this.from + (this.to - this.from) * Math.min(1, Math.max(0, elapsed));
  }

  /** A zero-length fade still takes a few milliseconds, which avoids clicks. */
  fadeTo(target: 0 | 1, ms: number): void {
    const now = this.node.context.currentTime;
    const from = this.position;
    this.from = from;
    this.to = target;
    this.startedAt = now;
    this.duration = Math.max(MIN_FADE_S, ms / 1000);
    const curve = Float32Array.from({ length: CURVE_POINTS }, (_, i) =>
      gainAt(from + (target - from) * (i / (CURVE_POINTS - 1))),
    );
    this.node.gain.cancelScheduledValues(now);
    this.node.gain.setValueCurveAtTime(curve, now, this.duration);
  }

  set(value: 0 | 1): void {
    this.node.gain.cancelScheduledValues(0);
    this.node.gain.setValueAtTime(value, this.node.context.currentTime);
    this.from = this.to = value;
    this.duration = 0;
  }
}
