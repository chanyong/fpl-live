import { mapWithConcurrency } from "@/lib/concurrency";
import {
  getAllStandings,
  getBootstrapStatic,
  getEntryPicks,
  getEventLive,
  getFixtures
} from "@/lib/fpl-client";
import { assignProvisionalBonus } from "@/lib/bonus";
import { getCurrentGw, getNextDeadline } from "@/lib/gameweek";
import {
  calculateLiveScore,
  computePlayersPlayed,
  computeProjectedRanks,
  splitSquad,
  type ScoringContext
} from "@/lib/scoring";
import type {
  CaptainStat,
  Chip,
  ElementSummary,
  EntryHistory,
  FixtureSummary,
  LeagueFixture,
  LeagueFixtureStat,
  LeagueLiveResponse,
  LeagueRow,
  Pick,
  TeamSummary
} from "@/lib/types";

type LeagueLiveArgs = {
  leagueId: number;
  gw: string;
  forceRefresh?: boolean;
};

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 50;
const PICKS_CONCURRENCY = Number(process.env.FPL_PICKS_CONCURRENCY ?? 8);
const leagueLiveCache = new Map<string, { data: LeagueLiveResponse; expiresAt: number }>();

// Kept beside the payload, not in it: the player tabs need the same estimate and have no live feed of their own.
const payloadBonus = new WeakMap<LeagueLiveResponse, Map<number, number>>();

export function provisionalBonusForPayload(payload: LeagueLiveResponse) {
  return payloadBonus.get(payload) ?? new Map<number, number>();
}

/** Drops expired keys, then trims the oldest ones so the map cannot grow unbounded. */
function pruneLeagueLiveCache() {
  const now = Date.now();

  for (const [key, entry] of leagueLiveCache) {
    if (entry.expiresAt <= now) {
      leagueLiveCache.delete(key);
    }
  }

  // Map iterates in insertion order, so the first keys are the least recently written.
  while (leagueLiveCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = leagueLiveCache.keys().next();
    if (oldest.done) {
      break;
    }
    leagueLiveCache.delete(oldest.value);
  }
}

export type FixtureWithStats = {
  id: number;
  event: number | null;
  kickoff_time: string | null;
  team_h: number;
  team_a: number;
  team_h_score: number | null;
  team_a_score: number | null;
  started: boolean | null;
  finished: boolean;
  finished_provisional: boolean;
  minutes?: number;
  stats: Array<{
    identifier: string;
    h: Array<{ value: number; element: number }>;
    a: Array<{ value: number; element: number }>;
  }>;
};

const STAT_LABELS: Record<string, string> = {
  goals_scored: "Goals scored",
  assists: "Assists",
  own_goals: "Own goals",
  penalties_saved: "Penalties saved",
  penalties_missed: "Penalties missed",
  yellow_cards: "Yellow cards",
  red_cards: "Red cards",
  saves: "Saves",
  bonus: "Bonus",
  bps: "Bonus Points System",
  defensive_contribution: "Defensive contribution"
};

function getPlayerPhoto(photo: string | undefined) {
  return photo
    ? `https://resources.premierleague.com/premierleague/photos/players/110x140/p${photo.replace(".jpg", "")}.png`
    : null;
}

/**
 * True once FPL has published the fixture's bonus itself.
 *
 * `finished` stays false until the whole gameweek is signed off, so it says nothing about
 * whether bonus has landed. `finished_provisional` is the flag that flips at the whistle,
 * but the bonus rows can appear in the fixture before it does — and the moment they do,
 * that bonus is already inside `event_points` and the live `total_points`. Estimating it
 * again from BPS would pay the player twice, which is what made a Haaland hat-trick of
 * bonus points read as six.
 */
function hasPublishedBonus(fixture: FixtureWithStats) {
  const bonus = fixture.stats.find((stat) => stat.identifier === "bonus");

  return bonus ? [...bonus.h, ...bonus.a].some((item) => item.value > 0) : false;
}

type LiveBonusRow = {
  explain?: Array<{ fixture: number; stats: Array<{ identifier: string; points: number }> }>;
};

