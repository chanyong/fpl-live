import { mapWithConcurrency } from "@/lib/concurrency";
import { getEventLiveStats } from "@/lib/fpl-client";
import type { HistoryWeek, StatRow } from "@/lib/xp/items-model";

export type ItemsWeek = HistoryWeek & { fixtureIds: Map<number, number[]> };

/**
 * Player records of the gameweeks FPL has finished checking. Each is fetched once and kept for the life of the
 * server: a checked gameweek does not change. After a restart that is one FPL call per checked gameweek.
 */
const CONCURRENCY = 4;

const weeks = new Map<number, ItemsWeek>();
const pending = new Map<number, Promise<ItemsWeek>>();
let seasonKey: string | null = null;

async function fetchWeek(gw: number): Promise<ItemsWeek> {
  const live = await getEventLiveStats(gw);
  const rows = new Map<number, StatRow>(
    live.elements.map(({ id, stats }) => [
      id,
      {
        minutes: stats.minutes,
        starts: stats.starts,
        goals: stats.goals_scored,
        assists: stats.assists,
        saves: stats.saves,
        bonus: stats.bonus,
        yellow: stats.yellow_cards,
        red: stats.red_cards,
        ownGoals: stats.own_goals,
        pensSaved: stats.penalties_saved,
        pensMissed: stats.penalties_missed,
        defcon: stats.defensive_contribution,
        xg: stats.expected_goals,
        xa: stats.expected_assists
      }
    ])
  );
  if (rows.size === 0) {
    throw new Error(`FPL returned no player records for gameweek ${gw}`);
  }
  return { gw, rows, fixtureIds: new Map(live.elements.map(({ id, explain }) => [id, explain.map((entry) => entry.fixture)])) };
}

function loadWeek(gw: number) {
  const cached = weeks.get(gw);
  if (cached) return Promise.resolve(cached);
  let request = pending.get(gw);
  if (!request) {
    request = fetchWeek(gw)
      .then((week) => {
        weeks.set(gw, week);
        return week;
      })
      .finally(() => pending.delete(gw));
    pending.set(gw, request);
  }
  return request;
}

/** Rejects when any gameweek is missing: a partial history would quietly give other numbers. */
export async function getItemsHistory(
  events: Array<{ id: number; data_checked?: boolean; deadline_time?: string | null }>
): Promise<ItemsWeek[]> {
  const season = events[0]?.deadline_time ?? "";
  if (season !== seasonKey) {
    weeks.clear();
    pending.clear();
    seasonKey = season;
  }
  const checked = events.filter((event) => event.data_checked).map((event) => event.id);
  const loaded = await mapWithConcurrency(checked, CONCURRENCY, loadWeek);
  return loaded.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** For tests: forget everything. */
export function resetItemsHistory() {
  weeks.clear();
  pending.clear();
  seasonKey = null;
}
