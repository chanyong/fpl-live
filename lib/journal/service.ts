import { timingSafeEqual } from "node:crypto";
import { buildWeeklySnapshot, getDueSnapshotGws, hasSnapshotDetail, mergeDetailIntoSnapshot, type SnapshotDetail, type SnapshotEvent, type WeeklySnapshot } from "@/lib/journal-snapshot";
import { buildMarket, HOT_WEEKS, scoresOf, soldSince } from "@/lib/journal/market";
import { journalReturnUrl } from "@/lib/journal/recovery";
import { isAllowedEntry } from "@/lib/ai/allowed-entry";
import { TEAM_CHANGE_COOLDOWN_DAYS, type JournalStore } from "@/lib/journal/types";

export type SignupResult =
  | { ok: true; needsConfirmation: boolean }
  | { ok: false; code: "team_not_found" | "fpl_unavailable" | "team_taken" | "signup_failed"; message?: string };

export type TeamCheck = "found" | "missing" | "unavailable";

/** Sign-up: verify the FPL team exists, block a team that already has an account, then create the account. */
export async function signUpMember(
  store: JournalStore,
  input: { email: string; password: string; teamId: number },
  checkTeam: (teamId: number) => Promise<TeamCheck>
): Promise<SignupResult> {
  const team = await checkTeam(input.teamId);
  if (team === "missing") return { ok: false, code: "team_not_found" };
  if (team === "unavailable") return { ok: false, code: "fpl_unavailable" };
  if (await store.teamTaken(input.teamId)) return { ok: false, code: "team_taken" };

  const created = await store.signUp(input.email, input.password, journalReturnUrl());
  if ("error" in created) return { ok: false, code: "signup_failed", message: created.error };

  // Existing email: answer exactly like a new sign-up so the form cannot be used to probe for accounts,
  // and never touch that account.
  if (created.existing) return { ok: true, needsConfirmation: true };

  const saved = await store.createProfile(created.user.id, input.teamId);
  if (saved === "team_taken") {
    // Lost a race for the same team number: drop only the account we just made.
    try {
      await store.deleteUser(created.user.id);
    } catch (error) {
      console.error("journal: could not remove half-made account", error instanceof Error ? error.message : "unknown");
    }
    return { ok: false, code: "team_taken" };
  }
  // "error": keep the account (it may be someone else's unconfirmed one); same response as success.
  return { ok: true, needsConfirmation: true };
}

type BuildInput = Parameters<typeof buildWeeklySnapshot>[0];

export type FplSource = {
  events(): Promise<SnapshotEvent[]>;
  history(teamId: number): Promise<BuildInput["history"]>;
  picks(teamId: number, gw: number): Promise<{ picks: BuildInput["picks"]; autoSubs: Array<{ in: number; out: number }> }>;
  fixtures(): Promise<BuildInput["fixtures"]>;
  /** Player and club names (bootstrap-static). Fetched once per run. Optional so older callers keep working. */
  catalog?(): Promise<Pick<SnapshotDetail, "players" | "teams">>;
  /** One gameweek's live ledger (event/{gw}/live, ~450KB). Fetched once per gameweek per run, never per member. */
  live?(gw: number): Promise<SnapshotDetail["live"]>;
};

export type SnapshotJobResult = { users: number; saved: number; failed: number };

/** Run-wide FPL data shared by all members: one catalog call and one live call per gameweek. */
function createDetailLoader(fpl: FplSource, events: SnapshotEvent[]) {
  let catalog: Promise<Pick<SnapshotDetail, "players" | "teams">> | null = null;
  const live = new Map<number, Promise<SnapshotDetail["live"]>>();
  return async (gw: number, autoSubs: SnapshotDetail["autoSubs"]): Promise<SnapshotDetail | undefined> => {
    if (!fpl.catalog || !fpl.live) return undefined;
    catalog ??= fpl.catalog();
    if (!live.has(gw)) live.set(gw, fpl.live(gw));
    // A rejected promise stays cached for this run only: the same week fails once per member, not once per call.
    const [names, ledger] = await Promise.all([catalog, live.get(gw)!]);
    const event = events.find((item) => item.id === gw);
    return { ...names, live: ledger, autoSubs, average: event?.average_entry_score ?? null, highest: event?.highest_score ?? null };
  };
}

/**
 * Cron job body. For every member, saves each finished gameweek that has no row yet.
 * One member's failure never stops the others; the next run retries, which also fills missed weeks.
 */
