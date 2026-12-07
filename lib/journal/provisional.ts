import { hasFixtureEnded } from "@/lib/fixture-status";
import { calculateLiveScore, splitSquad, type ScoringContext } from "@/lib/scoring";
import type { Chip, Pick, PlayerLiveCard } from "@/lib/types";

/**
 * Provisional (not yet saved) week for the journal screen. Never written to the journal tables:
 * the cron job saves a gameweek only after FPL marks it `finished`.
 *
 * in_play        some fixture of the gameweek has not ended yet
 * awaiting_final every fixture has ended, FPL has not marked the gameweek finished yet
 */
export type ProvisionalState = "in_play" | "awaiting_final";

export type ProvisionalWeek = {
  gw: number;
  state: ProvisionalState;
  /** Points after the transfer cost, from FPL's live numbers (not final). */
  points: number;
  transferCost: number;
  chip: string | null;
  fixturesTotal: number;
  fixturesEnded: number;
  starters: PlayerLiveCard[];
  bench: PlayerLiveCard[];
};

type EventLite = { id: number; is_current: boolean; finished: boolean };
type FixtureLite = { event: number | null; started: boolean | null; finished: boolean; finished_provisional: boolean };

/**
 * The gameweek to show as provisional, or null. It is the current gameweek while FPL has not finished it,
 * once at least one of its matches has kicked off. A finished gameweek is a saved journal week, not provisional.
 */
export function pickProvisional(events: EventLite[], fixtures: FixtureLite[]): { gw: number; state: ProvisionalState; total: number; ended: number } | null {
  const current = events.find((event) => event.is_current);
  if (!current || current.finished) return null;
  const games = fixtures.filter((fixture) => fixture.event === current.id);
  if (games.length === 0 || !games.some((game) => game.started || hasFixtureEnded({ started: Boolean(game.started), finished: game.finished, finishedProvisional: game.finished_provisional }))) {
    return null;
  }
  const ended = games.filter((game) => hasFixtureEnded({ started: Boolean(game.started), finished: game.finished, finishedProvisional: game.finished_provisional })).length;
  return { gw: current.id, state: ended === games.length ? "awaiting_final" : "in_play", total: games.length, ended };
}

type PicksInput = {
  picks: Array<{ element: number; position: number; multiplier: number; is_captain: boolean; is_vice_captain: boolean }>;
  active_chip: Chip;
  automatic_subs: Array<{ element_in: number; element_out: number }>;
  entry_history: { event_transfers_cost: number; total_points: number; points: number };
};

/** Pure: the member's own picks and FPL live numbers in, the provisional card out. Reuses the live-score code of the league screen. */
export function buildProvisionalWeek(input: {
  gw: number;
  state: ProvisionalState;
  fixturesTotal: number;
  fixturesEnded: number;
  picks: PicksInput;
  context: ScoringContext;
}): ProvisionalWeek {
  const picks: Pick[] = input.picks.picks.map((pick) => ({
    element: pick.element,
    position: pick.position,
    multiplier: pick.multiplier,
    isCaptain: pick.is_captain,
    isViceCaptain: pick.is_vice_captain
  }));
  const automaticSubs = input.picks.automatic_subs.map((sub) => ({ elementIn: sub.element_in, elementOut: sub.element_out }));
  const chip = input.picks.active_chip;
  const transferCost = input.picks.entry_history.event_transfers_cost;
  const score = calculateLiveScore({
    picks,
    automaticSubs,
    chip,
    transferCost,
    officialTotalBeforeLive: 0,
    context: input.context
  });
  const squad = splitSquad(picks, chip, input.context, automaticSubs);
  return {
    gw: input.gw,
    state: input.state,
    points: score.gwPoints - transferCost,
    transferCost,
    chip,
    fixturesTotal: input.fixturesTotal,
    fixturesEnded: input.fixturesEnded,
    starters: squad.starters,
    bench: squad.bench
  };
}
