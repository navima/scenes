import { describe, expect, it } from "vitest";
import { pickTrack, PlayHistory } from "../../src/shared/shuffle.ts";

function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

function play(fitting: string[], count: number, history: PlayHistory, random: () => number): string[] {
  return Array.from({ length: count }, () => {
    const id = pickTrack(fitting, history, random)!;
    history.record(id);
    return id;
  });
}

describe("smart shuffle (3.4)", () => {
  it("returns nothing when no track fits, and repeats a single one", () => {
    expect(pickTrack([], new PlayHistory())).toBeNull();
    expect(play(["a"], 3, new PlayHistory(), seeded(1))).toEqual(["a", "a", "a"]);
  });

  it.each([2, 3, 4, 7, 40])("plays at least floor(n/2) others before repeating, for n = %i", (n) => {
    for (let seed = 0; seed < 20; seed++) {
      const order = play(ids(n), 400, new PlayHistory(), seeded(seed));
      const lastAt = new Map<string, number>();
      order.forEach((id, i) => {
        const previous = lastAt.get(id);
        if (previous !== undefined) expect(i - previous - 1).toBeGreaterThanOrEqual(Math.floor(n / 2));
        lastAt.set(id, i);
      });
      expect(lastAt.size).toBe(n);
    }
  });

  it("favours tracks not heard for longest, weighted by rank squared", () => {
    const history = new PlayHistory();
    ids(4).forEach((id) => history.record(id));
    // Most recent first: t3 t2 | t1 (rank 3) t0 (rank 4), so t0 has 16 of 25.
    const random = seeded(7);
    const picks = Array.from({ length: 20_000 }, () => pickTrack(ids(4), history, random));
    expect(new Set(picks)).toEqual(new Set(["t0", "t1"]));
    expect(picks.filter((id) => id === "t0").length / picks.length).toBeCloseTo(16 / 25, 1);
  });

  it("gives all unplayed tracks the same, highest weight", () => {
    const history = new PlayHistory();
    history.record("t0");
    const random = seeded(3);
    const picks = Array.from({ length: 30_000 }, () => pickTrack(ids(4), history, random));
    expect(picks).not.toContain("t0");
    for (const id of ["t1", "t2", "t3"]) expect(picks.filter((p) => p === id).length / 30_000).toBeCloseTo(1 / 3, 1);
  });

  it("shares history between scenes with different filters", () => {
    const history = new PlayHistory();
    history.record("shared");
    for (let seed = 0; seed < 50; seed++) expect(pickTrack(["shared", "other"], history, seeded(seed))).toBe("other");
  });
});