export async function runSnapshotJob(store: JournalStore, fpl: FplSource): Promise<SnapshotJobResult> {
  const [profiles, events, fixtures] = await Promise.all([store.listProfiles(), fpl.events(), fpl.fixtures()]);
  const result: SnapshotJobResult = { users: profiles.length, saved: 0, failed: 0 };
  const loadDetail = createDetailLoader(fpl, events);

  for (const profile of profiles) {
    try {
      const due = getDueSnapshotGws(events, await store.savedGws(profile.userId));
      if (due.length === 0) continue;
      const history = await fpl.history(profile.teamId);
      // Our own saved weeks (no FPL call), read once and only when there is a week to build. null: no `watch` this run.
      let squads: Map<number, SavedSquad> | null | undefined = fpl.catalog && fpl.live ? undefined : null;
      for (const gw of due) {
        try {
          // No history row (team joined mid-season or blank week): nothing to save, no picks call, not a failure.
          if (!history.current.some((row) => row.event === gw)) continue;
          if (squads === undefined) squads = await savedSquads(store, profile);
          const { picks, autoSubs } = await fpl.picks(profile.teamId, gw);
          const detail = await loadDetail(gw, autoSubs);
          const recent = squads;
          // Scores of earlier weeks come from what is already saved (or was just built), never from another call.
          const prior = Array.from({ length: HOT_WEEKS }, (_, back) => recent?.get(gw - back - 1)?.scores).flatMap((scores) => (scores ? [scores] : []));
          const snapshot: WeeklySnapshot | null = buildWeeklySnapshot({
            gw,
            history,
            picks,
            fixtures,
            detail,
            watchIds: recent ? [1, 2, 3].flatMap((back) => recent.get(gw - back)?.ids ?? []) : undefined,
            market: {
              prior,
              current: events.some((event) => event.id === gw && event.is_current === true),
              soldIds: soldSince(gw, picks.map((pick) => pick.element), (week) => recent?.get(week))
            }
          });
          if (!snapshot) continue;
          await store.saveSnapshot(profile.userId, gw, snapshot);
          squads?.set(gw, { ids: [...snapshot.starters, ...snapshot.bench], chip: snapshot.chip, scores: snapshot.market?.scores ?? null });
          result.saved += 1;
        } catch (error) {
          result.failed += 1;
          logFailure(profile.teamId, gw, error);
        }
      }
    } catch (error) {
      result.failed += 1;
      logFailure(profile.teamId, null, error);
    }
  }
  return result;
}

type SavedSquad = { ids: number[]; chip: string | null; scores: Record<string, number> | null };

/** GW -> squad ids and week scores of the member's saved weeks, or null when the read failed. */
async function savedSquads(store: JournalStore, profile: { userId: string; teamId: number }) {
  try {
    const rows = await store.squadsOf(profile.userId);
    return new Map<number, SavedSquad>(rows.map((row) => [row.gw, { ids: [...(row.starters ?? []), ...(row.bench ?? [])], chip: row.chip ?? null, scores: row.scores ?? null }]));
  } catch (error) {
    logFailure(profile.teamId, null, error);
    return null;
  }
}

export type BackfillOptions = {
  /** Nothing is written unless this is exactly true. */
  write?: boolean;
  /** Only these gameweeks. */
  gws?: number[];
  /** Attempt only the first N member-weeks of the plan (GW ascending); failures and skipped weeks count toward N. */
  limit?: number;
};

export type BackfillResult = {
  dryRun: boolean;
  users: number;
  /** Member-weeks whose saved snapshot lacks the #27 detail. */
  targets: number;
  byGw: Record<string, number>;
  written: number;
  failed: number;
};

/**
 * Re-fills snapshots saved before issue #27 with the player ledger and match results.
 * Dry run is the default: it only reads our own store and reports what it would touch, with no FPL calls.
 * A write keeps every existing value as saved (and saved_at) and only appends the new keys (mergeDetailIntoSnapshot),
 * so undoing it is just removing those keys (see the rollback SQL in issue #27).
 */
