import type { Id } from "./model.ts";

/** Session-wide record of when each track last started, shared by all scenes. */
export class PlayHistory {
  private readonly lastStart = new Map<Id, number>();
  private counter = 0;

  record(trackId: Id): void {
    this.lastStart.set(trackId, ++this.counter);
  }

  /** Higher is more recent; 0 means not played in this session. */
  recency(trackId: Id): number {
    return this.lastStart.get(trackId) ?? 0;
  }

  clear(): void {
    this.lastStart.clear();
    this.counter = 0;
  }
}

/** Smart shuffle from section 3.4. `random` returns a number in [0, 1). */
export function pickTrack(
  fitting: readonly Id[],
  history: PlayHistory,
  random: () => number = Math.random,
): Id | null {
  const n = fitting.length;
  const sorted = [...fitting].sort((a, b) => history.recency(b) - history.recency(a));
  const played = sorted.filter((id) => history.recency(id) > 0).length;
  const excluded = Math.min(Math.floor(n / 2), played);
  const candidates = sorted.slice(excluded).map((id, i) => {
    const rank = excluded + i < played ? excluded + i + 1 : n;
    return { id, weight: rank ** 2 };
  });
  let remaining = random() * candidates.reduce((sum, c) => sum + c.weight, 0);
  for (const candidate of candidates) {
    remaining -= candidate.weight;
    if (remaining < 0) return candidate.id;
  }
  return candidates.at(-1)?.id ?? null;
}
