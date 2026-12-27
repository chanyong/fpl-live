import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/components/locale-provider";
import { PriceChangesPage } from "@/components/price-changes-page";
import { SquadPage } from "@/components/squad-page";
import { buildEntrySquad } from "@/lib/entry-squad";
import { MY_TEAM_KEY } from "@/lib/my-team";
import { buildSquadPriceRows, priceTiming, sortSquadPriceRows } from "@/lib/squad-price";
import type { SquadPrice } from "@/lib/squad-types";
import { nav } from "./helpers/mock-navigation";
import { squadBootstrap, squadEntry, squadFixtures, squadHistory, squadPicks, squadTransfers } from "./helpers/entry-fpl";

vi.mock("next/navigation", () => import("./helpers/mock-navigation"));

// Issue #105: price progress and expected timing for the players of one squad.
function price(extra: Partial<SquadPrice> = {}): SquadPrice {
  return {
    priceChangePercent: 0,
    projectedPercent: 0,
    afterProjectedPercent: 0,
    afterLikelihood: 0,
    priceLikelihood: 0,
    priceLockedUntil: null,
    priceCalibrating: false,
    ...extra
  };
}

const inputs = {
  entryId: 777,
  bootstrap: squadBootstrap(),
  fixtures: squadFixtures(),
  entry: squadEntry(),
  history: squadHistory(Array.from({ length: 11 }, (_, index) => ({ event: index + 1 }))),
  transfers: squadTransfers(),
  picks: squadPicks(11),
  squadGw: 11,
  eventPointsOverride: null,
  startPrices: new Map<number, number>(),
  now: Date.parse("2026-12-27T00:20:00Z")
};
const PAYLOAD = buildEntrySquad(inputs);

/** The squad with chosen price figures; `null` stands for a player FPL no longer lists. */
function withPrices(prices: Record<number, { price: SquadPrice | null; nowCost?: number }>) {
  return PAYLOAD.squad.map((player) => ({ ...player, ...(prices[player.elementId] ?? { price: null }) }));
}

describe("price timing", () => {
  it("puts a player in the coming update, the one after, or later", () => {
    expect(priceTiming(price({ projectedPercent: 100 }))).toMatchObject({ window: "next", direction: "rise" });
    expect(priceTiming(price({ projectedPercent: -122.7 }))).toMatchObject({ window: "next", direction: "drop" });
    expect(priceTiming(price({ projectedPercent: -98, priceLikelihood: -4 }))).toMatchObject({
      window: "next",
      direction: "drop",
      status: "likely-drop"
    });
    expect(priceTiming(price({ projectedPercent: 99.9, afterProjectedPercent: 108 }))).toMatchObject({ window: "after", direction: "rise" });
    expect(priceTiming(price({ projectedPercent: -98.9, afterProjectedPercent: -101, afterLikelihood: -5 }))).toMatchObject({ window: "after", direction: "drop" });
    expect(priceTiming(price({ projectedPercent: 40, afterProjectedPercent: 45 })).window).toBe("later");
    expect(priceTiming(price({ afterProjectedPercent: null })).window).toBe("unknown");
  });

  it("does not predict for a locked or calibrating player", () => {
    const now = Date.parse("2026-12-27T00:00:00Z");
    expect(priceTiming(price({ priceLockedUntil: "2026-12-29T00:00:00Z", projectedPercent: 130 }), now).window).toBe("locked");
    expect(priceTiming(price({ priceLockedUntil: "2026-12-20T00:00:00Z", projectedPercent: 130 }), now).window).toBe("next");
    expect(priceTiming(price({ priceCalibrating: true, projectedPercent: 130 })).window).toBe("calibrating");
  });
});

describe("squad price rows", () => {
  const rows = buildSquadPriceRows(
    withPrices({
      10: { nowCost: 101, price: price({ priceChangePercent: 112.3, projectedPercent: 120 }) },
      11: { price: price({ priceChangePercent: -40 }) },
      13: { price: price({ priceChangePercent: 2 }) }
    })
  );
  const order = (list: typeof rows) => list.map((row) => row.webName);

  it("keeps every squad player, with the estimated price paid and blanks for one FPL no longer lists", () => {
    const byName = new Map(rows.map((row) => [row.webName, row]));
    expect(rows).toHaveLength(PAYLOAD.squad.length);
    expect(byName.get("Saka")).toMatchObject({ cost: 101, purchaseCost: 95, progress: 112.3 });
    expect(byName.get("Palmer")!.purchaseCost).toBe(100);
    expect(byName.get("Bench Guy")).toMatchObject({ cost: 40, purchaseCost: 50, progress: null });
    expect(byName.get("Bench Guy")!.timing.window).toBe("unknown");
  });

  it("sorts by size of progress by default and always puts blanks last", () => {
    expect(order(sortSquadPriceRows(rows, null))).toEqual(["Saka", "Palmer", "Keeper", "Bench Guy"]);
    expect(order(sortSquadPriceRows(rows, { key: "progress", dir: "asc" }))).toEqual(["Palmer", "Keeper", "Saka", "Bench Guy"]);
    expect(order(sortSquadPriceRows(rows, { key: "cost", dir: "desc" }))[0]).toBe("Palmer");
  });

  it("is empty for an empty squad", () => {
    expect(buildSquadPriceRows([])).toEqual([]);
  });
});