export async function runSnapshotBackfill(store: JournalStore, fpl: FplSource, options: BackfillOptions = {}): Promise<BackfillResult> {
  const write = options.write === true;
  const only = options.gws ? new Set(options.gws) : null;
  const limit = options.limit ?? Infinity;
  const profiles = await store.listProfiles();
  const result: BackfillResult = { dryRun: !write, users: profiles.length, targets: 0, byGw: {}, written: 0, failed: 0 };
  const plan: Array<{ userId: string; teamId: number; gw: number; old: unknown }> = [];

  for (const profile of profiles) {
    try {
      for (const row of await store.snapshotsOf(profile.userId)) {
        if (hasSnapshotDetail(row.snapshot) || (only && !only.has(row.gw))) continue;
        plan.push({ userId: profile.userId, teamId: profile.teamId, gw: row.gw, old: row.snapshot });
      }
    } catch (error) {
      result.failed += 1;
      logFailure(profile.teamId, null, error);
    }
  }
  plan.sort((a, b) => a.gw - b.gw);
  result.targets = plan.length;
  for (const item of plan) result.byGw[String(item.gw)] = (result.byGw[String(item.gw)] ?? 0) + 1;
  if (!write) return result;

  const [events, fixtures] = await Promise.all([fpl.events(), fpl.fixtures()]);
  const loadDetail = createDetailLoader(fpl, events);
  const histories = new Map<number, Promise<BuildInput["history"]>>();

  for (const item of plan.slice(0, limit)) {
    try {
      if (!histories.has(item.teamId)) histories.set(item.teamId, fpl.history(item.teamId));
      const history = await histories.get(item.teamId)!;
      const { picks, autoSubs } = await fpl.picks(item.teamId, item.gw);
      const detail = await loadDetail(item.gw, autoSubs);
      if (!detail) throw new Error("backfill needs catalog and live data");
      const fresh = buildWeeklySnapshot({ gw: item.gw, history, picks, fixtures, detail });
      if (!fresh) continue;
      const old = typeof item.old === "object" && item.old !== null ? item.old : {};
      await store.saveSnapshot(item.userId, item.gw, mergeDetailIntoSnapshot(old as Record<string, unknown>, fresh), { keepSavedAt: true });
      result.written += 1;
    } catch (error) {
      result.failed += 1;
      logFailure(item.teamId, item.gw, error);
    }
  }
  return result;
}

export type MarketBackfillResult = {
  dryRun: boolean;
  users: number;
  /** Member-weeks without `market`, or with form from fewer earlier weeks than there are. */
  targets: number;
  byGw: Record<string, number>;
  /** event/{gw}/live calls a write of this plan makes: once per gameweek, whatever the number of members. */
  liveCalls: number;
  written: number;
  /** Rows deleted or changed between the read and the write; left as they are. */
  skipped: number;
  failed: number;
};

/**
 * Adds `market` (issue #111) to saved weeks that lack it. Dry run is the default and reads only our own store.
 * A write calls bootstrap-static once and event/{gw}/live once per gameweek of that request, never picks or history,
 * changes that one key and nothing else, keeps saved_at and never creates a row. A week the job saved without all the
 * earlier weeks' form is rebuilt (its bank is kept, prices become today's). Complete rows are left alone, so running
 * it again changes nothing; removing the key restores the original.
 */
export async function runMarketBackfill(store: JournalStore, fpl: FplSource, options: BackfillOptions = {}): Promise<MarketBackfillResult> {
  const write = options.write === true;
  const only = options.gws ? new Set(options.gws) : null;
  const profiles = await store.listProfiles();
  const result: MarketBackfillResult = { dryRun: !write, users: profiles.length, targets: 0, byGw: {}, liveCalls: 0, written: 0, skipped: 0, failed: 0 };
  const plan: Array<{ userId: string; teamId: number; gw: number; old: Record<string, unknown> }> = [];
  /** Every saved week's squad, to tell who was sold in a target week. */
  const squads = new Map<string, Map<number, { ids: number[]; chip: string | null }>>();
  const idsOf = (snapshot: Record<string, unknown>) => [snapshot.starters, snapshot.bench].flatMap((list) => (Array.isArray(list) ? (list as number[]) : []));

  for (const profile of profiles) {
    try {
      const weeks = new Map<number, { ids: number[]; chip: string | null }>();
      squads.set(profile.userId, weeks);
      for (const row of await store.snapshotsOf(profile.userId)) {
        const old = row.snapshot;
        if (typeof old === "object" && old !== null) {
          const saved = old as Record<string, unknown>;
          weeks.set(row.gw, { ids: idsOf(saved), chip: typeof saved.chip === "string" ? saved.chip : null });
        }
        if (typeof old !== "object" || old === null || (only && !only.has(row.gw))) continue;
        const market = (old as WeeklySnapshot).market;
        if (market && !(market.hotWeeks < Math.min(HOT_WEEKS, row.gw - 1))) continue;
        plan.push({ userId: profile.userId, teamId: profile.teamId, gw: row.gw, old: old as Record<string, unknown> });
      }
    } catch (error) {
      result.failed += 1;
      logFailure(profile.teamId, null, error);
    }
  }
  plan.sort((a, b) => a.gw - b.gw);
  result.targets = plan.length;
  for (const item of plan) result.byGw[String(item.gw)] = (result.byGw[String(item.gw)] ?? 0) + 1;

  const batch = plan.slice(0, options.limit ?? Infinity);
  const weeksBefore = (gw: number) => Array.from({ length: HOT_WEEKS }, (_, back) => gw - back - 1).filter((week) => week >= 1);
  result.liveCalls = new Set(batch.flatMap((item) => [item.gw, ...weeksBefore(item.gw)])).size;
  if (!write || batch.length === 0) return result;
  if (!fpl.catalog || !fpl.live) throw new Error("backfill needs catalog and live data");

  const [events, catalog] = await Promise.all([fpl.events(), fpl.catalog()]);
  const live = new Map<number, Promise<SnapshotDetail["live"]>>();
  const liveOf = (gw: number) => {
    if (!live.has(gw)) live.set(gw, fpl.live!(gw));
    return live.get(gw)!;
  };

  for (const item of batch) {
    try {
      const ledger = await liveOf(item.gw);
      const prior: Array<Record<string, number>> = [];
      for (const week of weeksBefore(item.gw)) prior.push(scoresOf(await liveOf(week)));
      const ids = idsOf(item.old);
      const before = (item.old as WeeklySnapshot).market;
      const market = buildMarket({
        squadIds: ids,
        players: catalog.players,
        teams: catalog.teams,
        live: ledger,
        prior,
        current: events.some((event) => event.id === item.gw && event.is_current === true),
        bank: before?.bank,
        soldIds: soldSince(item.gw, ids, (week) => squads.get(item.userId)?.get(week))
      });
      if (!market) throw new Error("catalog has no prices");
      const totalPoints = typeof item.old.totalPoints === "number" ? item.old.totalPoints : null;
      const updated = await store.updateSnapshot(item.userId, item.gw, { ...item.old, market }, { totalPoints, hotWeeks: before?.hotWeeks ?? null });
      if (updated) result.written += 1;
      else result.skipped += 1;
    } catch (error) {
      result.failed += 1;
      logFailure(item.teamId, item.gw, error);
    }
  }
  return result;
}

