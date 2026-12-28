import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseStore } from "@/lib/journal/supabase-store";

const store = createSupabaseStore({ url: "https://example.supabase.test", anonKey: "anon-test", serviceKey: "service-test" });

const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe("createProfile outcome", () => {
  it("only the team unique constraint counts as team_taken", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", reply(409, { code: "23505", message: 'duplicate key value violates unique constraint "journal_profiles_team_unique"' }));
    expect(await store.createProfile("u1", 5)).toBe("team_taken");

    vi.stubGlobal("fetch", reply(409, { code: "23505", message: 'duplicate key value violates unique constraint "journal_profiles_pkey"' }));
    expect(await store.createProfile("u1", 5)).toBe("error");

    vi.stubGlobal("fetch", reply(409, { code: "23503", message: "foreign key violation" }));
    expect(await store.createProfile("u1", 5)).toBe("error");

    vi.stubGlobal("fetch", reply(201, {}));
    expect(await store.createProfile("u1", 5)).toBe("ok");
  });
});

describe("signUp existing email", () => {
  it("flags a user with no identities as existing", async () => {
    vi.stubGlobal("fetch", reply(200, { id: "x", email: "a@b.co", identities: [] }));
    expect(await store.signUp("a@b.co", "password1")).toMatchObject({ existing: true });
    vi.stubGlobal("fetch", reply(200, { id: "x", email: "a@b.co", identities: [{}] }));
    expect(await store.signUp("a@b.co", "password1")).toMatchObject({ existing: false });
  });
});

describe("reads do not hide failures", () => {
  it("throws instead of returning an empty list", async () => {
    vi.stubGlobal("fetch", reply(500, { message: "down" }));
    await expect(store.listNotes("u1", "tok")).rejects.toThrow();
    await expect(store.listSnapshots("u1", "tok")).rejects.toThrow();
  });
});

describe("market backfill write", () => {
  it("patches only an existing row that still looks as read, and reports a row that is gone", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify([{ gw: 3 }]), { status: 200 }));
    vi.stubGlobal("fetch", fetchImpl);
    expect(await store.updateSnapshot("u1", 3, { a: 1 }, { totalPoints: 50, hotWeeks: null })).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toContain("user_id=eq.u1&gw=eq.3&snapshot->market=is.null&snapshot->>totalPoints=eq.50");
    expect(init!.method).toBe("PATCH");
    expect(JSON.parse(init!.body as string)).toEqual({ snapshot: { a: 1 } });

    vi.stubGlobal("fetch", reply(200, []));
    expect(await store.updateSnapshot("u1", 3, {}, { totalPoints: null, hotWeeks: 1 })).toBe(false);
  });
});
