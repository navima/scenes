import { ALL_FORMATS, AudioSampleSink, Input, UrlSource } from "mediabunny";
import { LoudnessMeter, type Measurement } from "../../shared/loudness.ts";

/** A stretch of a track, in seconds. */
export interface MeasureJob {
  url: string;
  from: number;
  to: number;
}

export interface MeasureResult {
  /** Missing if the audio could not be decoded. Null if the stretch holds none. */
  measurement?: Measurement | null;
}

/** Decoded ahead of a stretch, to settle the decoder and the filters. */
const LEAD_IN_S = 1;

/** Decodes a few milliseconds at a time, so long files never sit in memory as a whole. */
async function measure({ url, from, to }: MeasureJob): Promise<Measurement | null> {
  const input = new Input({ source: new UrlSource(url), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) throw new Error("Cannot decode");
    let meter: LoudnessMeter | undefined;
    let buffers: Float32Array[] = [];
    const start = from > 0 ? from - LEAD_IN_S : undefined;
    for await (const sample of new AudioSampleSink(track).samples(start, to)) {
      try {
        const { numberOfFrames: frames, numberOfChannels, sampleRate, timestamp } = sample;
        meter ??= new LoudnessMeter(sampleRate);
        if (buffers.length !== numberOfChannels || buffers[0]!.length < frames) {
          buffers = Array.from({ length: numberOfChannels }, () => new Float32Array(frames));
        }
        const channels = buffers.map((buffer, planeIndex) => {
          const data = buffer.subarray(0, frames);
          sample.copyTo(data, { planeIndex, format: "f32-planar" });
          return data;
        });
        // Stretches meet exactly: each frame counts in one of them only.
        const frameAt = (time: number) => Math.min(frames, Math.max(0, Math.round((time - timestamp) * sampleRate)));
        const first = from > 0 ? frameAt(from) : 0;
        const end = to === Infinity ? frames : frameAt(to);
        if (first > 0) meter.add(channels.map((c) => c.subarray(0, first)), false);
        if (end > first) meter.add(channels.map((c) => c.subarray(first, end)));
      } finally {
        sample.close();
      }
    }
    return meter?.result ?? null;
  } finally {
    input.dispose();
  }
}

/** One job at a time; the sender waits for the answer before posting the next. */
onmessage = async ({ data }: MessageEvent<MeasureJob>) => {
  try {
    postMessage({ measurement: await measure(data) } satisfies MeasureResult);
  } catch {
    postMessage({} satisfies MeasureResult);
  }
};
