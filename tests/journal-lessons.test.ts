import { describe, expect, it, vi } from "vitest";
import { analyzeSeason, analyzeWeek, bestLineup } from "@/lib/journal/lessons";
import { runSnapshotJob, type FplSource } from "@/lib/journal/service";
import type { JournalStore } from "@/lib/journal/types";
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";
import { said } from "./helpers/lesson-text";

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
    expect(said(result.lessons[0])).toContain("감점 이적 | -4점 | 선수 점수 비교 기록 없음");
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
    expect(season.lessons.map((lesson) => lesson.kind)).toEqual(["s-short"]);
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
    expect(season.outs.samePeriod).toBe(false);
    expect(said(season.lessons[0])).not.toContain("내보낸 선수 ");
    expect(said(season.lessons[0])).toContain("[비교 제외]");
    expect(season.outs.perWeek).toBe(3);
    expect(season.hits).toEqual({ total: 32, weeks: 8 });
    expect(season.lessons).toHaveLength(3);
    for (const lesson of season.lessons) expect(`${said(lesson)} ${said(lesson, "en")}`).not.toMatch(/잘못|wrong/i);
  });
});

describe("snapshot job keeps dropped players' points", () => {
  it("records them from the same live ledger without extra FPL calls", async () => {
    const saved: Array<{ gw: number; snapshot: WeeklySnapshot }> = [{ gw: 1, snapshot: week(1) }];
    const store = {
      listProfiles: async () => [{ userId: "u1", teamId: 111 }],
      savedGws: async () => saved.map((row) => row.gw),
      squadsOf: async () => saved.map((row) => ({ gw: row.gw, starters: row.snapshot.starters, bench: row.snapshot.bench })),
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

describe("review follow-ups", () => {
  const bought = (count: number, gwOfRecord: (index: number) => boolean) =>
    Array.from({ length: count + 1 }, (_, index) => {
      const ids = IDS.map((id) => (id === 9 && index ? 100 + index : id));
      const players = squad(ids).map((player) => (player.id >= 100 && !gwOfRecord(index) ? { ...player, id: -1 } : player));
      return week(index + 1, { ids, players });
    });

  it("waits for enough players with recorded points, not just enough transfers", () => {
    const season = analyzeSeason(bought(7, (index) => index <= 3));
    expect(season.ins.count).toBe(7);
    expect(season.lessons.some((lesson) => lesson.kind.startsWith("s-transfer"))).toBe(false);
  });

  it("compares bought and sold only over the same recorded weeks", () => {
    const weeks = Array.from({ length: 8 }, (_, index) => {
      const ids = IDS.map((id) => (id === 9 ? 100 + index : id));
      // Every earlier occupant of the slot keeps being recorded.
      const watch = Array.from({ length: index }, (_, back) => ({ id: 100 + back, name: "gone", points: 3, minutes: 90 }));
      return week(index + 1, { ids, watch });
    });
    const season = analyzeSeason(weeks);
    expect(season.outs.samePeriod).toBe(true);
    expect(said(season.lessons[0])).toContain("내보낸 선수 3.0");
  });

  it("says level with the average instead of 0 above it", () => {
    const level = week(1, { points: 45, benchPoints: 0, scores: { 2: 5 } });
    const [lesson] = analyzeWeek(level, map([level])).lessons;
    expect(lesson).toMatchObject({ kind: "average-even", title: { ko: "평균과 같은 주" }, value: { ko: "0점", en: "0" }, action: null });
  });

  it("marks a vice-captain stand-in and does not praise the pick", () => {
    const players = squad(IDS, { 7: 12 }).map((player) => (player.id === 6 ? { ...player, multiplier: 0, points: 0 } : player.id === 7 ? { ...player, multiplier: 2 } : player));
    const current = week(1, { players, benchPoints: 0 });
    const result = analyzeWeek(current, map([current]));
    expect(result.captain).toMatchObject({ name: "Fake7", vice: true, gap: 0 });
    expect(result.lessons.map((lesson) => lesson.kind)).not.toContain("captain-top");
    expect(result.lessons[0]).toMatchObject({ kind: "captain-vice", title: { en: "Vice-captain stepped in" }, value: { ko: "12점 ×2", en: "12 ×2" } });
  });

  it("does not say a player beat the captain when the vice-captain stood in, and leaves the week out of the season captain numbers", () => {
    const players = squad(IDS, { 9: 20 }).map((player) => (player.id === 6 ? { ...player, multiplier: 0, points: 0 } : player.id === 7 ? { ...player, multiplier: 3 } : player));
    const stood = week(1, { players, chip: "3xc" });
    const lessons = analyzeWeek(stood, map([stood])).lessons;
    expect(lessons.map((lesson) => lesson.kind)).not.toContain("captain-gap");
    expect(lessons.find((lesson) => lesson.kind === "captain-vice")).toMatchObject({ title: { en: "Vice-captain stepped in" }, value: { ko: "2점 ×3", en: "2 ×3" } });
    expect(analyzeSeason([stood, week(2)]).captain).toMatchObject({ weeks: 1 });
  });

  it("reads saved squads only when a week is built, and omits watch when that read fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved: WeeklySnapshot[] = [];
    const squadsOf = vi.fn(async () => {
      throw new Error("read failed");
    });
    const store = {
      listProfiles: async () => [{ userId: "u1", teamId: 111 }],
      savedGws: async () => [],
      squadsOf,
      saveSnapshot: async (_user: string, _gw: number, snapshot: unknown) => {
        saved.push(snapshot as WeeklySnapshot);
      }
    } as unknown as JournalStore;
    const row = { event: 2, points: 1, total_points: 1, overall_rank: 1, event_transfers: 0, event_transfers_cost: 0, points_on_bench: 0 };
    const fpl = (rows: (typeof row)[]): FplSource => ({
      events: async () => [{ id: 2, finished: true }],
      history: async () => ({ current: rows, chips: [] }),
      picks: async () => ({ picks: [{ element: 1, position: 1, multiplier: 2, isCaptain: true }], autoSubs: [] }),
      fixtures: async () => [],
      catalog: async () => ({ players: [], teams: [] }),
      live: async () => []
    });
    await runSnapshotJob(store, fpl([]));
    expect(squadsOf).not.toHaveBeenCalled();
    expect(await runSnapshotJob(store, fpl([row]))).toEqual({ users: 1, saved: 1, failed: 0 });
    expect(squadsOf).toHaveBeenCalledTimes(1);
    expect("watch" in saved[0]).toBe(false);
    spy.mockRestore();
  });
});
