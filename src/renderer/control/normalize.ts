import { mediaUrl } from "../../shared/ipc.ts";
import { integratedLoudness, normalisingGainDb, type Measurement } from "../../shared/loudness.ts";
import type { Id, Track } from "../../shared/model.ts";
import type { MeasureJob, MeasureResult } from "./normalize.worker.ts";
import { edit, getProject, isUsable } from "./state/project.ts";
import { toast, useUi } from "./state/ui.ts";

/** Beyond this the decoders get in each other's way more than they help. */
const MAX_WORKERS = 8;
/** Long tracks are split, so that one track also uses several cores. A multiple of 100 ms. */
const CHUNK_S = 300;

let cancel: (() => void) | null = null;

export const cancelNormalise = () => cancel?.();

const createWorker = () => new Worker(new URL("./normalize.worker.ts", import.meta.url), { type: "module" });

function run(worker: Worker, job: MeasureJob): Promise<MeasureResult> {
  return new Promise((resolve) => {
    worker.onmessage = (e: MessageEvent<MeasureResult>) => resolve(e.data);
    worker.onerror = () => resolve({});
    worker.postMessage(job);
  });
}

/** One job per chunk, with the last one open-ended because the stored length may be slightly off. */
function jobsFor(track: Track): MeasureJob[] {
  const count = Math.max(1, Math.ceil(track.durationMs / 1000 / CHUNK_S));
  return Array.from({ length: count }, (_, i) => ({
    url: mediaUrl(track.assetId),
    from: i * CHUNK_S,
    to: i === count - 1 ? Infinity : (i + 1) * CHUNK_S,
  }));
}

/** Sets the volume of each track from its measured loudness, as one undo step (MU-10). */
export async function normaliseTracks(tracks: Track[]): Promise<void> {
  if (useUi.getState().normalising !== null) return;
  const { projectId } = getProject();
  const usable = tracks.filter((t) => isUsable(t.assetId));
  const results = new Map<Id, MeasureResult[]>(usable.map((t) => [t.id, []]));
  const queue = usable.flatMap((track) => jobsFor(track).map((job, index) => ({ id: track.id, job, index })));
  const total = queue.length;
  let done = 0;
  // Decoding in workers uses several cores, and leaves the window responsive.
  const workers = Array.from({ length: Math.min(total, MAX_WORKERS, Math.max(1, navigator.hardwareConcurrency - 2)) }, createWorker);
  const cancelled = new Promise<true>((resolve) => (cancel = () => resolve(true)));
  useUi.setState({ normalising: 0 });
  const finished = Promise.all(
    workers.map(async (worker) => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        results.get(next.id)![next.index] = await run(worker, next.job);
        useUi.setState({ normalising: ++done / total });
      }
    }),
  ).then(() => false);
  const stopped = await Promise.race([finished, cancelled]);
  workers.forEach((w) => w.terminate());
  cancel = null;
  useUi.setState({ normalising: null });
  if (stopped || getProject().projectId !== projectId) return;

  const gains = new Map<Id, number>();
  let failed = 0;
  for (const [id, chunks] of results) {
    if (chunks.some((c) => c.measurement === undefined)) {
      failed++;
      continue;
    }
    const parts = chunks.flatMap((c): Measurement[] => (c.measurement ? [c.measurement] : []));
    const loudness = integratedLoudness(parts);
    const peak = parts.reduce((max, p) => Math.max(max, p.peak), 0);
    if (loudness !== null) gains.set(id, normalisingGainDb(loudness, peak));
  }
  edit((p) => {
    for (const t of p.tracks) t.gainDb = gains.get(t.id) ?? t.gainDb;
  });
  const measured = usable.length - failed;
  toast(`${measured} ${measured === 1 ? "track" : "tracks"} normalized.`);
  if (failed > 0) toast(`${failed} ${failed === 1 ? "track" : "tracks"} could not be measured.`, "error");
}
