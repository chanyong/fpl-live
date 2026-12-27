import { priceStatus, type PriceStatus } from "@/lib/price-changes";
import type { SquadPlayer, SquadPrice } from "@/lib/squad-types";
import type { FplPosition } from "@/lib/types";

/**
 * The squad price table (issue #105), built from /api/entry-squad alone, so it costs FPL no extra call.
 * Nothing is predicted here; it only reads FPL's progress and projections.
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
  lockedUntil: string | null;
  timing: PriceTiming;
};

const directionOf = (value: number) => (value > 0 ? "rise" : value < 0 ? "drop" : null);

export function priceTiming(player: SquadPrice, now = Date.now()): PriceTiming {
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
 * `nextUpdate` is the first update after the data was read. Once it has passed, the projections are about an
 * update that already happened, so no expected time is shown until newer data arrives.
 */
export function buildSquadPriceRows(squad: SquadPlayer[], now = Date.now(), nextUpdate?: string): SquadPriceRow[] {
  const outdated = nextUpdate !== undefined && new Date(nextUpdate).getTime() <= now;
  const unknown: PriceTiming = { window: "unknown", direction: null, status: null };

  return squad.map((member) => {
    // No figures for a player who has left the league; he keeps his row with blanks.
    const price = member.price ?? null;

    return {
      elementId: member.elementId,
      webName: member.webName,
      teamShortName: member.teamShortName,
      position: member.position,
      pickPosition: member.pickPosition,
      cost: member.nowCost,
      purchaseCost: member.purchaseCost,
      progress: price ? price.priceChangePercent : null,
      lockedUntil: price?.priceLockedUntil ?? null,
      timing: price && !outdated ? priceTiming(price, now) : unknown
    };
  });
}

export type SquadPriceSortKey = "cost" | "purchase" | "progress" | "timing";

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
    case "timing":
      return WINDOW_RANK[row.timing.window];
  }
}

/** Default order: furthest from zero first, as on the price changes screen. Blank values always go last. */
export function sortSquadPriceRows(rows: SquadPriceRow[], sort: { key: SquadPriceSortKey; dir: "asc" | "desc" } | null) {
  const byProgress = [...rows].sort(
    (left, right) =>
      Number(left.progress === null) - Number(right.progress === null) ||
      Math.abs(right.progress ?? 0) - Math.abs(left.progress ?? 0) ||
      left.pickPosition - right.pickPosition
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
