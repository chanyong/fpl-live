import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SquadCompareDialog } from "@/components/squad-compare-dialog";
import { LocaleProvider } from "@/components/locale-provider";
import type { FplPosition, LeagueRow, PlayerLiveCard } from "@/lib/types";

function card(elementId: number, position: FplPosition, extra: Partial<PlayerLiveCard> = {}): PlayerLiveCard {
  return {
    elementId, webName: `P${elementId}`, teamShortName: "TST", teamCode: 1, position, livePoints: 2,
    minutes: 90, status: "played", isCaptain: false, isViceCaptain: false, multiplier: 1, photoUrl: null, ...extra
  };
}

function row(starters: PlayerLiveCard[], bench: PlayerLiveCard[], chip: string | null = null): LeagueRow {
  return { teamName: "T", gwPoints: 1, totalPoints: 1, chip, squad: { starters, bench } } as unknown as LeagueRow;
}

describe("SquadCompareDialog bench marking", () => {
  it("shows bench badges, per-side marks for shared players and captain badge", () => {
    const a = row([card(1, "MID", { isCaptain: true }), card(3, "DEF")], [card(2, "FWD")]);
    const b = row([card(2, "FWD"), card(4, "DEF")], [card(1, "MID"), card(5, "GKP")]);
    const html = renderToStaticMarkup(
      <LocaleProvider>
        <SquadCompareDialog a={a} b={b} onClose={() => {}} />
      </LocaleProvider>
    );

    expect(html).toContain('data-bench="some"'); // shared 1 and 2 differ per manager
    expect(html).toContain("우 벤치"); // player 1 benched by the right manager only
    expect(html).toContain("좌 벤치"); // player 2 benched by the left manager only
    expect(html).toContain('data-bench="all"'); // exclusive bench player 5
    expect(html).toContain("opacity-60");
    expect(html).toContain(">C<");
  });
});

describe("SquadCompareDialog shared player points", () => {
  it("shows each manager's own points for a shared captain", () => {
    const a = row([card(1, "MID", { isCaptain: true, multiplier: 2, livePoints: 12 })], []);
    const b = row([card(1, "MID", { livePoints: 6 })], []);
    const html = renderToStaticMarkup(
      <LocaleProvider>
        <SquadCompareDialog a={a} b={b} onClose={() => {}} />
      </LocaleProvider>
    );
    const shared = html.match(/data-shared-points[^>]*>(.*?)<\/span><\/span>/s)?.[1] ?? "";

    expect(shared).toContain(">12<");
    expect(shared).toContain(">6<");
  });
});