/**
 * Fixtures whose bonus the live feed has already handed out. The live feed carries bonus in
 * `total_points` while a match is still in play, often before the fixtures feed has any bonus
 * rows, so the fixtures feed alone is not enough to tell (issue #101).
 */
function fixturesWithLiveBonus(liveElements: LiveBonusRow[]) {
  const ids = new Set<number>();

  for (const element of liveElements) {
    for (const entry of element.explain ?? []) {
      if (entry.stats.some((stat) => stat.identifier === "bonus" && stat.points !== 0)) {
        ids.add(entry.fixture);
      }
    }
  }

  return ids;
}

/**
 * The one place that decides what bonus to add on top of FPL's own points: 3-2-1 from BPS, and
 * only for a match in play for which neither feed has bonus yet.
 */
export function buildProvisionalBonusByElement(fixtures: FixtureWithStats[], liveElements: LiveBonusRow[]) {
  const liveBonusFixtures = fixturesWithLiveBonus(liveElements);
  const bonusMap = new Map<number, number>();

  for (const fixture of fixtures) {
    if (!fixture.started || fixture.finished_provisional || hasPublishedBonus(fixture) || liveBonusFixtures.has(fixture.id)) {
      continue;
    }

    const bpsStat = fixture.stats.find((stat) => stat.identifier === "bps");
    if (!bpsStat) {
      continue;
    }

    const provisional = assignProvisionalBonus([...bpsStat.h, ...bpsStat.a]);
    for (const item of provisional) {
      bonusMap.set(item.element, (bonusMap.get(item.element) ?? 0) + item.bonus);
    }
  }

  return bonusMap;
}

export function toScoringContext(args: {
  elements: ElementSummary[];
  teams: TeamSummary[];
  liveElements: Array<LiveBonusRow & { id: number; stats: { minutes: number; total_points: number; bonus: number; bps: number } }>;
  fixtures: FixtureWithStats[];
}): ScoringContext {
  const provisionalBonusByElement = buildProvisionalBonusByElement(args.fixtures, args.liveElements);

  return {
    elementsById: new Map(args.elements.map((element) => [element.id, element])),
    teamsById: new Map(args.teams.map((team) => [team.id, team])),
    liveByElementId: new Map(
      args.liveElements.map((element) => [
        element.id,
        {
          minutes: element.stats.minutes,
          totalPoints: element.stats.total_points + (provisionalBonusByElement.get(element.id) ?? 0)
        }
      ])
    ),
    fixturesByTeamId: args.fixtures.reduce<Map<number, FixtureSummary[]>>((map, fixture) => {
      const fixtureSummary: FixtureSummary = {
        id: fixture.id,
        event: fixture.event ?? 0,
        teamH: fixture.team_h,
        teamA: fixture.team_a,
        started: Boolean(fixture.started),
        finished: fixture.finished,
        finishedProvisional: fixture.finished_provisional
      };

      const home = map.get(fixture.team_h) ?? [];
      home.push(fixtureSummary);
      map.set(fixture.team_h, home);

      const away = map.get(fixture.team_a) ?? [];
      away.push(fixtureSummary);
      map.set(fixture.team_a, away);

      return map;
    }, new Map())
  };
}

function buildCaptainStats(rows: LeagueRow[], elementsById: Map<number, ElementSummary>): CaptainStat[] {
  const counts = new Map<number, number>();

  for (const row of rows) {
    const captain = row.squad.starters.find((player) => player.isCaptain);
    if (!captain) {
      continue;
    }

    counts.set(captain.elementId, (counts.get(captain.elementId) ?? 0) + 1);
  }

  const totalManagers = rows.length || 1;

  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([elementId, managerCount]) => {
      const element = elementsById.get(elementId);
      return {
        elementId,
        webName: element?.webName ?? "Unknown",
        photoUrl: getPlayerPhoto(element?.photo),
        managerCount,
        percentage: Number(((managerCount / totalManagers) * 100).toFixed(1))
      };
    });
}

