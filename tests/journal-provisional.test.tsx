import { render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/components/locale-provider";
import { JournalPage } from "@/components/journal-page";
import { buildProvisionalWeek, pickProvisional } from "@/lib/journal/provisional";
import type { ScoringContext } from "@/lib/scoring";

const fx = (event: number, started: boolean, finished_provisional: boolean, finished = false) => ({ event, started, finished, finished_provisional });

describe("pickProvisional", () => {
  it("is null when the current gameweek is finished (saved by the job)", () => {
    expect(pickProvisional([{ id: 13, is_current: true, finished: true }], [fx(13, true, true, true)])).toBeNull();
  });
  it("is null before any match of the current gameweek started", () => {
    expect(pickProvisional([{ id: 14, is_current: true, finished: false }], [fx(14, false, false)])).toBeNull();
  });
  it("is in_play while a match is still running", () => {
    expect(pickProvisional([{ id: 14, is_current: true, finished: false }], [fx(14, true, true), fx(14, true, false)])).toMatchObject({ gw: 14, state: "in_play", total: 2, ended: 1 });
  });
  it("is awaiting_final when every match ended but FPL has not finished the gameweek", () => {
    expect(pickProvisional([{ id: 14, is_current: true, finished: false }], [fx(14, true, true), fx(14, true, true)])).toMatchObject({ gw: 14, state: "awaiting_final", total: 2, ended: 2 });
  });
});

describe("buildProvisionalWeek", () => {
  it("scores the member's own picks from live numbers and subtracts the transfer cost", () => {
    const elementsById = new Map([[1, { id: 1, webName: "Saka", teamId: 1, elementType: 3, photo: "1.jpg" }]]);
    const context: ScoringContext = {
      elementsById,
      teamsById: new Map([[1, { id: 1, name: "Arsenal", shortName: "ARS", code: 3 }]]),
      liveByElementId: new Map([[1, { minutes: 90, totalPoints: 7 }]]),
      fixturesByTeamId: new Map([[1, [{ id: 9, event: 14, teamH: 1, teamA: 2, started: true, finished: false, finishedProvisional: true }]]])
    };
    const week = buildProvisionalWeek({
      gw: 14,
      state: "awaiting_final",
      fixturesTotal: 10,
      fixturesEnded: 10,
      context,
      picks: {
        picks: [{ element: 1, position: 1, multiplier: 2, is_captain: true, is_vice_captain: false }],
        active_chip: null,
        automatic_subs: [],
        entry_history: { event_transfers_cost: 4, total_points: 0, points: 0 }
      }
    });
    expect(week.points).toBe(14 - 4);
    expect(week.starters[0]).toMatchObject({ webName: "Saka", livePoints: 14, isCaptain: true });
  });
});

function open(provisional: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/provisional")
        ? new Response(JSON.stringify({ provisional }), { status: 200 })
        : new Response(JSON.stringify({ email: "a@b.co", teamId: 1, snapshots: [], notes: [] }), { status: 200 })
    )
  );
  return render(
    <LocaleProvider>
      <JournalPage />
    </LocaleProvider>
  );
}
const week = (state: string) => ({
  gw: 14, state, points: 55, transferCost: 0, chip: null, fixturesTotal: 10, fixturesEnded: state === "in_play" ? 4 : 10,
  starters: [{ elementId: 1, webName: "Saka", teamShortName: "ARS", livePoints: 14, isCaptain: true, isViceCaptain: false }], bench: []
});

afterEach(() => vi.unstubAllGlobals());

describe("journal provisional card", () => {
  it("shows the awaiting-confirmation text when all matches ended", async () => {
    open(week("awaiting_final"));
    await waitFor(() => expect(screen.getByText(/경기는 모두 끝났고 FPL 공식 확정을 기다리는 중/)).toBeTruthy());
    expect(screen.getByText(/잠정 집계 · FPL 공식 확정 후 일지가 저장되고/)).toBeTruthy();
    expect(document.querySelector("#gw-14 textarea")).toBeNull();
  });
  it("shows the in-play text while matches run", async () => {
    open(week("in_play"));
    await waitFor(() => expect(screen.getByText(/경기 진행 중입니다\(4\/10경기 종료\)/)).toBeTruthy());
  });
  it("shows no card when the server has no provisional week (after FPL confirmed)", async () => {
    open(null);
    await waitFor(() => expect(screen.getByText(/아직 저장된 주가 없습니다/)).toBeTruthy());
    expect(document.querySelector("[id^=provisional-gw]")).toBeNull();
  });
});

describe("GET /api/journal/provisional", () => {
  it("answers 401 without a session", async () => {
    vi.resetModules();
    vi.doMock("@/lib/journal/session", async (importActual) => ({
      ...(await importActual<typeof import("@/lib/journal/session")>()),
      requireStore: () => ({ getUser: async () => null })
    }));
    const { GET } = await import("@/app/api/journal/provisional/route");
    const response = await GET(new NextRequest("http://localhost/api/journal/provisional"));
    expect(response.status).toBe(401);
    vi.doUnmock("@/lib/journal/session");
  });
});
