import { describe, expect, it, vi } from "vitest";
import { analyzeSeason, analyzeWeek } from "@/lib/journal/lessons";
import { said } from "./helpers/lesson-text";
import { buildMarket, type SnapshotMarket } from "@/lib/journal/market";
import { runMarketBackfill, runSnapshotJob, type FplSource } from "@/lib/journal/service";
import type { JournalStore } from "@/lib/journal/types";
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";
import { client, compare, insideRepository, main, restore, undo } from "@/scripts/journal-market.mjs";

/** Made-up players. 1-15 are the squad; 20+ are outside it. Type by id: GK 1,12; DEF 2-5,13; MID 6-9,14; FWD 10,11,15. */
const TYPES = [1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 1, 2, 3, 4];
const CLUB = (id: number) => (id <= 15 ? ((id - 1) % 5) + 1 : id === 22 ? 1 : 6);
const CATALOG = [
  ...TYPES.map((type, index) => ({ id: index + 1, name: `Fake${index + 1}`, team: CLUB(index + 1), type, price: 60, costChangeEvent: 0 })),
  { id: 20, name: "Hot", team: 6, type: 3, price: 61, costChangeEvent: 1 },
  { id: 21, name: "Surprise", team: 6, type: 3, price: 55, costChangeEvent: 0 },
  { id: 22, name: "Fullclub", team: 1, type: 3, price: 50, costChangeEvent: 0 },
  { id: 23, name: "Dear", team: 6, type: 3, price: 130, costChangeEvent: 0 }
];
const TEAMS = [1, 2, 3, 4, 5, 6].map((id) => ({ id, short: `C${id}` }));
const live = (scores: Record<number, number>) => CATALOG.map((player) => ({ id: player.id, points: scores[player.id] ?? 2, minutes: 90, explain: [] }));

describe("market slice", () => {
  const prior: Array<Record<string, number>> = [{ "20": 9, "22": 8, "23": 12 }, { "20": 9 }];
  const built = () => buildMarket({ squadIds: [1, 6], players: CATALOG, teams: TEAMS, live: live({ 20: 12, 21: 15, 1: 0 }), prior, current: true, bank: 5 })!;

  it("keeps non-zero scores, deadline prices and the leaders per position", () => {
    const market = built();
    expect(market.scores["21"]).toBe(15);
    expect("1" in market.scores).toBe(false);
    expect(market.squad).toEqual({ "1": 60, "6": 60 });
    expect(market.hot.find((player) => player.id === 20)).toMatchObject({ price: 60, prior: 18, points: 12, team: "C6" });
    expect(market.top.map((player) => player.id)).toEqual([21, 20]);
    expect(market).toMatchObject({ priceAt: "deadline", hotWeeks: 2, bank: 5 });
  });

  it("uses today's price for a later fill, has no form list without earlier weeks, and needs prices", () => {
    const later = buildMarket({ squadIds: [1], players: CATALOG, teams: TEAMS, live: live({}), prior: [], current: false })!;
    expect(later).toMatchObject({ priceAt: "later", hot: [], hotWeeks: 0 });
    expect("bank" in later).toBe(false);
    expect(buildMarket({ squadIds: [], players: [{ id: 1, name: "a", team: 1, type: 1 }], teams: [], live: [], prior: [], current: true })).toBeUndefined();
  });

  it("stays within a few KB for a full-size week", () => {
    const players = Array.from({ length: 800 }, (_, index) => ({ id: index + 1, name: `Player${index}`, team: (index % 20) + 1, type: (index % 4) + 1, price: 50 }));
    const scores = players.map((player) => ({ id: player.id, points: player.id <= 320 ? (player.id % 15) + 1 : 0 }));
    const market = buildMarket({ squadIds: players.slice(0, 15).map((p) => p.id), players, teams: TEAMS, live: scores, prior: [{ "1": 3 }, { "2": 4 }], current: true })!;
    expect(JSON.stringify(market).length).toBeLessThan(8000);
  });
});

