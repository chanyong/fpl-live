import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/components/locale-provider";
import { SquadPage } from "@/components/squad-page";
import { buildEntrySquad } from "@/lib/entry-squad";
import { buildSquadPriceRows, hourlyProgress, priceTiming, sortSquadPriceRows } from "@/lib/squad-price";
import type { PricePlayer } from "@/lib/types";
import { nav } from "./helpers/mock-navigation";
import { squadBootstrap, squadEntry, squadFixtures, squadHistory, squadPicks, squadTransfers } from "./helpers/entry-fpl";

vi.mock("next/navigation", () => import("./helpers/mock-navigation"));

// Issue #105: price progress and expected timing for the players of one squad.
function price(id: number, extra: Partial<PricePlayer> = {}): PricePlayer {
  return {
    id,
    webName: `p${id}`,
    cost: 100,
    priceChangePercent: 0,
    projectedPercent: 0,
    afterProjectedPercent: 0,
    afterLikelihood: 0,
    priceLikelihood: 0,
    priceLockedUntil: null,
    priceCalibrating: false,
    ...extra
  } as PricePlayer;
}

const PAYLOAD = buildEntrySquad({
  entryId: 777,
  bootstrap: squadBootstrap(),
  fixtures: squadFixtures(),
  entry: squadEntry(),
  history: squadHistory(Array.from({ length: 11 }, (_, index) => ({ event: index + 1 }))),
  transfers: squadTransfers(),
  picks: squadPicks(11),
  squadGw: 11,
  eventPointsOverride: null,
  startPrices: new Map(),
  now: 1
});

describe("price timing", () => {
  it("puts a player in the coming update, the one after, or later", () => {
    expect(priceTiming(price(1, { projectedPercent: 100 }))).toMatchObject({ window: "next", direction: "rise" });
    expect(priceTiming(price(1, { projectedPercent: -122.7 }))).toMatchObject({ window: "next", direction: "drop" });
    expect(priceTiming(price(1, { projectedPercent: -98, priceLikelihood: -4 }))).toMatchObject({
      window: "next",
      direction: "drop",
      status: "likely-drop"
    });
    expect(priceTiming(price(1, { projectedPercent: 99.9, afterProjectedPercent: 108 }))).toMatchObject({ window: "after", direction: "rise" });
    expect(priceTiming(price(1, { projectedPercent: -98.9, afterProjectedPercent: -101, afterLikelihood: -5 }))).toMatchObject({ window: "after", direction: "drop" });
    expect(priceTiming(price(1, { projectedPercent: 40, afterProjectedPercent: 45 })).window).toBe("later");
    expect(priceTiming(price(1, { afterProjectedPercent: null })).window).toBe("unknown");
  });

  it("does not predict for a locked or calibrating player", () => {
    const now = Date.parse("2026-12-27T00:00:00Z");
    expect(priceTiming(price(1, { priceLockedUntil: "2026-12-29T00:00:00Z", projectedPercent: 130 }), now).window).toBe("locked");
    expect(priceTiming(price(1, { priceLockedUntil: "2026-12-20T00:00:00Z", projectedPercent: 130 }), now).window).toBe("next");
    expect(priceTiming(price(1, { priceCalibrating: true, projectedPercent: 130 })).window).toBe("calibrating");
  });

  it("works out the approximate hourly step from the two projections, keeping the sign", () => {
    expect(hourlyProgress(price(1, { projectedPercent: -122.7, afterProjectedPercent: -147.7 }))).toBe(-1.04);
    expect(hourlyProgress(price(1, { projectedPercent: 106.9, afterProjectedPercent: 115.1 }))).toBe(0.34);
    expect(hourlyProgress(price(1, { afterProjectedPercent: null }))).toBeNull();
  });
});

