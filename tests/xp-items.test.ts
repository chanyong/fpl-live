import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.fn();
let base: { bootstrap: any; fixtures: any[] } | null = null;
vi.mock("@/lib/fpl-client", () => ({ getEventLiveStats: (gw: number) => live(gw) }));
vi.mock("@/lib/public-data", () => ({ getBase: async () => base }));

import { fullSystemPromptFor, FULL_SYSTEM_PROMPT } from "@/lib/ai/full-input";
import { ITEMS_EXPLAINED, SYSTEM_PROMPT, systemPromptFor } from "@/lib/ai/input-bundle";
import { assumptionText } from "@/lib/recommend-text";
import { liveStatsSchema } from "@/lib/validators";
import { getItemsHistory, resetItemsHistory } from "@/lib/xp/items-history";
import { buildXpTable } from "@/lib/xp/model";
import { buildCaptainCandidates, captainTau, captainWeights, CAPTAIN_TAU, CAPTAIN_TAU_ITEMS } from "@/lib/xp/captain";
import { assumptionsFor, buildEntryRecommend } from "@/lib/xp/recommend";
import { getXpTable, itemsModelEnabled, resetXpTableCache } from "@/lib/xp/xp-table";

// Invented clubs and players; no FPL data.
const NOW = Date.parse("2026-09-10T00:00:00Z");
const TYPES = [1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 4];

const elements = () =>
  [1, 2, 3, 4].flatMap((team) =>
    TYPES.map((type, i) => ({
      id: team * 100 + i,
      team,
      element_type: type,
      status: "a",
      form: 4,
      points_per_game: 4,
      starts: 2,
      chance_of_playing_next_round: null as number | null,
      selected_by_percent: 10,
      now_cost: 100 - i
    }))
  );

const events = (checked: number) =>
  Array.from({ length: 38 }, (_, i) => ({
    id: i + 1,
    is_next: i + 1 === checked + 1,
    data_checked: i + 1 <= checked,
    deadline_time: i + 1 <= checked ? "2026-08-01T00:00:00Z" : `2026-10-${String(Math.min(28, i + 1)).padStart(2, "0")}T00:00:00Z`
  }));

const match = (id: number, event: number, h: number, a: number, finished = false) => ({
  id,
  event,
  team_h: h,
  team_a: a,
  team_h_difficulty: 3,
  team_a_difficulty: 3,
  finished,
  finished_provisional: finished
});

// GW3 is next. GW3: club 1 plays twice, club 4 not at all. GW4: one match each.
const fixtures = () => [
  match(1, 1, 1, 2, true),
  match(2, 1, 3, 4, true),
  match(3, 2, 1, 3, true),
  match(4, 2, 2, 4, true),
  match(5, 3, 1, 2),
  match(6, 3, 3, 1),
  match(7, 4, 1, 4),
  match(8, 4, 2, 3)
];

const stats = (gw: number) => ({
  elements: elements().map((e) => ({
    id: e.id,
    explain: fixtures()
      .filter((f) => f.event === gw && (f.team_h === e.team || f.team_a === e.team))
      .map((f) => ({ fixture: f.id })),
    stats: {
      minutes: 90,
      starts: 1,
      goals_scored: e.element_type === 4 ? 1 : 0,
      assists: e.element_type === 3 ? 1 : 0,
      saves: e.element_type === 1 ? 3 : 0,
      bonus: 0,
      yellow_cards: 0,
      red_cards: 0,
      own_goals: 0,
      penalties_saved: 0,
      penalties_missed: 0,
      defensive_contribution: 8,
      expected_goals: e.element_type === 4 ? 0.5 : 0.05,
      expected_assists: 0.1
    }
  }))
});

const world = (checked = 2) => ({
  bootstrap: {
    elements: elements(),
    teams: [1, 2, 3, 4].map((id) => ({ id, short_name: `T${id}`, strength_overall_home: 3, strength_overall_away: 3 })),
    events: events(checked)
  },
  fixtures: fixtures()
});

