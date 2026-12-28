import { describe, expect, it, vi } from "vitest";
import { analyzeSeason, analyzeWeek, bestLineup } from "@/lib/journal/lessons";
import { runSnapshotJob, type FplSource } from "@/lib/journal/service";
import type { JournalStore } from "@/lib/journal/types";
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";

/** A made-up squad: ids 1-15, slots in order (2 GK, 5 DEF, 5 MID, 3 FWD across the fifteen). */
const TYPES = [1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 1, 2, 3, 4];
function squad(ids: number[], points: Record<number, number> = {}): SnapshotPlayer[] {
  return ids.map((id, index) => ({
    id,
    name: `Fake${id}`,
    team: "AAA",
    type: TYPES[index],
    slot: index + 1,
    multiplier: index === 5 ? 2 : index < 11 ? 1 : 0,
    isCaptain: index === 5,
    isVice: index === 6,
    points: points[id] ?? 2,
    minutes: 90,
    fixtures: []
  }));
}

const IDS = Array.from({ length: 15 }, (_, index) => index + 1);
function week(gw: number, extra: Partial<WeeklySnapshot> & { ids?: number[]; scores?: Record<number, number> } = {}): WeeklySnapshot {
  const { ids = IDS, scores, ...rest } = extra;
  const players = squad(ids, scores);
  return {
    gw, points: 40, totalPoints: 40 * gw, overallRank: 100, transfers: 0, transferCost: 0, benchPoints: 8, chip: null,
    captain: ids[5], starters: ids.slice(0, 11), bench: ids.slice(11), fixtures: [], average: 45, autoSubs: [], players,
    ...rest
  };
}
const map = (items: WeeklySnapshot[]) => new Map(items.map((item) => [item.gw, item]));

describe("week analysis", () => {
  it("computes average gap, captain gap and the hindsight lineup", () => {
    const current = week(2, { scores: { 9: 14, 15: 9 } });
    const result = analyzeWeek(current, map([current]));
    expect(result.vsAverage).toBe(-5);
    expect(result.captain).toMatchObject({ name: "Fake6", points: 2, bestName: "Fake9", bestPoints: 14, gap: 12 });
    // Fake9 14 (captained, doubled) + Fake15 9 + nine others at 2.
    expect(result.best).toMatchObject({ points: 14 * 2 + 9 + 9 * 2, diff: 14 * 2 + 9 + 18 - 40 });
    expect(result.transfers).toBeNull();
  });

  it("keeps formation rules: a second goalkeeper never starts", () => {
    const result = bestLineup(squad(IDS, { 1: 10, 12: 10 }), null)!;
    expect(result.points).toBe(10 * 2 + 10 * 2);
    expect(bestLineup(squad(IDS), "bboost")!.points).toBe(15 * 2 + 2);
    expect(bestLineup(squad(IDS), "3xc")!.points).toBe(11 * 2 + 2 * 2);
    expect(bestLineup(squad(IDS).slice(0, 11), null)).toBeNull();
  });

  it("lists bought and sold players, with the sold one's points only when recorded", () => {
    const next = IDS.map((id) => (id === 9 ? 99 : id));
    const before = week(1);
    const plain = week(2, { ids: next, transferCost: 4, scores: { 99: 7 } });
    const result = analyzeWeek(plain, map([before, plain]));
    expect(result.transfers).toEqual({ ins: [{ name: "Fake99", points: 7 }], outs: [{ name: "Fake9", points: null }] });
    expect(result.lessons[0].ko).toContain("감점 4점");
    expect(result.lessons.length).toBeLessThanOrEqual(2);
    const watched = { ...plain, watch: [{ id: 9, name: "Fake9", points: 5, minutes: 90 }] };
    expect(analyzeWeek(watched, map([before, watched])).transfers!.outs).toEqual([{ name: "Fake9", points: 5 }]);
  });

  it("leaves everything null for an old snapshot without player detail", () => {
    const old = week(1, { players: undefined, autoSubs: undefined, average: undefined });
    expect(analyzeWeek(old, map([old]))).toMatchObject({ vsAverage: null, captain: null, autoSubs: null, best: null, transfers: null });
  });
});

describe("season lessons", () => {
  it("draws no lesson from a small sample", () => {
    const season = analyzeSeason([week(1), week(2, { ids: IDS.map((id) => (id === 9 ? 99 : id)) })]);
    expect(season.enough).toBe(false);
    expect(season.lessons).toEqual([]);
    expect(season.ins.count).toBe(1);
  });

  it("gives at most three lessons once there is enough data, without blaming a result", () => {
    const weeks = Array.from({ length: 8 }, (_, index) => {
      const ids = IDS.map((id) => (id === 9 ? 100 + index : id));
      return week(index + 1, { ids, benchPoints: 12, transferCost: 4, scores: { 2: 12 }, watch: index ? [{ id: 99 + index, name: "gone", points: 3, minutes: 90 }] : [] });
    });
    const season = analyzeSeason(weeks);
    // Six buys count two weeks (2 then 3 after being sold), the last one only its own week: 32 / 13.
    expect(season.ins).toEqual({ count: 7, perWeek: 2.5 });
    expect(season.outs.perWeek).toBe(3);
    expect(season.hits).toEqual({ total: 32, weeks: 8 });
    expect(season.lessons).toHaveLength(3);
    for (const line of season.lessons) expect(`${line.ko} ${line.en}`).not.toMatch(/잘못|wrong/i);
  });
});

describe("snapshot job keeps dropped players' points", () => {
  it("records them from the same live ledger without extra FPL calls", async () => {
    const saved: Array<{ gw: number; snapshot: WeeklySnapshot }> = [{ gw: 1, snapshot: week(1) }];
    const store = {
      listProfiles: async () => [{ userId: "u1", teamId: 111 }],
      savedGws: async () => saved.map((row) => row.gw),
      snapshotsOf: async () => saved,
      saveSnapshot: async (_user: string, gw: number, snapshot: unknown) => {
        saved.push({ gw, snapshot: snapshot as WeeklySnapshot });
      }
    } as unknown as JournalStore;
    const picks = vi.fn(async (_team: number, gw: number) => ({
      picks: IDS.map((id, index) => ({ element: id === 9 ? 99 : id === 10 && gw === 3 ? 98 : id, position: index + 1, multiplier: index < 11 ? 1 : 0, isCaptain: index === 5 })),
      autoSubs: []
    }));
    const live = vi.fn(async () => [...IDS, 98, 99].map((id) => ({ id, points: id, minutes: 90, explain: [] })));
    const history = vi.fn(async () => ({
      current: [2, 3].map((event) => ({ event, points: 1, total_points: 1, overall_rank: 1, event_transfers: 1, event_transfers_cost: 0, points_on_bench: 0 })),
      chips: []
    }));
    const fpl: FplSource = {
      events: async () => [1, 2, 3].map((id) => ({ id, finished: true })),
      history,
      picks,
      fixtures: async () => [],
      catalog: async () => ({ players: [{ id: 9, name: "Fake9", team: 1, type: 3 }], teams: [] }),
      live
    };
    await runSnapshotJob(store, fpl);
    expect(saved[1].snapshot.watch).toEqual([{ id: 9, name: "Fake9", points: 9, minutes: 90 }]);
    // GW3 also follows the player dropped a week earlier.
    expect(saved[2].snapshot.watch!.map((item) => item.id).sort((a, b) => a - b)).toEqual([9, 10]);
    expect([history.mock.calls.length, picks.mock.calls.length, live.mock.calls.length]).toEqual([1, 2, 2]);
  });
});
