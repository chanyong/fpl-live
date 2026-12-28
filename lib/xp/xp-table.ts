import { getBase, type FplBase } from "@/lib/public-data";
import { getItemsHistory } from "@/lib/xp/items-history";
import { buildItemsXpTable } from "@/lib/xp/items-table";
import { buildXpTable, targetGameweek, type XpTable } from "@/lib/xp/model";

/**
 * The shared xP table for every visitor, memoised for 10 minutes (plan 3-6). It is rebuilt early once the
 * target gameweek's deadline passes, so the table never targets a gameweek that already locked.
 *
 * FPL's bootstrap and fixtures come from getBase() (60 s memo, stale copy up to a day on an outage). Null means
 * FPL did not answer and nothing is cached, or the season is over.
 *
 * XP_MODEL=items switches to the item-based model; anything else (the default) is xp1. The item model also needs
 * one FPL call per checked gameweek. If those fail or take too long, the table is xp1 and says so in modelVersion.
 */
const TTL_MS = 10 * 60_000;
/** How long a request waits for the records, and how soon a table built without them is tried again. */
const HISTORY_DEADLINE_MS = 8_000;
const SLOW_RETRY_MS = 30_000;

let cache: { table: XpTable; items: boolean; expiresAt: number; deadlineAt: number | null } | null = null;

export function itemsModelEnabled(env: Record<string, string | undefined> = process.env) {
  return env.XP_MODEL?.trim() === "items";
}

async function itemsTable(base: FplBase, now: number): Promise<{ table: XpTable | null; slow: boolean }> {
  // Season over: there is nothing to predict, so ask for no records.
  if (!targetGameweek(base.bootstrap.events, now)) return { table: null, slow: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), HISTORY_DEADLINE_MS);
  });
  try {
    const request = getItemsHistory(base.bootstrap.events, now);
    // The request may stop waiting; a late failure must not surface as an unhandled rejection.
    request.catch(() => undefined);
    const history = await Promise.race([request, timeout]);
    if (history === "timeout") return { table: null, slow: true };
    return { table: buildItemsXpTable(base.bootstrap, base.fixtures, { history, lastSeason: null }, now), slow: false };
  } catch (error) {
    console.error("[xp] item model unavailable, using xp1:", error instanceof Error ? error.message : "unknown error");
    return { table: null, slow: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function getXpTable(now = Date.now()): Promise<XpTable | null> {
  const items = itemsModelEnabled();
  if (cache && cache.items === items && now < cache.expiresAt && (cache.deadlineAt === null || now < cache.deadlineAt)) {
    return cache.table;
  }

  const base = await getBase();
  if (!base) {
    return null;
  }

  const built = items ? await itemsTable(base, now) : null;
  const table = built?.table ?? buildXpTable(base.bootstrap, base.fixtures, now);
  if (!table) {
    return null;
  }

  cache = {
    table,
    items,
    expiresAt: now + (built?.slow ? SLOW_RETRY_MS : TTL_MS),
    deadlineAt: table.targetDeadline ? new Date(table.targetDeadline).getTime() : null
  };
  return table;
}

/** For tests: forget the memo. */
export function resetXpTableCache() {
  cache = null;
}