describe("squad price rows", () => {
  const rows = buildSquadPriceRows(PAYLOAD.squad, [
    price(10, { cost: 101, priceChangePercent: 112.3, projectedPercent: 120 }),
    price(11, { cost: 110, priceChangePercent: -40 }),
    price(13, { cost: 45, priceChangePercent: 2 })
  ]);
  const order = (list: typeof rows) => list.map((row) => row.webName);

  it("keeps every squad player, with the estimated price paid and blanks for one FPL no longer lists", () => {
    const byName = new Map(rows.map((row) => [row.webName, row]));
    expect(rows).toHaveLength(PAYLOAD.squad.length);
    expect(byName.get("Saka")).toMatchObject({ cost: 101, purchaseCost: 95, progress: 112.3 });
    expect(byName.get("Palmer")!.purchaseCost).toBe(100);
    expect(byName.get("Bench Guy")).toMatchObject({ cost: 40, purchaseCost: 50, progress: null, hourly: null });
    expect(byName.get("Bench Guy")!.timing.window).toBe("unknown");
  });

  it("sorts by size of progress by default and always puts blanks last", () => {
    expect(order(sortSquadPriceRows(rows, null))).toEqual(["Saka", "Palmer", "Keeper", "Bench Guy"]);
    expect(order(sortSquadPriceRows(rows, { key: "progress", dir: "asc" }))).toEqual(["Palmer", "Keeper", "Saka", "Bench Guy"]);
    expect(order(sortSquadPriceRows(rows, { key: "cost", dir: "desc" }))[0]).toBe("Palmer");
  });

  it("is empty for an empty squad", () => {
    expect(buildSquadPriceRows([], [price(1)])).toEqual([]);
  });
});

describe("squad price table on /team/[entryId]", () => {
  afterEach(() => vi.unstubAllGlobals());

  const json = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  function renderWith(prices: () => Promise<Response>, squad: () => Promise<Response> = () => json(PAYLOAD)) {
    window.localStorage.clear();
    nav.set("/team/777");
    vi.stubGlobal("fetch", vi.fn((url: string) => (url.startsWith("/api/price-changes") ? prices() : squad())));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <LocaleProvider>
          <SquadPage entryId={777} />
        </LocaleProvider>
      </QueryClientProvider>
    );
  }

  const PRICES = {
    players: [price(10, { priceChangePercent: 112.3, projectedPercent: 120, afterProjectedPercent: 132, priceLikelihood: 5 })],
    history: [],
    nextUpdate: "2026-12-28T00:00:00Z",
    upcomingUpdates: ["2026-12-28T00:00:00Z", "2026-12-29T00:00:00Z"],
    fetchedAt: Date.parse("2026-12-27T00:14:00Z")
  };

  it("shows progress over 100% with a full bar, the estimate and projection notes, and sorts", async () => {
    const user = userEvent.setup();
    renderWith(() => json(PRICES));
    const region = await screen.findByRole("region", { name: "내 스쿼드 가격 변동 예상" });
    const saka = (await within(region).findByText("Saka")).closest("tr")!;
    expect(saka).toHaveTextContent("+112.3%");
    expect(saka).toHaveTextContent("구매 £9.5m");
    expect(saka).toHaveTextContent("약 +0.50%p/시");
    expect(saka).toHaveTextContent("상승 매우 유력");
    expect(saka).toHaveTextContent("다음 변동");
    expect(within(saka).getByTestId("price-bar")).toHaveStyle({ width: "100%" });
    expect(region).toHaveTextContent("실제와 다를 수 있습니다");
    expect(region).toHaveTextContent("자료 기준");
    expect(region).toHaveTextContent("추정합니다");
    expect(within(region).getByRole("link", { name: "전체 선수 가격 변동" })).toHaveAttribute("href", "/price-changes");

    await user.click(within(region).getByRole("button", { name: /현재가/ }));
    expect(within(region).getAllByRole("rowheader")[0]).toHaveTextContent("Palmer");
  });

  it("says so when the price data cannot be loaded, and keeps the squad", async () => {
    renderWith(() => json({ error: "FPL request failed" }, 502));
    expect(await screen.findByText(/가격 예상 자료를 불러오지 못했습니다/)).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "스쿼드" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("draws no table for an unknown team", async () => {
    renderWith(() => json(PRICES), () => json({ error: "Team not found" }, 404));
    expect(await screen.findByRole("alert")).toHaveTextContent("이 팀 ID를 FPL에서 찾을 수 없습니다");
    expect(screen.queryByRole("region", { name: "내 스쿼드 가격 변동 예상" })).not.toBeInTheDocument();
  });

  it("draws no price table for a team with no squad yet", async () => {
    renderWith(() => json(PRICES), () => json({ ...PAYLOAD, squad: [], gw: null }));
    expect(await screen.findByText(/보여 줄 스쿼드가 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "내 스쿼드 가격 변동 예상" })).not.toBeInTheDocument();
  });
});
