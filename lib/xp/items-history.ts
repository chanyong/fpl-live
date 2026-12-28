import { mapWithConcurrency } from "@/lib/concurrency";
import { getEventLiveStats } from "@/lib/fpl-client";
import type { HistoryWeek, StatRow } from "@/lib/xp/items-model";

export type ItemsWeek = HistoryWeek & { fixtureIds: Map<number, number[]> };

/**
 * Player records of the gameweeks FPL has finished checking. Each is fetched once and kept for the life of the
 * server: a checked gameweek does not change. After a restart that is one FPL call per checked gameweek.
 *
 * While reads keep failing they are spaced out (10, 20, 40, then every 60 minutes), so an outage or a changed
 * response does not send the whole list to FPL again every time the table is rebuilt.
 */
const CONCURRENCY = 4;
export const RETRY_FIRST_MS = 10 * 60_000;
export const RETRY_MAX_MS = 60 * 60_000;

const weeks = new Map<number, ItemsWeek>();
const pending = new Map<number, Promise<ItemsWeek>>();
let seasonKey: string | null = null;
let failures = 0;
let retryAt = 0;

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
  events: Array<{ id: number; data_checked?: boolean; deadline_time?: string | null }>,
  now = Date.now()
): Promise<ItemsWeek[]> {
  const season = events[0]?.deadline_time ?? "";
  if (season !== seasonKey) {
    weeks.clear();
    pending.clear();
    failures = 0;
    retryAt = 0;
    seasonKey = season;
  }
  const checked = events.filter((event) => event.data_checked).map((event) => event.id);
  if (now < retryAt && checked.some((gw) => !weeks.has(gw))) {
    throw new Error("waiting before the next read of the player records");
  }
  const loaded = await mapWithConcurrency(checked, CONCURRENCY, loadWeek);
  const failed = loaded.find((result) => result.status === "rejected");
  if (failed) {
    // Requests that waited on the same reads count as one failure.
    if (now >= retryAt) {
      failures += 1;
      retryAt = now + Math.min(RETRY_FIRST_MS * 2 ** (failures - 1), RETRY_MAX_MS);
    }
    throw failed.reason;
  }
  failures = 0;
  retryAt = 0;
  return loaded.map((result) => (result as PromiseFulfilledResult<ItemsWeek>).value);
}

/** For tests: forget everything. */
export function resetItemsHistory() {
  weeks.clear();
  pending.clear();
  failures = 0;
  retryAt = 0;
  seasonKey = null;
}