const IDS = Array.from({ length: 15 }, (_, index) => index + 1);
function squad(ids: number[], scores: Record<number, number>, absent: number[] = []): SnapshotPlayer[] {
  return ids.map((id, index) => ({
    id,
    name: CATALOG.find((player) => player.id === id)!.name,
    team: `C${CLUB(id)}`,
    type: TYPES[index],
    slot: index + 1,
    multiplier: index === 5 ? 2 : index < 11 ? 1 : 0,
    isCaptain: index === 5,
    isVice: index === 6,
    points: scores[id] ?? 2,
    minutes: absent.includes(id) ? 0 : 90,
    fixtures: []
  }));
}
/** Fake ledger: player 20 scores well every week, 21 only when told to. */
function week(gw: number, extra: Partial<WeeklySnapshot> & { ids?: number[]; scores?: Record<number, number>; absent?: number[]; before?: number } = {}): WeeklySnapshot {
  const { ids = IDS, scores = {}, absent, before = gw - 1, ...rest } = extra;
  const all = { 20: 9, ...scores };
  const market: SnapshotMarket = buildMarket({
    squadIds: ids,
    players: CATALOG,
    teams: TEAMS,
    live: live(all),
    prior: Array.from({ length: Math.min(before, 4) }, () => ({ "20": 9, "9": 1, "1": 2 })),
    current: true
  })!;
  return {
    gw, points: 40, totalPoints: 40 * gw, overallRank: 100, transfers: 0, transferCost: 0, benchPoints: 6, chip: null,
    captain: ids[5], starters: ids.slice(0, 11), bench: ids.slice(11), fixtures: [], average: 40, autoSubs: [], players: squad(ids, all, absent), market,
    ...rest
  };
}
const map = (items: WeeklySnapshot[]) => new Map(items.map((item) => [item.gw, item]));
const kindsText = (snapshot: WeeklySnapshot, byGw: Map<number, WeeklySnapshot>) => analyzeWeek(snapshot, byGw).lessons.map((lesson) => said(lesson)).join(" / ");

describe("missed high scorers", () => {
  it("splits form from surprise, and keeps price, position and the club limit", () => {
    const current = week(5, { scores: { 20: 12, 21: 15, 22: 14, 23: 20, 9: 1 } });
    // Three of club C1 already (ids 1, 6, 11): another one only fits by giving up one of them.
    const missed = analyzeWeek(current, map([current])).missed!;
    expect(missed.known).toMatchObject([{ name: "Hot", price: 60, out: "Fake6", prior: 36 }]);
    expect(missed.surprise.map((player) => player.name)).toEqual(["Surprise", "Fullclub"]);
    expect(missed.surprise.find((player) => player.name === "Fullclub")!.out).toBe("Fake6");
    expect([...missed.known, ...missed.surprise].map((player) => player.name)).not.toContain("Dear");
    expect(missed.plain).toEqual([]);
  });

  it("does not sort into known and surprise without two earlier weeks", () => {
    const current = week(2, { scores: { 21: 15 } });
    const missed = analyzeWeek(current, map([current])).missed!;
    expect(missed.known).toEqual([]);
    expect(missed.surprise).toEqual([]);
    expect(missed.plain[0].name).toBe("Surprise");
    expect(kindsText(current, map([current]))).not.toContain("예상 밖");
  });

  it("never words a surprise as a mistake", () => {
    const current = week(5, { scores: { 20: 1, 21: 15 } });
    const lesson = analyzeWeek(current, map([current])).lessons.find((item) => said(item).includes("Surprise"))!;
    expect(`${said(lesson)} ${said(lesson, "en")}`).not.toMatch(/놓|잘못|missed|wrong|should/i);
    expect(lesson.kind).toBe("surprise");
  });

  it("leaves the group out when the record has no market", () => {
    const old = { ...week(3), market: undefined };
    expect(analyzeWeek(old, map([old])).missed).toBeNull();
  });
});

