import { beforeEach, describe, expect, it, vi } from "vitest";
import { toScoringContext, type FixtureWithStats } from "@/lib/league-aggregator";
import { getPlayerPointsPayload } from "@/lib/player-points";
import { calculateLiveScore } from "@/lib/scoring";

const mocks = vi.hoisted(() => ({ bootstrap: vi.fn(), fixtures: vi.fn(), live: vi.fn() }));
vi.mock("@/lib/fpl-client", () => ({
  getBootstrapStatic: mocks.bootstrap,
  getFixtures: mocks.fixtures,
  getEventLive: mocks.live
}));

// Issue #101: the fixtures feed has BPS but no bonus rows yet, the live feed may already hold the bonus.
function match(finished = false): FixtureWithStats {
  return {
    id: 161,
    event: 17,
    kickoff_time: null,
    team_h: 2,
    team_a: 13,
    team_h_score: 1,
    team_a_score: 0,
    started: true,
    finished,
    finished_provisional: finished,
    stats: [{ identifier: "bps", h: [{ element: 166, value: 32 }], a: [] }]
  };
}

function liveRow(bonus: number) {
  const stats = [
    { identifier: "minutes", value: 23, points: 1, points_modification: 0 },
    { identifier: "goals_scored", value: 1, points: 4, points_modification: 0 },
    ...(bonus ? [{ identifier: "bonus", value: bonus, points: bonus, points_modification: 0 }] : [])
  ];
  return { id: 166, stats: { minutes: 23, total_points: 5 + bonus, bonus, bps: 32 }, explain: [{ fixture: 161, stats }] };
}

// gameweek must differ per case: the live payload is memoised by it.
let gw = 100;

async function breakdown(bonus: number, finished = false) {
  gw += 1;
  mocks.fixtures.mockResolvedValue([{ ...match(finished), event: gw }]);
  mocks.live.mockResolvedValue({ elements: [liveRow(bonus)] });
  return getPlayerPointsPayload({ elementId: 166, gw: String(gw) });
}

function captainScore(bonus: number) {
  const context = toScoringContext({
    elements: [{ id: 166, webName: "N.Jackson", teamId: 2, elementType: 4, photo: "" }],
    teams: [{ id: 2, name: "Aston Villa", shortName: "AVL", code: 7 }],
    liveElements: [liveRow(bonus)],
    fixtures: [match()]
  });
  return calculateLiveScore({
    picks: [{ element: 166, position: 1, multiplier: 2, isCaptain: true, isViceCaptain: false }],
    automaticSubs: [],
    chip: null,
    transferCost: 0,
    officialTotalBeforeLive: 0,
    context
  }).totalPoints;
}

describe("bonus already in the live feed", () => {
  beforeEach(() => {
    mocks.bootstrap.mockResolvedValue({
      events: [],
      teams: [{ id: 2, short_name: "AVL" }, { id: 13, short_name: "LEE" }],
      elements: [{ id: 166, web_name: "N.Jackson", team: 2, element_type: 4 }]
    });
  });

  it("counts it once while the match is in play", async () => {
    const data = await breakdown(3);
    expect(data.points).toBe(8);
    expect(data.provisionalBonus).toBe(0);
    expect(data.fixtures[0]).toMatchObject({ points: 8, provisionalBonus: 0 });
  });

  it("estimates from BPS while the live feed has none", async () => {
    const data = await breakdown(0);
    expect(data.points).toBe(8);
    expect(data.provisionalBonus).toBe(3);
  });

  it("uses FPL's figure alone after the whistle", async () => {
    expect(await breakdown(3, true)).toMatchObject({ points: 8, provisionalBonus: 0 });
    expect(await breakdown(0, true)).toMatchObject({ points: 5, provisionalBonus: 0 });
  });

  it("doubles the captain's score, not the bonus", () => {
    expect(captainScore(3)).toBe(16);
    expect(captainScore(0)).toBe(16);
  });
});