describe("price figures in the squad payload", () => {
  it("come from the same bootstrap: two projections, the next two updates and when it was read", () => {
    const bootstrap = squadBootstrap();
    bootstrap.game_config = { settings: { price_change_deadlines: ["2026-12-27T00:00:00Z", "2026-12-28T00:00:00Z", "2026-12-29T00:00:00Z", "2026-12-30T00:00:00Z"] } };
    const saka = bootstrap.elements.find((element) => element.id === 10)!;
    saka.price_change_percent = 98.8;
    saka.price_change_projections = [
      { offset: 0, projected_percent: 106.9, likelihood: 5 },
      { offset: 1, projected_percent: 115.1, likelihood: 5 }
    ];
    bootstrap.elements.find((element) => element.id === 11)!.status = "u";

    const payload = buildEntrySquad({ ...inputs, bootstrap, bootstrapAt: Date.parse("2026-12-27T00:19:00Z") });
    const byName = new Map(payload.squad.map((player) => [player.webName, player]));
    expect(byName.get("Saka")!.price).toMatchObject({ priceChangePercent: 98.8, projectedPercent: 106.9, afterProjectedPercent: 115.1, priceLikelihood: 5 });
    expect(byName.get("Palmer")!.price).toBeNull();
    expect(payload.priceUpdates).toEqual(["2026-12-28T00:00:00Z", "2026-12-29T00:00:00Z"]);
    expect(payload.priceAsOf).toBe(Date.parse("2026-12-27T00:19:00Z"));
  });
});

describe("price updates around the change time", () => {
  const deadlines = ["2026-12-28T00:00:00Z", "2026-12-29T00:00:00Z", "2026-12-30T00:00:00Z"];
  function updatesFor(now: string, bootstrapAt?: string) {
    const bootstrap = squadBootstrap();
    bootstrap.game_config = { settings: { price_change_deadlines: deadlines } };
    return buildEntrySquad({
      ...inputs,
      bootstrap,
      now: Date.parse(now),
      bootstrapAt: bootstrapAt === undefined ? undefined : Date.parse(bootstrapAt)
    }).priceUpdates;
  }

  it("counts the updates from when the figures were read, not from now", () => {
    expect(updatesFor("2026-12-28T00:00:20Z", "2026-12-27T23:59:30Z")).toEqual(deadlines.slice(0, 2));
    expect(updatesFor("2026-12-28T00:00:20Z", "2026-12-28T00:00:10Z")).toEqual(deadlines.slice(1, 3));
  });

  it("falls back to now when the read time is unknown, just before and just after the change", () => {
    expect(updatesFor("2026-12-27T23:59:59Z")).toEqual(deadlines.slice(0, 2));
    expect(updatesFor("2026-12-28T00:00:00Z")).toEqual(deadlines.slice(1, 3));
  });

  it("shows no expected time once the figures are older than their update", () => {
    const squad = withPrices({ 10: { price: price({ projectedPercent: 120 }) } });
    const saka = (now: string) =>
      buildSquadPriceRows(squad, Date.parse(now), deadlines[0]).find((row) => row.webName === "Saka")!.timing.window;
    expect(saka("2026-12-27T23:59:59Z")).toBe("next");
    expect(saka("2026-12-28T00:00:00Z")).toBe("unknown");
  });
});

describe("blank progress in the default order", () => {
  it("goes last, behind a player at 0%, in every order", () => {
    const rows = buildSquadPriceRows(
      withPrices({ 10: { price: price({ priceChangePercent: 0 }) }, 11: { price: price({ priceChangePercent: 5 }) } })
    ).filter((row) => ["Saka", "Palmer", "Keeper"].includes(row.webName));
    const order = (sort: Parameters<typeof sortSquadPriceRows>[1]) => sortSquadPriceRows(rows, sort).map((row) => row.webName);

    expect(order(null)).toEqual(["Palmer", "Saka", "Keeper"]);
    expect(order({ key: "progress", dir: "desc" })).toEqual(["Palmer", "Saka", "Keeper"]);
    expect(order({ key: "progress", dir: "asc" })).toEqual(["Saka", "Palmer", "Keeper"]);
  });
});

