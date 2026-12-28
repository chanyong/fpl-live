/**
 * The small slice of one gameweek's public data that the analysis needs about players outside the squad (issue #111).
 * Built from the live ledger and catalog the job already holds; no extra FPL call. Pure.
 * Stored under the single snapshot key `market`, so removing that key restores the older snapshot.
 */

/** How many players per position each list keeps: enough to survive dropping the ones already owned. */
const KEEP = 6;
/** How many earlier gameweeks count as "form before the deadline". */
export const HOT_WEEKS = 4;
/** A week's score below this is not worth listing. */
const TOP_FLOOR = 6;

export type MarketPlayer = {
  id: number;
  name: string;
  team: string;
  /** 1 GK, 2 DEF, 3 MID, 4 FWD. */
  type: number;
  /** Points in this gameweek. */
  points: number;
  /** In tenths of a million, see SnapshotMarket.priceAt. */
  price: number;
  /** Points over the earlier weeks counted in hotWeeks. */
  prior?: number;
};

export type SnapshotMarket = {
  v: 1;
  /** Every player's non-zero points this week; a player not listed scored 0. */
  scores: Record<string, number>;
  /** "deadline": price at that week's deadline as worked out when saved. "later": the price on the day it was filled in. */
  priceAt: "deadline" | "later";
  /** Price of each squad player, same basis. */
  squad: Record<string, number>;
  /** Squad players' points over the same earlier weeks as `hot`. */
  squadPrior: Record<string, number>;
  /** Best of this week, per position. */
  top: MarketPlayer[];
  /** Best over the earlier weeks, per position: visible before the deadline. */
  hot: MarketPlayer[];
  /** Number of earlier weeks behind `hot` (0-4). */
  hotWeeks: number;
  /** Money left unspent, when the saving run already had it. */
  bank?: number;
};

export type MarketCatalogPlayer = { id: number; name: string; team: number; type: number; price?: number; costChangeEvent?: number };

export function scoresOf(live: Array<{ id: number; points: number }>): Record<string, number> {
  const scores: Record<string, number> = {};
  for (const entry of live) if (entry.points !== 0) scores[String(entry.id)] = entry.points;
  return scores;
}

/** Who left the squad since the week before; a free hit squad is skipped over because it reverts. */
export function soldSince(gw: number, squadIds: number[], weekOf: (gw: number) => { ids: number[]; chip: string | null } | undefined): number[] {
  let base = weekOf(gw - 1);
  if (base?.chip === "freehit") base = weekOf(gw - 2);
  const now = new Set(squadIds);
  return base && squadIds.length ? base.ids.filter((id) => !now.has(id)) : [];
}

export function buildMarket(input: {
  squadIds: number[];
  players: MarketCatalogPlayer[];
  teams: Array<{ id: number; short: string }>;
  live: Array<{ id: number; points: number }>;
  /** Scores of the earlier weeks that are on hand, any of gw-1..gw-4. */
  prior: Array<Record<string, number>>;
  /** True when the week being saved is still FPL's current one, so the deadline price can be worked out. */
  current: boolean;
  bank?: number;
  /** Players sold this week: left out of `top` and `hot`. */
  soldIds?: number[];
}): SnapshotMarket | undefined {
  // A catalog without prices cannot say what was affordable.
  if (!input.players.some((player) => player.price !== undefined)) return undefined;
  const clubs = new Map(input.teams.map((team) => [team.id, team.short]));
  const scores = scoresOf(input.live);
  const priceOf = (player: MarketCatalogPlayer) => (player.price ?? 0) - (input.current ? (player.costChangeEvent ?? 0) : 0);
  const priorOf = (id: number) => input.prior.reduce((total, week) => total + (week[String(id)] ?? 0), 0);
  const entry = (player: MarketCatalogPlayer): MarketPlayer => ({
    id: player.id,
    name: player.name,
    team: clubs.get(player.team) ?? `#${player.team}`,
    type: player.type,
    points: scores[String(player.id)] ?? 0,
    price: priceOf(player),
    ...(input.prior.length ? { prior: priorOf(player.id) } : {})
  });
  const sold = new Set(input.soldIds ?? []);
  const known = input.players.filter((player) => player.type >= 1 && player.type <= 4 && priceOf(player) > 0 && !sold.has(player.id));
  const best = (value: (id: number) => number, floor: number) =>
    [1, 2, 3, 4].flatMap((type) =>
      known
        .filter((player) => player.type === type && value(player.id) >= floor)
        .sort((a, b) => value(b.id) - value(a.id) || a.id - b.id)
        .slice(0, KEEP)
        .map(entry)
    );
  const catalog = new Map(input.players.map((player) => [player.id, player]));
  const squad: Record<string, number> = {};
  const squadPrior: Record<string, number> = {};
  for (const id of input.squadIds) {
    squadPrior[String(id)] = priorOf(id);
    const player = catalog.get(id);
    if (player && player.price !== undefined) squad[String(id)] = priceOf(player);
  }
  return {
    v: 1,
    scores,
    priceAt: input.current ? "deadline" : "later",
    squad,
    squadPrior,
    top: best((id) => scores[String(id)] ?? 0, TOP_FLOOR),
    hot: input.prior.length ? best(priorOf, 1) : [],
    hotWeeks: input.prior.length,
    ...(input.bank === undefined ? {} : { bank: input.bank })
  };
}