describe("transfer results", () => {
  const swapped = IDS.map((id) => (id === 9 ? 21 : id));
  it("nets the hit off and follows both players for up to three weeks, using the week scores", () => {
    const weeks = [week(1), week(2, { ids: swapped, transferCost: 4, scores: { 21: 10, 9: 1 } }), week(3, { ids: swapped, scores: { 21: 6, 9: 1 } }), week(4, { ids: swapped, scores: { 21: 2, 9: 3 } })];
    const byGw = map(weeks);
    expect(analyzeWeek(weeks[1], byGw).transferResult).toEqual({ chip: null, inPoints: 10, outPoints: 1, net: 5, later: { weeks: 3, net: 9 } });
    expect(kindsText(weeks[1], byGw)).toContain("+5점 | 들인 Surprise 10, 내보낸 Fake9 1 | [감점 4점 반영]");
    expect(kindsText(weeks[3], byGw)).toContain("+9점 | GW2 Surprise, 내보낸 선수 대비 | [감점 반영]");
  });

  it("keeps wildcard and free hit weeks apart", () => {
    const weeks = [week(1), week(2, { ids: swapped, chip: "freehit", scores: { 21: 10 } }), week(3)];
    const result = analyzeWeek(weeks[1], map(weeks));
    expect(result.transferResult).toMatchObject({ chip: "freehit", later: null });
    expect(result.lessons.map((lesson) => lesson.kind)).toContain("chip-freehit");
    expect(analyzeSeason(weeks).net).toBeNull();
  });
});

describe("sold players and repeated advice", () => {
  it("never offers a player sold that week as a missed one, in the saved slice or on screen", () => {
    expect(buildMarket({ squadIds: [1], players: CATALOG, teams: TEAMS, live: live({ 21: 15 }), prior: [{ "21": 9 }], current: true, soldIds: [21] })!.top).toEqual([]);
    const before = week(4, { ids: IDS.map((id) => (id === 9 ? 21 : id)) });
    const current = week(5, { scores: { 21: 15 } });
    const missed = analyzeWeek(current, map([before, current])).missed!;
    expect([...missed.known, ...missed.surprise, ...missed.plain].map((player) => player.name)).not.toContain("Surprise");
    expect(current.market!.top.map((player) => player.name)).toContain("Surprise");
  });

  it("does not repeat an action sentence within six weeks", () => {
    const weeks = Array.from({ length: 8 }, (_, index) => week(index + 1, { benchPoints: 14, scores: { 20: 12, 13: 11, 8: 14 }, absent: [2] }));
    const byGw = map(weeks);
    const actions = weeks.map((item) => analyzeWeek(item, byGw).lessons.flatMap((lesson) => (lesson.action ? [lesson.action.ko] : [])));
    expect(actions.flat().length).toBeGreaterThan(2);
    for (let index = 1; index < actions.length; index += 1) {
      const recent = actions.slice(Math.max(0, index - 6), index).flat();
      for (const action of actions[index]) expect(recent).not.toContain(action);
    }
  });
});

describe("auto substitutions", () => {
  it("counts the starter FPL moved to the bench as absent and credits only his replacement", () => {
    // Fake2 did not play: he now sits in slot 13 and Fake13 holds his place.
    const ids = IDS.map((id) => (id === 2 ? 13 : id === 13 ? 2 : id));
    const current = week(1, { ids, scores: { 13: 7, 2: 0 }, absent: [2], autoSubs: [{ in: 13, out: 2 }], average: undefined });
    const players = current.players!.map((player, index) => ({ ...player, type: TYPES[index] }));
    const lesson = analyzeWeek({ ...current, players }, map([{ ...current, players }])).lessons.find((item) => item.kind.startsWith("noshow"))!;
    expect(said(lesson)).toContain("선발 1명 결장 | 교체로 +7점 | Fake2 결장");
  });
});

