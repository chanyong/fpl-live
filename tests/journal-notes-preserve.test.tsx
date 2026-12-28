import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JournalPage } from "@/components/journal-page";
import { LocaleProvider } from "@/components/locale-provider";
import { createSupabaseStore } from "@/lib/journal/supabase-store";
import { SESSION_COOKIE } from "@/lib/journal/session";

const store = createSupabaseStore({ url: "https://example.supabase.test", anonKey: "anon-test", serviceKey: "service-test" });
vi.mock("@/lib/journal/session", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/journal/session")>()),
  requireStore: () => store
}));

import { PUT } from "@/app/api/journal/notes/route";

const OLD = { review: "old review", good: "old good", bad: "old bad", plan: "old plan", principles: "old rule" };

/** A fake journal_notes row behaving like PostgREST merge-duplicates: only the sent columns are written. */
function fakeDatabase() {
  const row: Record<string, unknown> = { user_id: "u1", gw: 3, ...OLD };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/auth/v1/user")) return new Response(JSON.stringify({ id: "u1", email: "a@b.co" }));
      expect(new Headers(init?.headers).get("prefer")).toBe("resolution=merge-duplicates");
      Object.assign(row, JSON.parse(String(init?.body)));
      return new Response("", { status: 201 });
    })
  );
  return row;
}

const put = (body: unknown) =>
  PUT(
    new NextRequest("http://localhost/api/journal/notes", {
      method: "PUT",
      headers: { cookie: `${SESSION_COOKIE}=good`, "sec-fetch-site": "same-origin" },
      body: JSON.stringify(body)
    })
  );

afterEach(() => vi.unstubAllGlobals());

describe("saving the opinion keeps the earlier journal (issue #109)", () => {
  it("writes only review when only review is sent", async () => {
    const row = fakeDatabase();
    expect((await put({ gw: 3, review: "new note" })).status).toBe(200);
    expect(row).toMatchObject({ ...OLD, review: "new note" });
  });

  it("does not blank anything when nothing but the gameweek is sent", async () => {
    const row = fakeDatabase();
    expect((await put({ gw: 3 })).status).toBe(200);
    expect(row).toMatchObject(OLD);
  });

  it("accepts the old five-field form without letting blanks erase saved text", async () => {
    const row = fakeDatabase();
    expect((await put({ gw: 3, review: "r2", good: "", bad: "  ", plan: "new plan", principles: "" })).status).toBe(200);
    expect(row).toMatchObject({ review: "r2", good: "old good", bad: "old bad", plan: "new plan", principles: "old rule" });
  });

  it("shows the earlier entry read-only and sends only review from the screen", async () => {
    const snapshot = { gw: 3, points: 50, totalPoints: 150, overallRank: 10, transfers: 0, transferCost: 0, benchPoints: 3, chip: null, captain: 1, starters: [], bench: [], fixtures: [] };
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "/api/journal/entries"
        ? new Response(JSON.stringify({ email: "a@b.co", teamId: 100, snapshots: [{ gw: 3, snapshot }], notes: [{ gw: 3, ...OLD }] }))
        : new Response(JSON.stringify({ ok: true }))
    );
    vi.stubGlobal("fetch", fetchMock);
    render(
      <LocaleProvider>
        <JournalPage />
      </LocaleProvider>
    );
    const box = await screen.findByLabelText("내 의견 (선택)");
    expect((box as HTMLTextAreaElement).value).toBe("old review");
    expect(document.querySelectorAll("#gw-3 textarea")).toHaveLength(1);
    expect(screen.getByText("예전에 적은 일지")).toBeTruthy();
    for (const text of ["old good", "old bad", "old plan", "old rule"]) expect(screen.getByText(text)).toBeTruthy();
    // Small text links keep their look but have a 44px press area.
    for (const name of ["로그아웃", "내 팀 보기 (스쿼드·추천)", "팀 바꾸기"]) {
      const element = screen.getByText(name).closest("a,button")!;
      expect(element.className).toContain("min-h-11");
    }
    // Old snapshot without player detail: says so instead of guessing.
    expect(screen.getAllByText(/기록에 없음/).length).toBeGreaterThan(0);
    expect(screen.getByText("아직 자료가 적음")).toBeTruthy();

    // Untouched box: nothing to save.
    expect((screen.getByRole("button", { name: "저장" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: "new note" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(screen.getByText("✓ 저장했습니다")).toBeTruthy());
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/journal/notes")!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ gw: 3, review: "new note" });
  });
});
