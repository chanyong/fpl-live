import type { FplPosition, LeagueRow, PlayerLiveCard } from "@/lib/types";

export const COMPARE_POSITIONS: FplPosition[] = ["GKP", "DEF", "MID", "FWD"];

export type PositionComparison = {
  position: FplPosition;
  onlyA: PlayerLiveCard[];
  shared: PlayerLiveCard[];
  onlyB: PlayerLiveCard[];
};

/** How one manager holds a player this gameweek. */
export type SquadSlot = {
  /** True when the player is in the bench four (picks 12-15). */
  bench: boolean;
  /** Bench Boost: bench points count too. */
  boosted: boolean;
  isCaptain: boolean;
  isViceCaptain: boolean;
  /** What the player adds to this manager's gameweek: own multiplier applied, 0 on a benched card unless Bench Boost. */
  points: number;
};

export type SquadComparison = {
  positions: PositionComparison[];
  /** Per-manager slot lookups by elementId (starter vs bench, captain). */
  slotsA: Map<number, SquadSlot>;
  slotsB: Map<number, SquadSlot>;
  sharedCount: number;
  onlyACount: number;
  onlyBCount: number;
};

function fullSquad(row: LeagueRow): PlayerLiveCard[] {
  return [...row.squad.starters, ...row.squad.bench];
}

function byPointsThenName(a: PlayerLiveCard, b: PlayerLiveCard) {
  return b.livePoints - a.livePoints || a.webName.localeCompare(b.webName);
}

/**
 * Gameweek points each position contributed, bench excluded.
 *
 * A card's livePoints already carries the captain multiplier, so they are summed as they are;
 * multiplying again would double a captain's score.
 */
export function pointsByPosition(row: LeagueRow): Record<FplPosition, number> {
  const totals: Record<FplPosition, number> = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };

  for (const player of row.squad.starters) {
    totals[player.position] += player.livePoints;
  }

  return totals;
}

function slotsOf(row: LeagueRow): Map<number, SquadSlot> {
  const boosted = row.chip === "bboost";
  const slots = new Map<number, SquadSlot>();
  const add = (player: PlayerLiveCard, bench: boolean) =>
    slots.set(player.elementId, {
      bench,
      boosted: bench && boosted,
      isCaptain: player.isCaptain,
      isViceCaptain: player.isViceCaptain,
      points: bench && !boosted ? 0 : player.livePoints
    });

  row.squad.starters.forEach((player) => add(player, false));
  row.squad.bench.forEach((player) => add(player, true));

  return slots;
}

/** Splits two managers' fifteen into shared / exclusive players, grouped by position. */
export function compareSquads(a: LeagueRow, b: LeagueRow): SquadComparison {
  const squadA = new Map(fullSquad(a).map((player) => [player.elementId, player]));
  const squadB = new Map(fullSquad(b).map((player) => [player.elementId, player]));

  const positions = COMPARE_POSITIONS.map((position): PositionComparison => {
    const inPosition = (player: PlayerLiveCard) => player.position === position;

    return {
      position,
      onlyA: [...squadA.values()]
        .filter((player) => inPosition(player) && !squadB.has(player.elementId))
        .sort(byPointsThenName),
      shared: [...squadA.values()]
        .filter((player) => inPosition(player) && squadB.has(player.elementId))
        .sort(byPointsThenName),
      onlyB: [...squadB.values()]
        .filter((player) => inPosition(player) && !squadA.has(player.elementId))
        .sort(byPointsThenName)
    };
  });

  return {
    positions,
    slotsA: slotsOf(a),
    slotsB: slotsOf(b),
    sharedCount: positions.reduce((sum, group) => sum + group.shared.length, 0),
    onlyACount: positions.reduce((sum, group) => sum + group.onlyA.length, 0),
    onlyBCount: positions.reduce((sum, group) => sum + group.onlyB.length, 0)
  };
}