describe("varied lessons", () => {
  const weeks = Array.from({ length: 8 }, (_, index) => week(index + 1, { benchPoints: 14, scores: { 20: 12, 13: 11, 8: 14, 21: index % 2 ? 13 : 1 }, absent: index % 3 === 0 ? [2] : [] }));
  const byGw = map(weeks);

  it("gives one to four lessons and does not tell the same kind two weeks running", () => {
    const first = weeks.map((item) => analyzeWeek(item, byGw).lessons.map((lesson) => lesson.kind));
    // Only the big-week line, which leaves the average out, may stand alone.
    for (const kinds of first) {
      expect(kinds.length).toBeGreaterThanOrEqual(kinds.includes("good") ? 1 : 2);
      expect(kinds.length).toBeLessThanOrEqual(4);
    }
    // The same situation every week must not read the same every week.
    for (let index = 1; index < first.length; index += 1) {
      expect(first[index].filter((kind) => first[index - 1].includes(kind)).length).toBeLessThan(first[index].length);
    }
    expect(new Set(first.flat()).size).toBeGreaterThanOrEqual(5);
  });

  it("is the same whichever week is asked first, and never blames", () => {
    const forwards = weeks.map((item) => analyzeWeek(item, map(weeks)).lessons);
    const fresh = map(weeks);
    expect([...weeks].reverse().map((item) => analyzeWeek(item, fresh).lessons).reverse()).toEqual(forwards);
    for (const lesson of forwards.flat()) expect(`${said(lesson)} ${said(lesson, "en")}`).not.toMatch(/잘못|wrong/i);
  });

  it("names the bench players when it talks about the bench", () => {
    const current = week(1, { benchPoints: 14, scores: { 13: 11 }, average: undefined });
    const lesson = analyzeWeek(current, map([current])).lessons.find((item) => item.kind === "bench")!;
    expect(said(lesson)).toContain("11점 | Fake13");
  });

  it("says nothing it has no record for", () => {
    const bare = { ...week(1), players: undefined, market: undefined, autoSubs: undefined, average: undefined };
    expect(analyzeWeek(bare, map([bare])).lessons).toEqual([]);
  });

  it("adds the position most often missed once there are enough weeks", () => {
    expect(analyzeSeason(weeks).missed).toMatchObject({ type: 3 });
    expect(analyzeSeason(weeks.slice(0, 4)).missed).toBeNull();
  });
});

const OLD: Record<string, unknown> = { gw: 3, points: 50, custom: { keep: true }, starters: IDS.slice(0, 11), bench: IDS.slice(11), players: [], fixtures: [{ id: 1 }] };
function backfillFixture(rows: Record<string, Array<{ gw: number; snapshot: Record<string, unknown> }>>) {
  const saves = vi.fn(async (user: string, gw: number, snapshot: unknown, _expected?: unknown) => {
    rows[user].find((row) => row.gw === gw)!.snapshot = snapshot as Record<string, unknown>;
  });
  const store = {
    listProfiles: async () => Object.keys(rows).map((userId, index) => ({ userId, teamId: 100 + index })),
    snapshotsOf: async (userId: string) => structuredClone(rows[userId]),
    updateSnapshot: async (userId: string, gw: number, snapshot: unknown, expected: unknown) => {
      if (!rows[userId].some((row) => row.gw === gw)) return false;
      await saves(userId, gw, snapshot, expected);
      return true;
    }
  } as unknown as JournalStore;
  const fpl = {
    events: vi.fn(async () => [1, 2, 3, 4, 5, 6].map((id) => ({ id, finished: true, is_current: id === 6 }))),
    catalog: vi.fn(async () => ({ players: CATALOG, teams: TEAMS })),
    live: vi.fn(async (gw: number) => live({ 20: gw })),
    history: vi.fn(),
    picks: vi.fn(),
    fixtures: vi.fn(async () => [])
  };
  return { store, fpl: fpl as unknown as FplSource, spies: fpl, saves };
}