beforeEach(() => {
  resetItemsHistory();
  resetXpTableCache();
  live.mockReset().mockImplementation(async (gw: number) => stats(gw));
  base = world();
  vi.stubEnv("XP_MODEL", "items");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("on/off setting", () => {
  it("is off unless XP_MODEL is exactly items: xp1 table and no record reads", async () => {
    for (const value of [undefined, "", "xp1", "ITEMS"]) {
      resetXpTableCache();
      vi.stubEnv("XP_MODEL", value as string);
      const table = await getXpTable(NOW);
      expect(table?.modelVersion).toBe("xp1");
      expect(table).toEqual(buildXpTable(base!.bootstrap, base!.fixtures, NOW));
    }
    expect(live).not.toHaveBeenCalled();
    // Surrounding spaces are ignored, so a pasted "items " still switches it on.
    expect(itemsModelEnabled({ XP_MODEL: " items " })).toBe(true);
  });
});

describe("double and blank gameweeks", () => {
  it("adds two separately estimated matches and gives 0 without a match", async () => {
    const table = (await getXpTable(NOW))!;
    expect(table.modelVersion).toBe("items1");
    const forward = table.players.get(112)!;
    expect(forward.weeks[0].games).toHaveLength(2);
    expect(forward.next).toBeCloseTo(forward.weeks[0].games[0].xp + forward.weeks[0].games[1].xp, 10);
    // Two matches are worth clearly more than the single match of the following week.
    expect(forward.next).toBeGreaterThan(forward.weeks[1].xp * 1.5);
    const idle = table.players.get(412)!;
    expect(idle.weeks[0]).toMatchObject({ xp: 0, games: [] });
    expect(idle.weeks[1].xp).toBeGreaterThan(2);
  });

  it("applies the injury flag to the next gameweek only, but keeps a departed player at 0", async () => {
    const injured = base!.bootstrap.elements.find((e: any) => e.id === 112)!;
    injured.status = "i";
    injured.chance_of_playing_next_round = 0;
    base!.bootstrap.elements.find((e: any) => e.id === 113)!.status = "u";
    const table = (await getXpTable(NOW))!;
    expect(table.players.get(112)!.next).toBe(0);
    expect(table.players.get(112)!.weeks[1].xp).toBeGreaterThan(0);
    expect(table.players.get(113)!.weeks.every((week) => week.xp === 0)).toBe(true);
  });
});

describe("record reads", () => {
  const checkedEvents = (n: number) => events(n);

  it("reads each checked gameweek once: n at start, 0 afterwards, 1 per new gameweek", async () => {
    await Promise.all([getItemsHistory(checkedEvents(16)), getItemsHistory(checkedEvents(16))]);
    expect(live).toHaveBeenCalledTimes(16);
    await getItemsHistory(checkedEvents(16));
    expect(live).toHaveBeenCalledTimes(16);
    await getItemsHistory(checkedEvents(17));
    expect(live.mock.calls.slice(16)).toEqual([[17]]);
  });

  it("does not read again when the 10-minute table memo expires", async () => {
    await getXpTable(NOW);
    await getXpTable(NOW + 11 * 60_000);
    expect(live).toHaveBeenCalledTimes(2);
  });

  it("fails as a whole when one gameweek fails, and then reads only that one again", async () => {
    live.mockImplementation(async (gw: number) => {
      if (gw === 2) throw new Error("FPL down");
      return stats(gw);
    });
    await expect(getItemsHistory(checkedEvents(3))).rejects.toThrow("FPL down");
    live.mockClear().mockImplementation(async (gw: number) => stats(gw));
    await getItemsHistory(checkedEvents(3), Date.now() + 10 * 60_000);
    expect(live.mock.calls).toEqual([[2]]);
  });
});

describe("repeated read failures", () => {
  it("spaces the reads out 10, 20, 40 and then at most 60 minutes, and recovers", async () => {
    let down = true;
    live.mockImplementation(async (gw: number) => {
      if (down) throw new Error("FPL down");
      return stats(gw);
    });
    let now = NOW;
    const attempt = async (minutesLater: number) => {
      now += minutesLater * 60_000;
      live.mockClear();
      await getItemsHistory(events(2), now).catch(() => undefined);
      return live.mock.calls.length;
    };
    expect(await attempt(0)).toBe(2);
    for (const wait of [10, 20, 40, 60, 60]) {
      expect(await attempt(wait - 1)).toBe(0);
      expect(await attempt(1)).toBe(2);
    }
    down = false;
    expect(await attempt(60)).toBe(2);
    // Recovered: kept in memory, and a later failure starts at 10 minutes again.
    down = true;
    now += 60_000;
    await expect(getItemsHistory(events(2), now)).resolves.toHaveLength(2);
    live.mockClear();
    await getItemsHistory(events(3), now).catch(() => undefined);
    expect(live.mock.calls).toEqual([[3]]);
    live.mockClear();
    await getItemsHistory(events(3), now + 10 * 60_000).catch(() => undefined);
    expect(live.mock.calls).toEqual([[3]]);
  });
});

describe("fallback to xp1", () => {
  const expectXp1 = async (now = NOW) => {
    const table = (await getXpTable(now))!;
    expect(table.modelVersion).toBe("xp1");
    expect(table).toEqual(buildXpTable(base!.bootstrap, base!.fixtures, now));
    expect(table.players.get(212)!.sum5).toBeGreaterThan(0);
  };

  it("when a read fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    live.mockRejectedValue(new Error("FPL down"));
    await expectXp1();
  });

  it("when FPL returns an empty record", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    live.mockResolvedValue({ elements: [] });
    await expectXp1();
  });

  it("when no gameweek has been checked yet, or team strength is missing", async () => {
    base = world(0);
    await expectXp1();
    resetXpTableCache();
    base = world();
    base.bootstrap.teams[0].strength_overall_home = 0;
    await expectXp1();
  });

  it("when the reads are slow, and switches over once they have arrived", async () => {
    vi.useFakeTimers();
    live.mockImplementation((gw: number) => new Promise((resolve) => setTimeout(() => resolve(stats(gw)), 20_000)));
    const first = getXpTable(NOW);
    await vi.advanceTimersByTimeAsync(8_000);
    expect((await first)!.modelVersion).toBe("xp1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await getXpTable(NOW + 31_000))!.modelVersion).toBe("items1");
    expect(live).toHaveBeenCalledTimes(2);
  });
});

describe("live record schema", () => {
  it("reads FPL's text decimals and refuses a record with a missing field", () => {
    const element = stats(1).elements[0];
    const asText = { ...element, stats: { ...element.stats, expected_goals: "0.25", expected_assists: "0.00" } };
    expect(liveStatsSchema.parse({ elements: [asText] }).elements[0].stats.expected_goals).toBe(0.25);
    const { starts: _starts, ...incomplete } = element.stats;
    expect(() => liveStatsSchema.parse({ elements: [{ ...element, stats: incomplete }] })).toThrow();
  });
});

describe("what the screen and the AI are told", () => {
  it("describes the model that built the table", () => {
    expect(assumptionsFor("xp1").map((a) => a.code)).toContain("xp1_rules");
    const codes = assumptionsFor("items1").map((a) => a.code);
    expect(codes).toContain("items_rules");
    expect(codes).not.toContain("xp1_rules");
    for (const code of codes) expect(assumptionText(code, "missing", "ko")).not.toBe("missing");
    expect(systemPromptFor("xp1")).toBe(SYSTEM_PROMPT);
    expect(fullSystemPromptFor("xp1")).toBe(FULL_SYSTEM_PROMPT);
    for (const prompt of [systemPromptFor("items1"), fullSystemPromptFor("items1")]) {
      expect(prompt).toContain(ITEMS_EXPLAINED);
      expect(prompt).not.toContain("from form, points per game");
    }
  });
});

// The captain weight's tau follows the model that built the table. 0.4 comes from the ratio of the spread of the
// two models' predictions, picked after looking at the distributions; it is not fitted to real results.
describe("captain weight", () => {
  const squad = () => {
    const names = ["GKP", "DEF", "MID", "FWD"] as const;
    const picked = [100, 101, 202, 203, 204, 205, 206, 307, 308, 309, 310, 311, 112, 113, 114];
    return {
      entryId: 1,
      gw: 2,
      fetchedAt: NOW,
      squad: picked.map((elementId, i) => ({
        elementId,
        webName: `p${elementId}`,
        teamShortName: "T",
        position: names[TYPES[elementId % 100] - 1],
        status: "a",
        isStarter: i < 11
      }))
    } as unknown as Parameters<typeof buildEntryRecommend>[0];
  };
  const weightsAt = async (tau: number) => {
    const table = (await getXpTable(NOW))!;
    const { captains } = buildEntryRecommend(squad(), table);
    expect(captains).toHaveLength(5);
    expect(captains.map((c) => c.weightPct)).toEqual(captainWeights(captains.map((c) => c.xp), tau));
    return { table, captains };
  };

  it("uses 0.4 only when the item-based figures are really in use", async () => {
    expect([captainTau("xp1"), captainTau("items1")]).toEqual([1.5, 0.4]);
    expect([CAPTAIN_TAU, CAPTAIN_TAU_ITEMS]).toEqual([1.5, 0.4]);
    expect((await weightsAt(0.4)).table.modelVersion).toBe("items1");
  });

  it("is exactly as before when the setting is off, and when items fell back to xp1", async () => {
    for (const setting of ["", "items"]) {
      resetXpTableCache();
      resetItemsHistory();
      vi.stubEnv("XP_MODEL", setting);
      vi.spyOn(console, "error").mockImplementation(() => {});
      live.mockRejectedValue(new Error("FPL down"));
      const { table, captains } = await weightsAt(1.5);
      expect(table.modelVersion).toBe("xp1");
      // The same result as the call without a tau, which is what the site did before items1.
      expect(captains).toEqual(buildCaptainCandidates(captains.map(({ rank: _rank, weightPct: _weight, ...input }) => input)));
    }
  });
});