function buildFixtureStats(
  fixture: FixtureWithStats,
  elementsById: Map<number, ElementSummary>,
  teamsById: Map<number, TeamSummary>
): LeagueFixtureStat[] {
  return fixture.stats
    .map((stat) => ({
      key: stat.identifier,
      label: STAT_LABELS[stat.identifier] ?? stat.identifier.replace(/_/g, " "),
      home: stat.h
        .map((item) => {
          const element = elementsById.get(item.element);
          const team = element ? teamsById.get(element.teamId) : undefined;
          return {
            elementId: item.element,
            playerName: element?.webName ?? `Player ${item.element}`,
            teamShortName: team?.shortName ?? "-",
            value: item.value
          };
        })
        .sort((left, right) => right.value - left.value),
      away: stat.a
        .map((item) => {
          const element = elementsById.get(item.element);
          const team = element ? teamsById.get(element.teamId) : undefined;
          return {
            elementId: item.element,
            playerName: element?.webName ?? `Player ${item.element}`,
            teamShortName: team?.shortName ?? "-",
            value: item.value
          };
        })
        .sort((left, right) => right.value - left.value)
    }))
    .filter((stat) => stat.home.length > 0 || stat.away.length > 0);
}

export function buildFixturesPayload(
  fixtures: FixtureWithStats[],
  teamsById: Map<number, TeamSummary>,
  elementsById: Map<number, ElementSummary>
): LeagueFixture[] {
  return fixtures
    .map((fixture) => {
      const homeTeam = teamsById.get(fixture.team_h);
      const awayTeam = teamsById.get(fixture.team_a);

      return {
        id: fixture.id,
        kickoffTime: fixture.kickoff_time,
        homeTeam: homeTeam?.name ?? "Home",
        awayTeam: awayTeam?.name ?? "Away",
        homeShortName: homeTeam?.shortName ?? "-",
        awayShortName: awayTeam?.shortName ?? "-",
        homeCode: homeTeam?.code ?? 0,
        awayCode: awayTeam?.code ?? 0,
        homeScore: fixture.team_h_score,
        awayScore: fixture.team_a_score,
        started: Boolean(fixture.started),
        finished: fixture.finished,
        finishedProvisional: fixture.finished_provisional,
        minutes: fixture.minutes ?? 0,
        stats: buildFixtureStats(fixture, elementsById, teamsById)
      };
    })
    .sort((left, right) => {
      if (left.kickoffTime && right.kickoffTime) {
        return left.kickoffTime.localeCompare(right.kickoffTime);
      }

      return left.id - right.id;
    });
}

function buildRow(args: {
  standing: {
    entry: number;
    entry_name: string;
    player_name: string;
    rank: number;
    last_rank: number | null;
    total: number;
  };
  picks: {
    picks: Array<{
      element: number;
      position: number;
      multiplier: number;
      is_captain: boolean;
      is_vice_captain: boolean;
    }>;
    active_chip: Chip;
    automatic_subs: Array<{
      element_in: number;
      element_out: number;
      entry: number;
      event: number;
    }>;
    entry_history: EntryHistory;
  };
  context: ScoringContext;
}): LeagueRow {
  const picks: Pick[] = args.picks.picks.map((pick) => ({
    element: pick.element,
    position: pick.position,
    multiplier: pick.multiplier,
    isCaptain: pick.is_captain,
    isViceCaptain: pick.is_vice_captain
  }));

  const captainPick = picks.find((pick) => pick.isCaptain);
  const captainName = captainPick
    ? args.context.elementsById.get(captainPick.element)?.webName ?? "Unknown"
    : "Unknown";

  const automaticSubs = args.picks.automatic_subs.map((item) => ({
    elementIn: item.element_in,
    elementOut: item.element_out
  }));

  const liveScore = calculateLiveScore({
    picks,
    automaticSubs,
    chip: args.picks.active_chip,
    transferCost: args.picks.entry_history.event_transfers_cost,
    officialTotalBeforeLive: args.picks.entry_history.total_points - args.picks.entry_history.points,
    context: args.context
  });

  return {
    entryId: args.standing.entry,
    rank: args.standing.rank,
    lastRank: args.standing.last_rank || null,
    projectedRank: args.standing.rank,
    teamName: args.standing.entry_name,
    managerName: args.standing.player_name,
    captainName,
    chip: args.picks.active_chip,
    playersPlayed: computePlayersPlayed({
      picks,
      automaticSubs,
      chip: args.picks.active_chip,
      context: args.context
    }),
    lineupPoints: liveScore.lineupPoints,
    transferCost: args.picks.entry_history.event_transfers_cost,
    gwPoints: liveScore.gwPoints,
    totalPoints: liveScore.totalPoints,
    projectedTotalPoints: liveScore.totalPoints,
    squad: splitSquad(picks, args.picks.active_chip, args.context, automaticSubs),
    calculationStatus: "ok",
    provisional: liveScore.provisional
  };
}

