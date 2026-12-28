/**
 * Expected points built item by item ("items1"): appearance, goals, assists, clean sheet, saves, bonus and so on are
 * estimated separately and added up. A port of the model that was compared on GW11~16 of 2026/27.
 *
 * About the numbers below: they are starting values written by hand (by an AI), not fitted by any procedure, and
 * unchanged since the first commit of the original, before the GW11~16 comparison. That commit was made after the
 * GW1~16 data had been downloaded, so it cannot be shown that they were chosen without knowledge of those weeks.
 * Pure functions: no I/O, same input gives the same result.
 */
export const ITEMS_MODEL_VERSION = "items1";

export const ITEMS_PARAMS = {
  startPriorWeight: 2,
  recencyDecay: 0.8,
  seasonMatches: 38,
  maxStart: 0.95,
  teamStarters: { gk: 1, outfield: 10 },
  subPrior: { 1: 0.02, 2: 0.2, 3: 0.35, 4: 0.4 } as Record<number, number>,
  subPriorWeight: 3,
  p60GivenStart: { 1: 0.98, 2: 0.92, 3: 0.85, 4: 0.82 } as Record<number, number>,
  p60PriorWeight: 3,
  p60GivenSub: 0.02,
  minutesIfStart: { 1: 90, 2: 85, 3: 79, 4: 78 } as Record<number, number>,
  minutesIfSub: 22,
  noRecordSlots: { 1: 1, 2: 4, 3: 4, 4: 1 } as Record<number, number>,
  noRecordStartInSlot: 0.6,
  noRecordStartOut: 0.12,
  noRecordGkOut: 0.05,
  leagueXg: 1.35,
  homeFactor: 1.1,
  awayFactor: 0.9,
  strengthSlope: 0.2,
  teamPriorWeight: 6,
  playerPrior90s: 8,
  positionShrink90s: 5,
  saveOpponentPower: 0.5,
  statusPlayChance: { a: 1, d: 0.5, i: 0, s: 0, u: 0, n: 0 } as Record<string, number>,
  goalPoints: { 1: 10, 2: 6, 3: 5, 4: 4 } as Record<number, number>,
  cleanSheetPoints: { 1: 4, 2: 4, 3: 1, 4: 0 } as Record<number, number>,
  savesPerPoint: 3,
  defconThreshold: { 2: 10, 3: 12, 4: 12 } as Record<number, number>
} as const;

const RATE_FIELDS = ["xg", "xa", "saves", "bonus", "yellow", "red", "ownGoals", "pensSaved", "pensMissed", "defcon"] as const;
type RateField = (typeof RATE_FIELDS)[number];
type Rates = Record<RateField, number>;

/** One player's totals for one finished gameweek (or, for last season, for the whole season). */
export type StatRow = Rates & { minutes: number; starts: number; goals: number; assists: number };

export type ItemsPlayer = {
  id: number;
  team: number;
  elementType: number;
  status: string;
  chance: number | null;
  nowCost: number;
  selectedByPercent: number;
};
export type ItemsTeam = { id: number; strengthHome: number; strengthAway: number };
/** `teamOf` is the club a player belonged to that week; without it his current club is used. */
export type HistoryWeek = { gw: number; rows: Map<number, StatRow>; teamOf?: Map<number, number> };
export type Pairing = { team_h: number; team_a: number };

export type ItemsInput = {
  /** The gameweek the information is from (the first one that has not locked). */
  nowGw: number;
  players: ItemsPlayer[];
  teams: ItemsTeam[];
  history: HistoryWeek[];
  /** Finished matches of the history gameweeks. */
  results: Array<Pairing & { event: number }>;
  /** Last season's totals per player. Null runs without them: league averages come from this season. */
  lastSeason: Map<number, StatRow> | null;
};

export type ItemsEstimate = { total: number; pStart: number; pPlay: number };

