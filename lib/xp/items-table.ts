import type { ItemsWeek } from "@/lib/xp/items-history";
import { buildItemsModel, ITEMS_MODEL_VERSION, type ItemsInput, type StatRow } from "@/lib/xp/items-model";
import {
  discountedSum,
  targetGameweek,
  XP_PARAMS,
  type XpBootstrap,
  type XpFixtureRow,
  type XpGameweekXp,
  type XpGameXp,
  type XpPlayer,
  type XpTable
} from "@/lib/xp/model";

/**
 * The item-based model laid out as the same table xp1 builds, so every consumer reads it unchanged.
 *
 * Far weeks (2nd to 6th): form, rates, team strength and start record stay as of now; only the opponent and venue
 * change, and injury flags are dropped (FPL gives no return date) except for players who left the league. A double
 * gameweek adds up two separately estimated matches, a blank one is 0.
 */
export type ItemsSeasonData = {
  history: ItemsWeek[];
  /** Null until the licence of a source for last season's totals is settled. */
  lastSeason: Map<number, StatRow> | null;
};

export type ItemsBootstrap = Omit<XpBootstrap, "teams" | "elements"> & {
  teams: Array<{ id: number; short_name: string; strength_overall_home?: number; strength_overall_away?: number }>;
  elements: XpBootstrap["elements"];
};

/** Null when the model cannot be built (season over, no finished gameweek, no team strength): the caller uses xp1. */
export function buildItemsXpTable(
  bootstrap: ItemsBootstrap,
  fixtures: XpFixtureRow[],
  season: ItemsSeasonData,
  now: number
): XpTable | null {
  const target = targetGameweek(bootstrap.events, now);
  if (!target || bootstrap.teams.some((team) => !team.strength_overall_home || !team.strength_overall_away)) {
    return null;
  }

  const historyGws = new Set(season.history.map((week) => week.gw));
  const results: ItemsInput["results"] = fixtures.flatMap((f) =>
    f.event !== null && historyGws.has(f.event) ? [{ event: f.event, team_h: f.team_h, team_a: f.team_a }] : []
  );
  // A player counts towards the xG of his current club only in weeks he played in one of its matches: after a
  // transfer the old club's figures must not move with him.
  const matchById = new Map(fixtures.map((f) => [f.id, f]));
  const clubs = new Map(bootstrap.elements.map((e) => [e.id, e.team]));
  const history = season.history.map((week) => {
    const teamOf = new Map<number, number>();
    for (const [id, fixtureIds] of week.fixtureIds) {
      const team = clubs.get(id);
      const playedForClub = fixtureIds.some((fid) => {
        const match = matchById.get(fid);
        return match && (match.team_h === team || match.team_a === team);
      });
      if (team !== undefined && playedForClub) teamOf.set(id, team);
    }
    return { gw: week.gw, rows: week.rows, teamOf };
  });

  const model = buildItemsModel({
    // The week after the newest record: while a gameweek is being played its record is not in yet.
    nowGw: Math.max(0, ...historyGws) + 1,
    players: bootstrap.elements.map((e) => ({
      id: e.id,
      team: e.team,
      elementType: e.element_type,
      status: e.status,
      chance: e.chance_of_playing_next_round,
      nowCost: e.now_cost ?? 0,
      selectedByPercent: e.selected_by_percent
    })),
    teams: bootstrap.teams.map((t) => ({ id: t.id, strengthHome: t.strength_overall_home!, strengthAway: t.strength_overall_away! })),
    history,
    results,
    lastSeason: season.lastSeason
  });
  if (!model) {
    return null;
  }

  const lastGw = bootstrap.events.reduce((max, event) => Math.max(max, event.id), target.gw);
  const gws: number[] = [];
  for (let gw = target.gw; gw < target.gw + XP_PARAMS.horizonGws && gw <= lastGw; gw += 1) {
    gws.push(gw);
  }
  const teamShort = new Map(bootstrap.teams.map((team) => [team.id, team.short_name]));
  // gw -> team -> matches still to be played (two in a double gameweek, none in a blank one).
  const byWeek = new Map<number, Map<number, Array<{ opponent: number; home: boolean; difficulty: number }>>>(
    gws.map((gw) => [gw, new Map()])
  );
  for (const fixture of fixtures) {
    if (fixture.finished || fixture.finished_provisional || fixture.event === null) continue;
    const week = byWeek.get(fixture.event);
    if (!week) continue;
    for (const [team, side] of [
      [fixture.team_h, { opponent: fixture.team_a, home: true, difficulty: fixture.team_h_difficulty }],
      [fixture.team_a, { opponent: fixture.team_h, home: false, difficulty: fixture.team_a_difficulty }]
    ] as const) {
      const list = week.get(team);
      if (list) list.push(side);
      else week.set(team, [side]);
    }
  }

  const players = new Map<number, XpPlayer>();
  for (const element of bootstrap.elements) {
    // What the model assumes about this player in the next gameweek, whether or not his club plays in it.
    const reference = model.matchPoints(element.id, element.team, true, true);
    const weeks = gws.map<XpGameweekXp>((gw, index) => {
      const games = (byWeek.get(gw)?.get(element.team) ?? []).map<XpGameXp>((side) => ({
        opponentTeamId: side.opponent,
        opponent: teamShort.get(side.opponent) ?? "-",
        home: side.home,
        difficulty: side.difficulty,
        xp: model.matchPoints(element.id, side.opponent, side.home, index === 0).total
      }));
      return { gw, xp: games.reduce((sum, game) => sum + game.xp, 0), games };
    });
    const values = weeks.map((week) => week.xp);
    const chance = model.playChance({
      id: element.id,
      team: element.team,
      elementType: element.element_type,
      status: element.status,
      chance: element.chance_of_playing_next_round,
      nowCost: element.now_cost ?? 0,
      selectedByPercent: element.selected_by_percent
    });
    players.set(element.id, {
      id: element.id,
      teamId: element.team,
      elementType: element.element_type,
      status: element.status,
      selectedByPercent: element.selected_by_percent,
      nowCost: element.now_cost ?? 0,
      form: element.form,
      priceLikelihood: element.price_change_projections?.find((projection) => projection.offset === 0)?.likelihood ?? 0,
      base: values[0] ?? 0,
      startRatio: chance > 0 ? Math.min(1, reference.pStart / chance) : 0,
      playChance: chance,
      availability: reference.pStart,
      weeks,
      next: values[0] ?? 0,
      sum3: discountedSum(values, XP_PARAMS.sumHorizons[0]),
      sum5: discountedSum(values, XP_PARAMS.sumHorizons[1])
    });
  }

  return {
    modelVersion: ITEMS_MODEL_VERSION,
    targetGw: target.gw,
    targetDeadline: target.deadlineTime,
    gws,
    builtAt: now,
    players
  };
}