describe("squad price table on /team/[entryId]", () => {
  afterEach(() => vi.unstubAllGlobals());

  const json = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  function renderWith(squad: () => Promise<Response>) {
    window.localStorage.clear();
    nav.set("/team/777");
    const fake = vi.fn((_url: string) => squad());
    vi.stubGlobal("fetch", fake);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <LocaleProvider>
          <SquadPage entryId={777} />
        </LocaleProvider>
      </QueryClientProvider>
    );
    return fake;
  }

  const WITH_PRICES = {
    ...PAYLOAD,
    squad: withPrices({
      10: { price: price({ priceChangePercent: 112.3, projectedPercent: 120, afterProjectedPercent: 132, priceLikelihood: 5 }) },
      11: { price: price({ priceChangePercent: 10 }) }
    }),
    priceUpdates: ["2099-12-28T00:00:00Z", "2099-12-29T00:00:00Z"],
    priceAsOf: Date.parse("2026-12-27T00:14:00Z")
  };

  it("shows progress over 100% with a full bar and the notes, sorts, and never asks for /api/price-changes", async () => {
    const user = userEvent.setup();
    const fake = renderWith(() => json(WITH_PRICES));
    const region = await screen.findByRole("region", { name: "내 스쿼드 가격 변동 예상" });
    const saka = within(region).getByText("Saka").closest("tr")!;
    expect(saka).toHaveTextContent("+112.3%");
    expect(saka).toHaveTextContent("구매 £9.5m");
    expect(saka).toHaveTextContent("상승 매우 유력");
    expect(saka).toHaveTextContent("다음 변동");
    expect(within(saka).getByTestId("price-bar")).toHaveStyle({ width: "100%" });
    expect(within(region).getByText("Palmer").closest("tr")).toHaveTextContent("다음 두 번 변동에서 예상 없음");
    expect(region).not.toHaveTextContent("시간당");
    expect(region).toHaveTextContent("실제와 다를 수 있습니다");
    expect(region).toHaveTextContent("현지 시간");
    expect(region).toHaveTextContent("가격 변동 화면보다 몇 분 늦을 수 있습니다");
    expect(region).toHaveTextContent("추정합니다");
    expect(within(region).getByRole("link", { name: "전체 선수 가격 변동" })).toHaveAttribute("href", "/price-changes");

    await user.click(within(region).getByRole("button", { name: /현재가/ }));
    expect(within(region).getAllByRole("rowheader")[0]).toHaveTextContent("Palmer");
    expect(fake.mock.calls.map(([url]) => url).filter((url) => url.includes("price"))).toEqual([]);
  });

  it("says so when the squad payload carries no price figures", async () => {
    renderWith(() => json({ ...PAYLOAD, squad: withPrices({}) }));
    expect(await screen.findByText("가격 예상 자료가 없습니다.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("draws no table for an unknown team or an FPL failure", async () => {
    renderWith(() => json({ error: "FPL data is unavailable" }, 502));
    expect(await screen.findByRole("alert")).toHaveTextContent("팀 정보를 불러오지 못했습니다");
    expect(screen.queryByRole("region", { name: "내 스쿼드 가격 변동 예상" })).not.toBeInTheDocument();
  });

  it("draws no price table for a team with no squad yet", async () => {
    renderWith(() => json({ ...PAYLOAD, squad: [], gw: null }));
    expect(await screen.findByText(/보여 줄 스쿼드가 없습니다/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "내 스쿼드 가격 변동 예상" })).not.toBeInTheDocument();
  });
});

describe("the link from /price-changes to my squad", () => {
  afterEach(() => vi.unstubAllGlobals());

  function renderPrices() {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LocaleProvider>
          <PriceChangesPage />
        </LocaleProvider>
      </QueryClientProvider>
    );
    return screen.getByRole("link", { name: "내 스쿼드의 가격 변동 보기" });
  }

  it("goes to the team remembered in this browser, else to the team ID form", () => {
    window.localStorage.clear();
    expect(renderPrices()).toHaveAttribute("href", "/team");
    cleanup();
    window.localStorage.setItem(MY_TEAM_KEY, JSON.stringify({ id: 4300767, name: null }));
    expect(renderPrices()).toHaveAttribute("href", "/team/4300767");
  });
});
