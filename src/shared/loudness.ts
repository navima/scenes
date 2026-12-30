/** Loudness after ITU-R BS.1770, and the volume adjustment that evens it out (MU-10). */

export const TARGET_LUFS = -18;

interface Biquad { b0: number; b1: number; b2: number; a1: number; a2: number }

/** The two K-weighting stages, derived for any sample rate. */
function kWeighting(sampleRate: number): [Biquad, Biquad] {
  const shelfK = Math.tan((Math.PI * 1681.974450955533) / sampleRate);
  const shelfQ = 0.7071752369554196;
  const high = 10 ** (3.999843853973347 / 20);
  const band = high ** 0.4996667741545416;
  const a0 = 1 + shelfK / shelfQ + shelfK ** 2;
  const shelf = {
    b0: (high + (band * shelfK) / shelfQ + shelfK ** 2) / a0,
    b1: (2 * (shelfK ** 2 - high)) / a0,
    b2: (high - (band * shelfK) / shelfQ + shelfK ** 2) / a0,
    a1: (2 * (shelfK ** 2 - 1)) / a0,
    a2: (1 - shelfK / shelfQ + shelfK ** 2) / a0,
  };
  const k = Math.tan((Math.PI * 38.13547087602444) / sampleRate);
  const q = 0.5003270373238773;
  const d = 1 + k / q + k ** 2;
  return [shelf, { b0: 1, b1: -2, b2: 1, a1: (2 * (k ** 2 - 1)) / d, a2: (1 - k / q + k ** 2) / d }];
}

const toLufs = (power: number) => -0.691 + 10 * Math.log10(power);
const toPower = (lufs: number) => 10 ** ((lufs + 0.691) / 10);
const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** What was measured in one stretch of audio. Stretches measured apart can be put together. */
export interface Measurement {
  /** Mean square of each 100 ms, summed over the channels. */
  segments: number[];
  /** The unfinished last segment: its sum of squares and length. */
  rest: { sum: number; frames: number };
  segmentLength: number;
  /** Highest absolute sample value seen. */
  peak: number;
}

/** Integrated loudness in LUFS of consecutive stretches, or null for silence. */
export function integratedLoudness(parts: Measurement[]): number | null {
  const segments = parts.flatMap((p) => p.segments);
  // Gating blocks of 400 ms, overlapping by 75 %. Shorter audio counts as one block.
  let blocks = segments.slice(3).map((_, i) => (segments[i]! + segments[i + 1]! + segments[i + 2]! + segments[i + 3]!) / 4);
  if (blocks.length === 0) {
    let sum = 0;
    let frames = 0;
    for (const p of parts) {
      for (const s of p.segments) sum += s * p.segmentLength;
      sum += p.rest.sum;
      frames += p.segments.length * p.segmentLength + p.rest.frames;
    }
    blocks = frames > 0 ? [sum / frames] : [];
  }
  const audible = blocks.filter((b) => b > toPower(-70));
  if (audible.length === 0) return null;
  const threshold = mean(audible) / 10; // 10 LU below the ungated loudness
  return toLufs(mean(audible.filter((b) => b > threshold)));
}

/** Measures audio fed to it in pieces, keeping only one number per 100 ms. */
export class LoudnessMeter {
  private readonly stages: [Biquad, Biquad];
  private readonly segmentLength: number;
  /** Filter memory, four values per channel. */
  private readonly state: Float64Array[] = [];
  private readonly segments: number[] = [];
  private peak = 0;
  private sum = 0;
  private filled = 0;

  constructor(sampleRate: number) {
    this.stages = kWeighting(sampleRate);
    this.segmentLength = Math.round(sampleRate / 10);
  }

  /**
   * One array of equal length per channel. Audio before the stretch being measured is passed with
   * `counted` off, so that the filters are settled when it starts.
   */
  add(channels: Float32Array[], counted = true): void {
    const frames = channels[0]?.length ?? 0;
    for (let from = 0; from < frames; ) {
      const to = counted ? Math.min(frames, from + this.segmentLength - this.filled) : frames;
      for (let c = 0; c < channels.length; c++) {
        const sum = this.filter(channels[c]!, from, to, (this.state[c] ??= new Float64Array(4)), counted);
        if (counted) this.sum += sum;
      }
      if (counted && (this.filled += to - from) === this.segmentLength) {
        this.segments.push(this.sum / this.filled);
        this.sum = this.filled = 0;
      }
      from = to;
    }
  }

  /** Both K-weighting stages in transposed direct form II. Returns the sum of squares. */
  private filter(samples: Float32Array, from: number, to: number, state: Float64Array, counted: boolean): number {
    // Locals keep this loop fast: it runs for every sample of hours of audio.
    const [{ b0, b1, b2, a1, a2 }, { a1: c1, a2: c2 }] = this.stages;
    let [s0, s1, s2, s3] = state as unknown as [number, number, number, number];
    let { peak } = this;
    let sum = 0;
    for (let i = from; i < to; i++) {
      const x = samples[i]!;
      const y = b0 * x + s0;
      s0 = b1 * x - a1 * y + s1;
      s1 = b2 * x - a2 * y;
      // The high pass has the numerator 1, -2, 1.
      const z = y + s2;
      s2 = -2 * y - c1 * z + s3;
      s3 = y - c2 * z;
      sum += z * z;
      const level = x < 0 ? -x : x;
      if (level > peak) peak = level;
    }
    state[0] = s0;
    state[1] = s1;
    state[2] = s2;
    state[3] = s3;
    if (counted) this.peak = peak;
    return sum;
  }

  get result(): Measurement {
    const { segments, segmentLength, sum, filled, peak } = this;
    return { segments, rest: { sum, frames: filled }, segmentLength, peak };
  }
}

/**
 * The adjustment in half decibels that brings a track to the target, within the range of the volume
 * slider. A boost never pushes the loudest sample past full scale.
 */
export function normalisingGainDb(loudness: number, peak: number): number {
  const wanted = Math.round((TARGET_LUFS - loudness) * 2) / 2;
  const headroom = peak > 0 ? Math.floor(-40 * Math.log10(peak)) / 2 : Infinity;
  const limited = wanted > 0 ? Math.min(wanted, Math.max(0, headroom)) : wanted;
  return Math.min(12, Math.max(-24, limited)) || 0;
}
