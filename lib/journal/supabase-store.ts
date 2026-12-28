import type { ChangeTeamResult, JournalNotes, JournalStore, JournalUser } from "@/lib/journal/types";

/**
 * Supabase implementation over plain fetch (GoTrue + PostgREST), so no SDK dependency is added.
 * Env names only; values live in Railway / GitHub secrets:
 *   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
 * User-scoped reads and writes go through the user's own token so row level security applies.
 * The service role key is used only for sign-up bookkeeping and the cron snapshot save.
 */
export function createSupabaseStore(env: { url: string; anonKey: string; serviceKey: string }): JournalStore {
  const base = env.url.replace(/\/$/, "");

  async function call(path: string, init: { method?: string; key: string; token?: string; body?: unknown; prefer?: string }) {
    const response = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: {
        apikey: init.key,
        Authorization: `Bearer ${init.token ?? init.key}`,
        "Content-Type": "application/json",
        ...(init.prefer ? { Prefer: init.prefer } : {})
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
      signal: AbortSignal.timeout(10_000)
    });
    return response;
  }

  const asUser = (raw: { id?: unknown; email?: unknown } | null): JournalUser | null =>
    raw && typeof raw.id === "string" ? { id: raw.id, email: typeof raw.email === "string" ? raw.email : "" } : null;

  const errorBody = async (response: Response) =>
    (await response.json().catch(() => null)) as { msg?: string; error_description?: string; message?: string; error_code?: string; code?: string | number } | null;

  const errorText = async (response: Response) => {
    const body = (await response.json().catch(() => null)) as { msg?: string; error_description?: string; message?: string } | null;
    return body?.msg ?? body?.error_description ?? body?.message ?? `status ${response.status}`;
  };

  return {
    async signUp(email, password, redirectTo) {
      const query = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : "";
      const response = await call(`/auth/v1/signup${query}`, { method: "POST", key: env.anonKey, body: { email, password } });
      if (!response.ok) return { error: await errorText(response) };
      const body = (await response.json()) as {
        user?: { id?: unknown; email?: unknown; identities?: unknown[] };
        id?: unknown;
        email?: unknown;
        identities?: unknown[];
      };
      const raw = body.user ?? body;
      const user = asUser(raw);
      if (!user) return { error: "signup failed" };
      // An already-registered email comes back as a user with an empty identities list.
      return { user, existing: Array.isArray(raw.identities) && raw.identities.length === 0 };
    },
    async signIn(email, password) {
      const response = await call("/auth/v1/token?grant_type=password", { method: "POST", key: env.anonKey, body: { email, password } });
      if (!response.ok) {
        const body = await errorBody(response);
        const code = body?.error_code ?? (typeof body?.code === "string" ? body.code : undefined);
        return { error: body?.msg ?? body?.error_description ?? body?.message ?? `status ${response.status}`, code };
      }
      const body = (await response.json()) as { access_token?: string; user?: { id?: unknown; email?: unknown } };
      const user = asUser(body.user ?? null);
      return user && body.access_token ? { accessToken: body.access_token, user } : { error: "login failed" };
    },
    async requestPasswordReset(email, redirectTo) {
      const response = await call(`/auth/v1/recover?redirect_to=${encodeURIComponent(redirectTo)}`, { method: "POST", key: env.anonKey, body: { email } });
      if (!response.ok) console.error(`journal: recover request failed (${response.status})`);
    },
    async resendConfirmation(email, redirectTo) {
      const response = await call(`/auth/v1/resend?redirect_to=${encodeURIComponent(redirectTo)}`, { method: "POST", key: env.anonKey, body: { type: "signup", email } });
      if (!response.ok) console.error(`journal: resend request failed (${response.status})`);
    },
    async updatePassword(accessToken, password) {
      const response = await call("/auth/v1/user", { method: "PUT", key: env.anonKey, token: accessToken, body: { password } });
      if (response.ok) {
        // Drop the recovery session so the mail token is not left usable; a failure here does not undo the change.
        await call("/auth/v1/logout?scope=global", { method: "POST", key: env.anonKey, token: accessToken }).catch(() => undefined);
        return "ok";
      }
      console.error(`journal: password update failed (${response.status})`);
      return response.status === 401 || response.status === 403 ? "invalid_token" : "error";
    },
    async signOut(accessToken) {
      await call("/auth/v1/logout", { method: "POST", key: env.anonKey, token: accessToken }).catch(() => undefined);
    },
    async getUser(accessToken) {
      const response = await call("/auth/v1/user", { key: env.anonKey, token: accessToken });
      return response.ok ? asUser((await response.json()) as { id?: unknown; email?: unknown }) : null;
    },
    async deleteUser(userId) {
      const response = await call(`/auth/v1/admin/users/${encodeURIComponent(userId)}`, { method: "DELETE", key: env.serviceKey });
      if (!response.ok) console.error(`journal: user delete failed (${response.status})`);
    },
    async teamTaken(teamId) {
      const response = await call(`/rest/v1/journal_profiles?select=user_id&fpl_team_id=eq.${teamId}&limit=1`, { key: env.serviceKey });
      return response.ok ? ((await response.json()) as unknown[]).length > 0 : true;
    },
    async createProfile(userId, teamId) {
      const response = await call("/rest/v1/journal_profiles", {
        method: "POST",
        key: env.serviceKey,
        body: { user_id: userId, fpl_team_id: teamId }
      });
      if (response.ok) return "ok";
      const body = (await response.json().catch(() => null)) as { code?: string; message?: string; details?: string } | null;
      const text = `${body?.message ?? ""} ${body?.details ?? ""}`;
      if (body?.code === "23505" && text.includes("journal_profiles_team_unique")) return "team_taken";
      console.error(`journal: profile create failed (${response.status}, ${body?.code ?? "no code"})`);
      return "error";
    },
    async getProfile(userId) {
      const response = await call(`/rest/v1/journal_profiles?select=fpl_team_id,team_changed_at&user_id=eq.${encodeURIComponent(userId)}&limit=1`, { key: env.serviceKey });
      // A failed read is not "no profile": callers answer 5xx instead of "not your team".
      if (!response.ok) throw new Error(`profile read failed (${response.status})`);
      const rows = (await response.json()) as Array<{ fpl_team_id: number; team_changed_at?: string | null }>;
      return rows[0] ? { teamId: rows[0].fpl_team_id, teamChangedAt: rows[0].team_changed_at ?? null } : null;
    },
    async changeTeam(userId, teamId, cooldownDays): Promise<ChangeTeamResult> {
      const response = await call("/rest/v1/rpc/journal_change_team", {
        method: "POST",
        key: env.serviceKey,
        body: { p_user: userId, p_team: teamId, p_cooldown_days: cooldownDays }
      });
      if (!response.ok) {
        console.error(`journal: team change failed (${response.status})`);
        return { code: "error" };
      }
      const body = (await response.json().catch(() => null)) as { ok?: unknown; reason?: unknown; next_change_at?: unknown } | null;
      if (body?.ok === true) return { code: "ok" };
      if (body?.reason === "same_team" || body?.reason === "team_taken") return { code: body.reason };
      if (body?.reason === "too_soon" && typeof body.next_change_at === "string") {
        const at = Date.parse(body.next_change_at);
        if (Number.isFinite(at)) return { code: "too_soon", nextChangeAt: new Date(at).toISOString() };
      }
      console.error("journal: team change returned an unknown answer");
      return { code: "error" };
    },
    async listProfiles() {
      const response = await call("/rest/v1/journal_profiles?select=user_id,fpl_team_id", { key: env.serviceKey });
      if (!response.ok) throw new Error(`profiles read failed (${response.status})`);
      return ((await response.json()) as Array<{ user_id: string; fpl_team_id: number }>).map((row) => ({ userId: row.user_id, teamId: row.fpl_team_id }));
    },
    async listSnapshots(userId, accessToken) {
      const response = await call(`/rest/v1/journal_snapshots?select=gw,snapshot&user_id=eq.${encodeURIComponent(userId)}&order=gw.desc`, { key: env.anonKey, token: accessToken });
      if (!response.ok) throw new Error(`snapshots read failed (${response.status})`);
      return (await response.json()) as Array<{ gw: number; snapshot: unknown }>;
    },
    async savedGws(userId) {
      const response = await call(`/rest/v1/journal_snapshots?select=gw&user_id=eq.${encodeURIComponent(userId)}`, { key: env.serviceKey });
      if (!response.ok) throw new Error(`snapshots read failed (${response.status})`);
      return ((await response.json()) as Array<{ gw: number }>).map((row) => row.gw);
    },
    async squadsOf(userId) {
      const response = await call(`/rest/v1/journal_snapshots?select=gw,starters:snapshot->starters,bench:snapshot->bench,chip:snapshot->>chip,scores:snapshot->market->scores&user_id=eq.${encodeURIComponent(userId)}`, { key: env.serviceKey });
      if (!response.ok) throw new Error(`squads read failed (${response.status})`);
      return (await response.json()) as Array<{ gw: number; starters: number[] | null; bench: number[] | null; chip: string | null; scores: Record<string, number> | null }>;
    },
    async snapshotsOf(userId) {
      const response = await call(`/rest/v1/journal_snapshots?select=gw,snapshot&user_id=eq.${encodeURIComponent(userId)}&order=gw.asc`, { key: env.serviceKey });
      if (!response.ok) throw new Error(`snapshots read failed (${response.status})`);
      return (await response.json()) as Array<{ gw: number; snapshot: unknown }>;
    },
    async saveSnapshot(userId, gw, snapshot, options) {
      const response = await call("/rest/v1/journal_snapshots", {
        method: "POST",
        key: env.serviceKey,
        prefer: "resolution=merge-duplicates",
        // merge-duplicates only updates the columns sent, so leaving saved_at out keeps the original save time.
        body: options?.keepSavedAt ? { user_id: userId, gw, snapshot } : { user_id: userId, gw, snapshot, saved_at: new Date().toISOString() }
      });
      if (!response.ok) throw new Error(`snapshot save failed (${response.status})`);
    },
    async updateSnapshot(userId, gw, snapshot, expected) {
      const filters = [
        `user_id=eq.${encodeURIComponent(userId)}`,
        `gw=eq.${Number(gw)}`,
        expected.hotWeeks === null ? "snapshot->market=is.null" : `snapshot->market->>hotWeeks=eq.${Number(expected.hotWeeks)}`,
        ...(expected.totalPoints === null ? [] : [`snapshot->>totalPoints=eq.${Number(expected.totalPoints)}`]),
        "select=gw"
      ];
      // PATCH sends only `snapshot`, so saved_at stays, and a row deleted since the read is not brought back.
      const response = await call(`/rest/v1/journal_snapshots?${filters.join("&")}`, {
        method: "PATCH",
        key: env.serviceKey,
        prefer: "return=representation",
        body: { snapshot }
      });
      if (!response.ok) throw new Error(`snapshot update failed (${response.status})`);
      return ((await response.json()) as unknown[]).length > 0;
    },
    async listNotes(userId, accessToken) {
      const response = await call(`/rest/v1/journal_notes?select=gw,review,good,bad,plan,principles&user_id=eq.${encodeURIComponent(userId)}`, { key: env.anonKey, token: accessToken });
      if (!response.ok) throw new Error(`notes read failed (${response.status})`);
      return (await response.json()) as JournalNotes[];
    },
    async saveNotes(userId, accessToken, notes) {
      const response = await call("/rest/v1/journal_notes", {
        method: "POST",
        key: env.anonKey,
        token: accessToken,
        prefer: "resolution=merge-duplicates",
        body: { user_id: userId, ...notes, updated_at: new Date().toISOString() }
      });
      if (!response.ok) throw new Error(`notes save failed (${response.status})`);
    }
  };
}

export function storeFromEnv(): JournalStore | null {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && anonKey && serviceKey ? createSupabaseStore({ url, anonKey, serviceKey }) : null;
}
