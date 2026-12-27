import { priceStatus, type PriceStatus } from "@/lib/price-changes";
import type { SquadPlayer } from "@/lib/squad-types";
import type { FplPosition, PricePlayer } from "@/lib/types";

/**
 * The squad price table (issue #105): the squad from /api/entry-squad joined with FPL's own price figures from
 * /api/price-changes. Nothing is predicted here; it only reads FPL's progress and projections.
 */

/** `next`: the coming update; `after`: the one following it; `later`: neither. */
export type PriceWindow = "next" | "after" | "later" | "locked" | "calibrating" | "unknown";

export type PriceTiming = {
  window: PriceWindow;
  direction: "rise" | "drop" | null;
  /** FPL's own status for the coming update, when it says likely or very likely. */
  status: PriceStatus | null;
};

export type SquadPriceRow = {
  elementId: number;
  webName: string;
  teamShortName: string;
  position: FplPosition;
  pickPosition: number;
  /** Tenths of a million. */
  cost: number;
  purchaseCost: number | null;
  progress: number | null;
  /** Percentage points per hour, from FPL's two projections; null when they are not both there. */
  hourly: number | null;
  lockedUntil: string | null;
  timing: PriceTiming;
};

const directionOf = (value: number) => (value > 0 ? "rise" : value < 0 ? "drop" : null);

export function priceTiming(player: PricePlayer, now = Date.now()): PriceTiming {
  const none = { direction: null, status: null };
  if (player.priceLockedUntil && new Date(player.priceLockedUntil).getTime() > now) {
    return { window: "locked", ...none };
  }
  if (player.priceCalibrating) {
    return { window: "calibrating", ...none };
  }

  // FPL: past 100% (either way) the price is expected to move at that update; ±4/±5 is its own "likely".
  if (Math.abs(player.priceLikelihood) >= 4) {
    return { window: "next", direction: directionOf(player.priceLikelihood), status: priceStatus(player.priceLikelihood) };
  }
  if (Math.abs(player.projectedPercent) >= 100) {
    return { window: "next", direction: directionOf(player.projectedPercent), status: null };
  }

  const after = player.afterProjectedPercent ?? null;
  const afterLikelihood = player.afterLikelihood ?? 0;
  if (Math.abs(afterLikelihood) >= 4) {
    return { window: "after", direction: directionOf(afterLikelihood), status: null };
  }
  if (after !== null && Math.abs(after) >= 100) {
    return { window: "after", direction: directionOf(after), status: null };
  }

  // Without the second projection "more than two days away" cannot be claimed.
  return { window: after === null ? "unknown" : "later", ...none };
}

/**
 * FPL's `price_change_hourly_rate` has no documented unit, so it is not shown. Instead: the step between the
 * two projections (24 hours apart) divided by 24.
 */
export function hourlyProgress(player: PricePlayer) {
  const after = player.afterProjectedPercent ?? null;
  if (after === null || player.priceLockedUntil || player.priceCalibrating) {
    return null;
  }

  return Math.round(((after - player.projectedPercent) / 24) * 100) / 100;
}

export function buildSquadPriceRows(squad: SquadPlayer[], players: PricePlayer[], now = Date.now()): SquadPriceRow[] {
  const byId = new Map(players.map((player) => [player.id, player]));

  return squad.map((member) => {
    // FPL drops players who have left the league from the price list; they keep their row with blanks.
    const price = byId.get(member.elementId);

    return {
      elementId: member.elementId,
      webName: member.webName,
      teamShortName: member.teamShortName,
      position: member.position,
      pickPosition: member.pickPosition,
      cost: price?.cost ?? member.nowCost,
      purchaseCost: member.purchaseCost,
      progress: price ? price.priceChangePercent : null,
      hourly: price ? hourlyProgress(price) : null,
      lockedUntil: price?.priceLockedUntil ?? null,
      timing: price ? priceTiming(price, now) : { window: "unknown", direction: null, status: null }
    };
  });
}

export type SquadPriceSortKey = "cost" | "purchase" | "progress" | "hourly" | "timing";

const WINDOW_RANK: Record<PriceWindow, number | null> = {
  next: 3,
  after: 2,
  later: 1,
  locked: null,
  calibrating: null,
  unknown: null
};

function sortValue(row: SquadPriceRow, key: SquadPriceSortKey) {
  switch (key) {
    case "cost":
      return row.cost;
    case "purchase":
      return row.purchaseCost;
    case "progress":
      return row.progress;
    case "hourly":
      return row.hourly;
    case "timing":
      return WINDOW_RANK[row.timing.window];
  }
}

/** Default order: furthest from zero first, as on the price changes screen. Blank values always go last. */
export function sortSquadPriceRows(rows: SquadPriceRow[], sort: { key: SquadPriceSortKey; dir: "asc" | "desc" } | null) {
  const byProgress = [...rows].sort(
    (left, right) => Math.abs(right.progress ?? 0) - Math.abs(left.progress ?? 0) || left.pickPosition - right.pickPosition
  );
  if (!sort) {
    return byProgress;
  }

  const factor = sort.dir === "desc" ? -1 : 1;
  return byProgress.sort((left, right) => {
    const a = sortValue(left, sort.key);
    const b = sortValue(right, sort.key);
    if (a === null || b === null) {
      return (a === null ? 1 : 0) - (b === null ? 1 : 0);
    }
    return factor * (a - b);
  });
}