describe("market backfill", () => {
  const rows = (): Record<string, Array<{ gw: number; snapshot: Record<string, unknown> }>> => ({ a: [{ gw: 3, snapshot: { ...OLD } }, { gw: 6, snapshot: { ...OLD, gw: 6 } }], b: [{ gw: 3, snapshot: { ...OLD } }] });

  it("only reads on a dry run and reports the live calls", async () => {
    const { store, fpl, spies, saves } = backfillFixture(rows());
    const result = await runMarketBackfill(store, fpl);
    // Weeks 3 and 6 and the up to four weeks before each: 1-6.
    expect(result).toMatchObject({ dryRun: true, targets: 3, byGw: { "3": 2, "6": 1 }, liveCalls: 6, written: 0 });
    for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    expect(saves).not.toHaveBeenCalled();
  });

  it("appends one key, fetches each week once, never asks for member data, and is safe to run twice", async () => {
    const data = rows();
    const { store, fpl, spies, saves } = backfillFixture(data);
    const result = await runMarketBackfill(store, fpl, { write: true });
    expect(result).toMatchObject({ written: 3, failed: 0 });
    expect(spies.live.mock.calls.map(([gw]) => gw).sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(spies.history).not.toHaveBeenCalled();
    expect(spies.picks).not.toHaveBeenCalled();
    for (const call of saves.mock.calls) expect(call[3]).toEqual({ totalPoints: null, hotWeeks: null });
    const { market, ...rest } = data.a[0].snapshot;
    expect(rest).toEqual(OLD);
    expect(market).toMatchObject({ v: 1, priceAt: "later", hotWeeks: 2 });
    expect(data.a[1].snapshot.market).toMatchObject({ priceAt: "deadline", hotWeeks: 4 });

    const before = structuredClone(data);
    expect(await runMarketBackfill(store, fpl, { write: true })).toMatchObject({ targets: 0, written: 0 });
    expect(data).toEqual(before);
  });

  it("does not bring back a row removed after the read", async () => {
    const data = rows();
    const { store, fpl, spies } = backfillFixture(data);
    spies.catalog.mockImplementation(async () => {
      data.b.length = 0;
      return { players: CATALOG, teams: TEAMS };
    });
    expect(await runMarketBackfill(store, fpl, { write: true })).toMatchObject({ written: 2, skipped: 1, failed: 0 });
    expect(data.b).toEqual([]);
  });

  it("rebuilds a week the job saved without the earlier weeks' form, keeping its bank", async () => {
    const stale = { v: 1, scores: {}, priceAt: "deadline", squad: {}, squadPrior: {}, top: [], hot: [], hotWeeks: 0, bank: 9 };
    const data = { a: [{ gw: 3, snapshot: { ...OLD, market: stale } as Record<string, unknown> }, { gw: 1, snapshot: { ...OLD, gw: 1, market: stale } as Record<string, unknown> }] };
    const { store, fpl } = backfillFixture(data);
    expect(await runMarketBackfill(store, fpl, { write: true })).toMatchObject({ targets: 1, written: 1 });
    expect(data.a[0].snapshot.market).toMatchObject({ hotWeeks: 2, bank: 9 });
    expect(data.a[1].snapshot.market).toEqual(stale);
  });

  it("leaves a player sold that week out of the saved lists", async () => {
    const data = { a: [{ gw: 2, snapshot: { ...OLD, gw: 2, starters: [...IDS.slice(0, 10), 20] } as Record<string, unknown> }, { gw: 3, snapshot: { ...OLD } }] };
    const { store, fpl } = backfillFixture(data);
    await runMarketBackfill(store, fpl, { write: true, gws: [3] });
    const market = data.a[1].snapshot.market as SnapshotMarket;
    expect([...market.top, ...market.hot].map((player) => player.id)).not.toContain(20);
  });

  it("gives the same value when written in stages", async () => {
    const all = rows();
    const staged = rows();
    const one = backfillFixture(all);
    await runMarketBackfill(one.store, one.fpl, { write: true });
    const two = backfillFixture(staged);
    await runMarketBackfill(two.store, two.fpl, { write: true, gws: [6] });
    await runMarketBackfill(two.store, two.fpl, { write: true, limit: 1 });
    await runMarketBackfill(two.store, two.fpl, { write: true });
    expect(staged).toEqual(all);
  });
});

describe("snapshot job stores market", () => {
  it("takes earlier scores from what it just built, with one live call per week and no extra member calls", async () => {
    const saved: WeeklySnapshot[] = [];
    const store = {
      listProfiles: async () => [{ userId: "u1", teamId: 1 }],
      savedGws: async () => [],
      squadsOf: async () => [],
      saveSnapshot: async (_u: string, _gw: number, snapshot: unknown) => void saved.push(snapshot as WeeklySnapshot)
    } as unknown as JournalStore;
    const fpl = {
      events: vi.fn(async () => [1, 2, 3].map((id) => ({ id, finished: true, is_current: id === 3 }))),
      history: vi.fn(async () => ({ current: [1, 2, 3].map((event) => ({ event, points: 1, total_points: 1, overall_rank: 1, event_transfers: 0, event_transfers_cost: 0, points_on_bench: 0, bank: 7 })), chips: [] })),
      picks: vi.fn(async () => ({ picks: [{ element: 1, position: 1, multiplier: 2, isCaptain: true }], autoSubs: [] })),
      fixtures: vi.fn(async () => []),
      catalog: vi.fn(async () => ({ players: CATALOG, teams: TEAMS })),
      live: vi.fn(async (gw: number) => live({ 20: gw + 6 }))
    };
    await runSnapshotJob(store, fpl);
    expect(saved.map((item) => item.market!.hotWeeks)).toEqual([0, 1, 2]);
    expect(saved[2].market).toMatchObject({ priceAt: "deadline", bank: 7 });
    expect(saved[2].market!.hot.find((player) => player.id === 20)!.prior).toBe(15);
    expect([fpl.history, fpl.picks, fpl.live, fpl.catalog].map((spy) => spy.mock.calls.length)).toEqual([1, 3, 3, 1]);
  });
});

describe("backup, verify and undo script", () => {
  const table = [
    { user_id: "a", gw: 1, saved_at: "t1", snapshot: { gw: 1, points: 2, market: { v: 1 } } },
    { user_id: "a", gw: 2, saved_at: "t2", snapshot: { gw: 2, points: 3 } }
  ];
  const fake = () => {
    const rows = structuredClone(table);
    const fetchImpl = vi.fn(async (url: string, init: RequestInit = {}) => {
      const query = new URL(url).searchParams;
      if (init.method === "PATCH") {
        const row = rows.find((item) => item.gw === Number(query.get("gw")!.slice(3)))!;
        const body = JSON.parse(init.body as string);
        expect(Object.keys(body)).toEqual(["snapshot"]);
        row.snapshot = body.snapshot;
        return new Response(null, { status: 204 });
      }
      return Response.json(rows.slice(Number(query.get("offset")), Number(query.get("offset")) + 1));
    });
    return { rows, db: client({ url: "http://fake", key: "k", fetchImpl }) };
  };

  it("removes only the new key, and only with --write", async () => {
    const { rows, db } = fake();
    expect(await undo(db, false)).toMatchObject({ targets: 1, removed: 0 });
    expect(rows).toEqual(table);
    await undo(db, true);
    expect(rows[0].snapshot).toEqual({ gw: 1, points: 2 });
    expect(compare(table, await db.rows())).toMatchObject({ changed: 0, missing: 0, withMarket: 0 });
  });

  it("restores changed values but not rows saved again since the backup", async () => {
    const { rows, db } = fake();
    rows[0].snapshot = { gw: 1, points: 99 };
    rows[1].snapshot = { gw: 2, points: 99 };
    rows[1].saved_at = "later";
    expect(await restore(db, table, false)).toMatchObject({ targets: 1, restored: 0 });
    await restore(db, table, true);
    expect(rows[0].snapshot).toEqual(table[0].snapshot);
    expect(rows[1].snapshot).toEqual({ gw: 2, points: 99 });
  });

  it("never prints a broken key or an underlying error", async () => {
    const lines: string[] = [];
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Headers.append: fake-secret is an invalid header value");
    });
    const io = { fetchImpl, out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(await main(["undo"], { SUPABASE_URL: "http://fake", SUPABASE_SERVICE_ROLE_KEY: "fake-sec\nret" }, io)).toBe(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await main(["undo"], { SUPABASE_URL: "http://fake", SUPABASE_SERVICE_ROLE_KEY: "fake-secret" }, io)).toBe(1);
    expect(lines.join(" ")).not.toMatch(/fake-sec|Headers/);
    expect(lines[0]).toContain("one line");
  });

  it("reports a changed value and refuses a backup path inside the public repository", () => {
    expect(compare(table, [{ ...table[0], snapshot: { gw: 1, points: 99 } }])).toMatchObject({ changed: 1, missing: 1 });
    expect(insideRepository("backup.json")).toBe(true);
    expect(insideRepository("../outside.json")).toBe(false);
  });
});
