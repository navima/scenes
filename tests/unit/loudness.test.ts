import { describe, expect, it } from "vitest";
import { integratedLoudness, LoudnessMeter, normalisingGainDb, TARGET_LUFS } from "../../src/shared/loudness.ts";

function sine(amplitude: number, seconds: number, rate = 48_000, frequency = 997): Float32Array {
  return Float32Array.from({ length: seconds * rate }, (_, i) => amplitude * Math.sin((2 * Math.PI * frequency * i) / rate));
}

function measure(rate: number, ...pieces: Float32Array[]) {
  const meter = new LoudnessMeter(rate);
  for (const piece of pieces) meter.add([piece]);
  return integratedLoudness([meter.result]);
}

describe("MU-10 loudness", () => {
  it.each([44_100, 48_000])("reads a full-scale 997 Hz sine as -3 LUFS at %i Hz", (rate) => {
    expect(measure(rate, sine(1, 3, rate))).toBeCloseTo(-3.01, 1);
  });

  it("ignores long silences", () => {
    expect(measure(48_000, sine(0.1, 5), new Float32Array(48_000 * 20))).toBeCloseTo(-23, 0);
  });

  it("measures audio shorter than one block, and reports silence as unknown", () => {
    expect(measure(48_000, sine(1, 1).slice(0, 9600))).toBeCloseTo(-3, 0);
    expect(measure(48_000, new Float32Array(48_000))).toBeNull();
  });

  it("gives the same result for stretches measured apart", () => {
    const rate = 48_000;
    const audio = sine(0.5, 4, rate).map((v, i) => (i < rate * 2 ? v : v / 4));
    const [first, second] = [new LoudnessMeter(rate), new LoudnessMeter(rate)];
    first.add([audio.subarray(0, rate * 2)]);
    second.add([audio.subarray(rate, rate * 2)], false);
    second.add([audio.subarray(rate * 2)]);
    expect(integratedLoudness([first.result, second.result])).toBeCloseTo(measure(rate, audio)!, 6);
  });

  it("aims for the target without clipping or leaving the slider's range", () => {
    expect(normalisingGainDb(TARGET_LUFS + 6.2, 1)).toBe(-6);
    expect(normalisingGainDb(TARGET_LUFS - 8, 0.1)).toBe(8);
    expect(normalisingGainDb(TARGET_LUFS - 8, 0.5)).toBe(6);
    expect(normalisingGainDb(TARGET_LUFS - 40, 0.01)).toBe(12);
    expect(normalisingGainDb(TARGET_LUFS + 40, 1)).toBe(-24);
  });
});