export async function getLeagueLivePayload({
  leagueId,
  gw,
  forceRefresh
}: LeagueLiveArgs): Promise<LeagueLiveResponse> {
  const cacheKey = `${leagueId}:${gw}`;

  if (!forceRefresh) {
    const cached = leagueLiveCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const [bootstrap, standings, fixtures] = await Promise.all([
    getBootstrapStatic(),
    getAllStandings(leagueId),
    getFixtures()
  ]);

  const currentGw = gw === "current" ? getCurrentGw(bootstrap.events) : Number(gw);
  const currentGwFixtures = fixtures.filter((fixture) => fixture.event === currentGw);
  const live = await getEventLive(currentGw);
  const elements = bootstrap.elements.map((element) => ({
    id: element.id,
    webName: element.web_name,
    teamId: element.team,
    elementType: element.element_type,
    photo: element.photo
  }));
  const teams = bootstrap.teams.map((team) => ({
    id: team.id,
    name: team.name,
    shortName: team.short_name,
    code: team.code
  }));
  const teamsById = new Map(teams.map((team) => [team.id, team]));
  const context = toScoringContext({
    elements,
    teams,
    liveElements: live.elements,
    fixtures: currentGwFixtures
  });

  const rowResults = await mapWithConcurrency(
    standings.results,
    PICKS_CONCURRENCY,
    async (standing) => {
      const picks = await getEntryPicks(standing.entry, currentGw);

      return buildRow({ standing, picks, context });
    }
  );

  const errors: string[] = [];
  const rows: LeagueRow[] = rowResults.flatMap((result, index) => {
    if (result.status === "fulfilled") {
      return result.value;
    }

    const standing = standings.results[index];
    errors.push(
      `${standing.player_name}: ${result.reason instanceof Error ? result.reason.message : "Unknown failure"}`
    );

    return [
      {
        entryId: standing.entry,
        rank: standing.rank,
        lastRank: standing.last_rank || null,
        projectedRank: standing.rank,
        teamName: standing.entry_name,
        managerName: standing.player_name,
        captainName: "-",
        chip: null,
        playersPlayed: 0,
        lineupPoints: 0,
        transferCost: 0,
        gwPoints: 0,
        totalPoints: standing.total,
        projectedTotalPoints: standing.total,
        squad: {
          starters: [],
          bench: []
        },
        calculationStatus: "partial" as const,
        provisional: true
      }
    ];
  });

  const result: LeagueLiveResponse = {
    league: {
      id: standings.league.id,
      name: standings.league.name,
      currentGw,
      lastUpdated: new Date().toISOString(),
      isProvisional: true,
      nextDeadline: getNextDeadline(bootstrap.events, Date.now())
    },
    captainStats: buildCaptainStats(rows, context.elementsById),
    fixtures: buildFixturesPayload(currentGwFixtures, teamsById, context.elementsById),
    rows: computeProjectedRanks(rows),
    errors
  };
  payloadBonus.set(result, buildProvisionalBonusByElement(currentGwFixtures, live.elements));

  // FPL briefly serves empty standings while it rebuilds them; don't pin that for the TTL.
  if (result.rows.length > 0) {
    pruneLeagueLiveCache();
    leagueLiveCache.set(cacheKey, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  return result;
}