export type ItemsModel = {
  playChance(player: ItemsPlayer): number;
  /** Expected points of one match. `nextGameweek` applies the injury/availability information. */
  matchPoints(playerId: number, opponent: number, home: boolean, nextGameweek: boolean): ItemsEstimate;
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function poissonFloorMean(lambda: number, step: number) {
  let term = Math.exp(-lambda);
  let total = 0;
  for (let k = 0; k < 40; k += 1) {
    total += term * Math.floor(k / step);
    term *= lambda / (k + 1);
  }
  return total;
}

function poissonAtLeast(lambda: number, threshold: number) {
  let term = Math.exp(-lambda);
  let below = 0;
  for (let k = 0; k < threshold; k += 1) {
    below += term;
    term *= lambda / (k + 1);
  }
  return Math.max(0, 1 - below);
}

const emptyRates = () => Object.fromEntries(RATE_FIELDS.map((field) => [field, 0])) as Rates;

/** Per-position rates per 90 minutes, and how goals and assists compare with their expected figures. */
function leagueAverages(rows: Array<[number, StatRow]>) {
  const position = new Map<number, Rates>();
  for (const type of [1, 2, 3, 4]) {
    const sums = emptyRates();
    let minutes = 0;
    for (const [rowType, row] of rows) {
      if (rowType !== type) continue;
      minutes += row.minutes;
      for (const field of RATE_FIELDS) sums[field] += row[field];
    }
    if (minutes <= 0) return null;
    for (const field of RATE_FIELDS) sums[field] /= minutes / 90;
    position.set(type, sums);
  }
  let goals = 0;
  let assists = 0;
  let xg = 0;
  let xa = 0;
  for (const [, row] of rows) {
    goals += row.goals;
    assists += row.assists;
    xg += row.xg;
    xa += row.xa;
  }
  return xg > 0 && xa > 0 ? { position, goals: goals / xg, assists: assists / xa } : null;
}

/** Null when there is not enough to estimate from (no finished gameweek yet). */
export function buildItemsModel(input: ItemsInput): ItemsModel | null {
  const P = ITEMS_PARAMS;
  const { players, history, nowGw } = input;
  if (history.length === 0) return null;

  const byId = new Map(players.map((player) => [player.id, player]));
  const record = new Map([...(input.lastSeason ?? [])].filter(([, row]) => row.minutes > 0));
  const seasonRows: Array<[number, StatRow]> = [];
  const own = new Map<number, Array<[number, StatRow]>>();
  for (const week of history) {
    for (const [id, row] of week.rows) {
      const player = byId.get(id);
      if (!player) continue;
      seasonRows.push([player.elementType, row]);
      const list = own.get(id);
      if (list) list.push([week.gw, row]);
      else own.set(id, [[week.gw, row]]);
    }
  }
  const league = leagueAverages(
    input.lastSeason ? [...record].flatMap(([id, row]) => (byId.has(id) ? [[byId.get(id)!.elementType, row] as [number, StatRow]] : [])) : seasonRows
  );
  if (!league) return null;

  // ---- team attack / concede multipliers
  const attack = new Map<number, number>();
  const concede = new Map<number, number>();
  const played = new Map<number, number>();
  const add = (map: Map<number, number>, key: number, value: number) => map.set(key, (map.get(key) ?? 0) + value);
  for (const week of history) {
    const xg = new Map<number, number>();
    for (const [id, row] of week.rows) {
      const team = week.teamOf ? week.teamOf.get(id) : byId.get(id)?.team;
      if (team !== undefined) add(xg, team, row.xg);
    }
    for (const match of input.results) {
      if (match.event !== week.gw) continue;
      for (const [team, opponent] of [[match.team_h, match.team_a], [match.team_a, match.team_h]]) {
        add(attack, team, (xg.get(team) ?? 0) / P.leagueXg);
        add(concede, team, (xg.get(opponent) ?? 0) / P.leagueXg);
        add(played, team, 1);
      }
    }
  }
  const ratings = new Map(
    input.teams.map((team) => {
      const strength = (team.strengthHome + team.strengthAway) / 2;
      const n = (played.get(team.id) ?? 0) + P.teamPriorWeight;
      return [
        team.id,
        {
          attack: ((attack.get(team.id) ?? 0) + P.teamPriorWeight * Math.exp(P.strengthSlope * (strength - 3))) / n,
          concede: ((concede.get(team.id) ?? 0) + P.teamPriorWeight * Math.exp(-P.strengthSlope * (strength - 3))) / n
        }
      ];
    })
  );

  const playChance = (player: ItemsPlayer) => {
    if (player.status === "u") return 0;
    if (player.chance !== null && player.chance !== undefined) return clamp01(player.chance / 100);
    return P.statusPlayChance[player.status] ?? 1;
  };
  // Beyond the next gameweek FPL says nothing about fitness: everyone still in the league counts as fit.
  const farChance = (player: ItemsPlayer) => (player.status === "u" ? 0 : 1);

  // ---- start probabilities: one goalkeeper and ten outfield starters per club
  const startProbabilities = (chanceOf: (player: ItemsPlayer) => number) => {
    const slots = new Map<string, number[]>();
    const byPrice = [...players].sort((a, b) => b.nowCost - a.nowCost || b.selectedByPercent - a.selectedByPercent || a.id - b.id);
    for (const player of byPrice) {
      if (player.status === "u") continue;
      const key = `${player.team}:${player.elementType}`;
      const list = slots.get(key);
      if (list) list.push(player.id);
      else slots.set(key, [player.id]);
    }
    const groups = new Map<string, Array<{ id: number; raw: number; cap: number }>>();
    for (const player of players) {
      const type = player.elementType;
      const old = record.get(player.id);
      let prior: number;
      if (old) prior = Math.min(1, old.starts / P.seasonMatches);
      else {
        const inside = (slots.get(`${player.team}:${type}`) ?? []).slice(0, P.noRecordSlots[type]).includes(player.id);
        prior = inside ? P.noRecordStartInSlot : type === 1 ? P.noRecordGkOut : P.noRecordStartOut;
      }
      let weighted = 0;
      let weight = 0;
      for (const [gw, row] of own.get(player.id) ?? []) {
        const w = P.recencyDecay ** (nowGw - 1 - gw);
        weighted += w * row.starts;
        weight += w;
      }
      const chance = chanceOf(player);
      const raw = ((weighted + P.startPriorWeight * prior) / (weight + P.startPriorWeight)) * chance;
      const key = `${player.team}:${type === 1 ? "gk" : "outfield"}`;
      const member = { id: player.id, raw, cap: P.maxStart * chance };
      const list = groups.get(key);
      if (list) list.push(member);
      else groups.set(key, [member]);
    }
    const out = new Map<number, number>();
    for (const [key, members] of groups) {
      const target = key.endsWith(":gk") ? P.teamStarters.gk : P.teamStarters.outfield;
      let low = 0;
      let high = 1000;
      for (let i = 0; i < 100; i += 1) {
        const mid = (low + high) / 2;
        const total = members.reduce((sum, m) => sum + Math.min(m.cap, m.raw * mid), 0);
        if (total < target) low = mid;
        else high = mid;
      }
      for (const m of members) out.set(m.id, Math.min(m.cap, m.raw * high));
    }
    return out;
  };

  // ---- per-90 rates, last season (or the position average) blended with this season
  const rates = new Map(
    players.map((player) => {
      const average = league.position.get(player.elementType) ?? emptyRates();
      const old = record.get(player.id);
      const current = own.get(player.id) ?? [];
      const nineties = current.reduce((sum, [, row]) => sum + row.minutes, 0) / 90;
      const oldNineties = old ? old.minutes / 90 : 0;
      const result = emptyRates();
      for (const field of RATE_FIELDS) {
        const prior = ((old ? old[field] : 0) + average[field] * P.positionShrink90s) / (oldNineties + P.positionShrink90s);
        const total = current.reduce((sum, [, row]) => sum + row[field], 0);
        result[field] = (total + prior * P.playerPrior90s) / (nineties + P.playerPrior90s);
      }
      return [player.id, result];
    })
  );

  const starts = { next: startProbabilities(playChance), far: startProbabilities(farChance) };

  return {
    playChance,
    matchPoints(playerId, opponent, home, nextGameweek) {
      const player = byId.get(playerId);
      const mine = player && ratings.get(player.team);
      const theirs = ratings.get(opponent);
      if (!player || !mine || !theirs) return { total: 0, pStart: 0, pPlay: 0 };
      const type = player.elementType;
      const rate = rates.get(playerId)!;
      const chance = nextGameweek ? playChance(player) : farChance(player);
      const lambdaFor = P.leagueXg * mine.attack * theirs.concede * (home ? P.homeFactor : P.awayFactor);
      const lambdaAgainst = P.leagueXg * theirs.attack * mine.concede * (home ? P.awayFactor : P.homeFactor);

      const current = own.get(playerId) ?? [];
      const bench = current.filter(([, row]) => !row.starts);
      const started = current.filter(([, row]) => row.starts);
      const pSubGivenBench =
        (bench.filter(([, row]) => row.minutes > 0).length + P.subPriorWeight * P.subPrior[type]) / (bench.length + P.subPriorWeight);
      const p60GivenStart =
        (started.filter(([, row]) => row.minutes >= 60).length + P.p60PriorWeight * P.p60GivenStart[type]) / (started.length + P.p60PriorWeight);
      const pStart = (nextGameweek ? starts.next : starts.far).get(playerId) ?? 0;
      const pSub = Math.max(0, chance - pStart) * pSubGivenBench;
      const pPlay = pStart + pSub;
      const p60 = pStart * p60GivenStart + pSub * P.p60GivenSub;
      const minutesStart = P.minutesIfStart[type];
      const nineties = (pStart * minutesStart + pSub * P.minutesIfSub) / 90;
      const adjust = lambdaFor / (P.leagueXg * mine.attack);

      let conceded = 0;
      let saves = 0;
      let defcon = 0;
      for (const [probability, minutes] of [[pStart, minutesStart], [pSub, P.minutesIfSub]]) {
        const share = minutes / 90;
        if (type <= 2) conceded -= probability * poissonFloorMean(lambdaAgainst * share, 2);
        if (type === 1) {
          const saveRate = rate.saves * (lambdaAgainst / P.leagueXg) ** P.saveOpponentPower;
          saves += probability * poissonFloorMean(saveRate * share, P.savesPerPoint);
        }
        const threshold = P.defconThreshold[type];
        if (threshold) defcon += 2 * probability * poissonAtLeast(rate.defcon * share, threshold);
      }

      const total =
        pPlay + p60 +
        rate.xg * nineties * adjust * league.goals * P.goalPoints[type] +
        rate.xa * nineties * adjust * league.assists * 3 +
        p60 * Math.exp(-lambdaAgainst) * P.cleanSheetPoints[type] +
        conceded + saves + defcon +
        (5 * rate.pensSaved - 2 * rate.pensMissed + rate.bonus - rate.yellow - 3 * rate.red - 2 * rate.ownGoals) * nineties;
      return { total, pStart, pPlay };
    }
  };
}