/** Constant-time check of the cron secret header. */
export function isValidCronSecret(provided: string | null, expected: string | undefined) {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Team number and a status/short reason only: no tokens, emails or keys. */
function logFailure(teamId: number, gw: number | null, error: unknown) {
  const reason = error instanceof Error ? error.message.slice(0, 120) : "unknown";
  console.error(`journal snapshot failed: team ${teamId}${gw === null ? "" : ` gw ${gw}`}: ${reason}`);
}

export type ChangeTeamOutcome =
  | { ok: true }
  | { ok: false; code: "same_team" | "team_locked" | "team_taken" | "team_not_found" | "fpl_unavailable" | "change_failed" }
  | { ok: false; code: "too_soon"; nextChangeAt: string };

/** When the registered team may be changed again, or null when it may be changed now. */
export function nextTeamChangeAt(teamChangedAt: string | null, cooldownDays = TEAM_CHANGE_COOLDOWN_DAYS, now = Date.now()): string | null {
  if (!teamChangedAt) return null;
  const changed = Date.parse(teamChangedAt);
  if (!Number.isFinite(changed)) return null;
  const next = changed + cooldownDays * 24 * 60 * 60 * 1000;
  return next > now ? new Date(next).toISOString() : null;
}

/**
 * A member changes the FPL team on the account (issue #47). The cheap checks run first so a blocked request makes no
 * FPL call: same team, then the cooldown. The database function repeats both under a row lock, so two quick requests
 * cannot both pass; it also removes the old team's auto-saved snapshots.
 */
export async function changeMemberTeam(
  store: JournalStore,
  userId: string,
  teamId: number,
  checkTeam: (teamId: number) => Promise<TeamCheck>,
  now = Date.now()
): Promise<ChangeTeamOutcome> {
  let profile;
  try {
    profile = await store.getProfile(userId);
  } catch {
    return { ok: false, code: "change_failed" };
  }
  if (profile?.teamId === teamId) return { ok: false, code: "same_team" };
  // The account holding a team on the AI allow list keeps it: once released, anyone could register that team and
  // reach the paid analysis, and the holder could not take it back for the whole cooldown.
  if (profile && isAllowedEntry(profile.teamId)) return { ok: false, code: "team_locked" };
  const wait = profile ? nextTeamChangeAt(profile.teamChangedAt, TEAM_CHANGE_COOLDOWN_DAYS, now) : null;
  if (wait) return { ok: false, code: "too_soon", nextChangeAt: wait };

  const team = await checkTeam(teamId);
  if (team === "missing") return { ok: false, code: "team_not_found" };
  if (team === "unavailable") return { ok: false, code: "fpl_unavailable" };

  const result = await store.changeTeam(userId, teamId, TEAM_CHANGE_COOLDOWN_DAYS);
  switch (result.code) {
    case "ok":
      return { ok: true };
    case "too_soon":
      return { ok: false, code: "too_soon", nextChangeAt: result.nextChangeAt };
    case "same_team":
    case "team_taken":
      return { ok: false, code: result.code };
    default:
      return { ok: false, code: "change_failed" };
  }
}
