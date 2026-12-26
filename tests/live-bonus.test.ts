import { beforeEach, describe, expect, it, vi } from "vitest";
import { toScoringContext, type FixtureWithStats } from "@/lib/league-aggregator";
import { getPlayerPointsPayload } from "@/lib/player-points";
import { getPlayerStatsPayload } from "@/lib/player-stats";
import { getLeagueLivePayload } from "@/lib/league-aggregator";
import { calculateLiveScore } from "@/lib/scoring";

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  fixtures: vi.fn(),
  live: vi.fn(),
  standings: vi.fn(),
  picks: vi.fn()
}));
vi.mock("@/lib/fpl-client", () => ({
  getBootstrapStatic: mocks.bootstrap,
  getFixtures: mocks.fixtures,
  getEventLive: mocks.live,
  getAllStandings: mocks.standings,
  getEntryPicks: mocks.picks,
  getPriceChangeHistory: vi.fn()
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

// Issue #103: the cases PR #102's tests left out. Ids 1 to 11 start, 12 to 15 sit on the bench.
type Line = { fixture: number; points: number; bonus?: number; minutes?: number };

function squadRow(id: number, lines: Line[]) {
  const explain = lines.map(({ fixture, points, bonus = 0, minutes = 90 }) => ({
    fixture,
    stats: [
      { identifier: "minutes", value: minutes, points, points_modification: 0 },
      ...(bonus ? [{ identifier: "bonus", value: bonus, points: bonus, points_modification: 0 }] : [])
    ]
  }));
  const total = lines.reduce((sum, line) => sum + line.points + (line.bonus ?? 0), 0);
  const minutes = lines.reduce((sum, line) => sum + (line.minutes ?? 90), 0);
  return { id, stats: { minutes, total_points: total, bonus: 0, bps: 0 }, explain };
}

function inPlay(id: number, bps: Array<[number, number]>, home = 2, away = 13): FixtureWithStats {
  return {
    ...match(),
    id,
    team_h: home,
    team_a: away,
    stats: [{ identifier: "bps", h: bps.map(([element, value]) => ({ element, value })), a: [] }]
  };
}

const squadElements = Array.from({ length: 15 }, (_, index) => ({
  id: index + 1,
  webName: `P${index + 1}`,
  teamId: 2,
  elementType: index === 0 || index === 11 ? 1 : index < 5 ? 2 : index < 9 ? 3 : 4,
  photo: ""
}));

function squadScore(args: {
  liveElements: ReturnType<typeof squadRow>[];
  fixtures: FixtureWithStats[];
  chip?: "3xc" | "bboost";
  automaticSubs?: Array<{ elementIn: number; elementOut: number }>;
}) {
  const context = toScoringContext({
    elements: squadElements,
    teams: [{ id: 2, name: "Aston Villa", shortName: "AVL", code: 7 }],
    liveElements: args.liveElements,
    fixtures: args.fixtures
  });
  return calculateLiveScore({
    picks: squadElements.map(({ id }) => ({
      element: id,
      position: id,
      multiplier: id === 10 ? (args.chip === "3xc" ? 3 : 2) : id <= 11 ? 1 : 0,
      isCaptain: id === 10,
      isViceCaptain: id === 9
    })),
    automaticSubs: args.automaticSubs ?? [],
    chip: args.chip ?? null,
    transferCost: 0,
    officialTotalBeforeLive: 0,
    context
  }).totalPoints;
}

/** Everyone played for 2 points; `overrides` replaces single players. */
function squadLive(overrides: Record<number, Line[]> = {}) {
  return squadElements.map(({ id }) => squadRow(id, overrides[id] ?? [{ fixture: 161, points: 2 }]));
}

describe("bonus edge cases", () => {
  it("settles each half of a double gameweek on its own", async () => {
    mocks.bootstrap.mockResolvedValue({
      events: [],
      teams: [{ id: 2, short_name: "AVL" }, { id: 13, short_name: "LEE" }],
      elements: [{ id: 166, web_name: "N.Jackson", team: 2, element_type: 4 }]
    });
    mocks.fixtures.mockResolvedValue([
      { ...inPlay(161, [[166, 32]]), event: 200 },
      { ...inPlay(162, [[166, 40]]), event: 200 }
    ]);
    mocks.live.mockResolvedValue({
      elements: [squadRow(166, [{ fixture: 161, points: 5, bonus: 2 }, { fixture: 162, points: 2 }])]
    });

    const data = await getPlayerPointsPayload({ elementId: 166, gw: "200" });

    // 7 with FPL's bonus from the first match, 2 + 3 estimated in the second.
    expect(data).toMatchObject({ confirmedPoints: 9, provisionalBonus: 3, points: 12 });
    expect(data.fixtures.map((fixture) => fixture.provisionalBonus)).toEqual([0, 3]);
  });

  it("triples the captain with the live bonus counted once", () => {
    const liveElements = squadLive({ 10: [{ fixture: 161, points: 5, bonus: 3 }] });

    // Ten starters at 2 and a captain at 8, three times.
    expect(squadScore({ liveElements, fixtures: [inPlay(161, [[10, 32]])], chip: "3xc" })).toBe(44);
  });

  it("counts a benched player's bonus once under bench boost", () => {
    const liveElements = squadLive({ 13: [{ fixture: 161, points: 2, bonus: 3 }] });
    const fixtures = [inPlay(161, [[13, 40]])];

    // Captain 4, ten starters 20, bench 2 + 5 + 2 + 2.
    expect(squadScore({ liveElements, fixtures, chip: "bboost" })).toBe(35);
  });

  it("brings an automatic substitute on with his live bonus once", () => {
    const liveElements = squadLive({
      5: [{ fixture: 161, points: 0, minutes: 0 }],
      13: [{ fixture: 161, points: 2, bonus: 3 }]
    });

    const score = squadScore({
      liveElements,
      fixtures: [inPlay(161, [[13, 40]])],
      automaticSubs: [{ elementIn: 13, elementOut: 5 }]
    });

    // Nine starters 18, captain 4, the substitute 5.
    expect(score).toBe(27);
  });

  it("stops estimating a match once any other player in it has live bonus", () => {
    const fixtures = [inPlay(161, [[10, 40], [9, 30]])];

    // Nobody has bonus yet: 3 for the captain (doubled) and 2 for the runner-up.
    expect(squadScore({ liveElements: squadLive(), fixtures })).toBe(32);
    const liveElements = squadLive({ 12: [{ fixture: 161, points: 2, bonus: 1 }] });
    expect(squadScore({ liveElements, fixtures })).toBe(24);
  });

  it.each([
    ["live bonus", 3],
    ["estimated bonus", 0]
  ])("shows the same gameweek score on the player tab and the table with %s", async (_, bonus) => {
    const event = 300 + bonus;
    const bootstrapElement = {
      id: 166,
      web_name: "N.Jackson",
      team: 2,
      element_type: 4,
      photo: "",
      minutes: 90,
      // FPL keeps event_points equal to the live total.
      event_points: 5 + bonus,
      total_points: 40,
      price_change_percent: 0,
      price_change_projections: []
    };
    mocks.bootstrap.mockResolvedValue({
      events: [],
      teams: [{ id: 2, name: "Aston Villa", short_name: "AVL", code: 7 }],
      elements: [bootstrapElement]
    });
    mocks.fixtures.mockResolvedValue([{ ...inPlay(161, [[166, 32]]), event }]);
    mocks.live.mockResolvedValue({ elements: [squadRow(166, [{ fixture: 161, points: 5, bonus }])] });
    mocks.standings.mockResolvedValue({
      league: { id: event, name: "L" },
      results: [{ entry: 1, entry_name: "T", player_name: "M", rank: 1, last_rank: 1, total: 0 }]
    });
    mocks.picks.mockResolvedValue({
      picks: [{ element: 166, position: 1, multiplier: 1, is_captain: false, is_vice_captain: false }],
      active_chip: null,
      automatic_subs: [],
      entry_history: { total_points: 0, points: 0, event_transfers_cost: 0 }
    });

    const table = await getLeagueLivePayload({ leagueId: event, gw: String(event) });
    const tab = await getPlayerStatsPayload({ leagueId: event, gw: String(event) });

    expect(table.rows[0].gwPoints).toBe(8);
    expect(table.rows[0].squad.starters[0].livePoints).toBe(8);
    expect(tab.players[0].eventPoints).toBe(8);
    expect(tab.leaguePlayers[0].gwPoints).toBe(8);
  });
});
