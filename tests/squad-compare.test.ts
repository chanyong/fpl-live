import { describe, expect, it } from "vitest";
import { compareSquads, pointsByPosition } from "@/lib/squad-compare";
import type { FplPosition, LeagueRow, PlayerLiveCard } from "@/lib/types";

function card(elementId: number, position: FplPosition, livePoints = 2): PlayerLiveCard {
  return {
    elementId,
    webName: `P${elementId}`,
    teamShortName: "TST",
    teamCode: 1,
    position,
    livePoints,
    minutes: 90,
    status: "played",
    isCaptain: false,
    isViceCaptain: false,
    multiplier: 1,
    photoUrl: null
  };
}

function row(starters: PlayerLiveCard[], bench: PlayerLiveCard[], chip: string | null = null): LeagueRow {
  return { chip, squad: { starters, bench } } as unknown as LeagueRow;
}

describe("compareSquads", () => {
  it("splits shared and exclusive players per position, bench included", () => {
    const a = row([card(1, "GKP"), card(2, "DEF"), card(3, "MID")], [card(4, "FWD")]);
    const b = row([card(1, "GKP"), card(5, "DEF"), card(3, "MID")], [card(6, "FWD")]);

    const result = compareSquads(a, b);
    const by = (position: FplPosition) => result.positions.find((group) => group.position === position)!;

    expect(by("GKP").shared.map((p) => p.elementId)).toEqual([1]);
    expect(by("DEF").onlyA.map((p) => p.elementId)).toEqual([2]);
    expect(by("DEF").onlyB.map((p) => p.elementId)).toEqual([5]);
    expect(by("MID").shared.map((p) => p.elementId)).toEqual([3]);
    expect(by("FWD").onlyA.map((p) => p.elementId)).toEqual([4]);
    expect(by("FWD").onlyB.map((p) => p.elementId)).toEqual([6]);
    expect(result.sharedCount).toBe(2);
    expect(result.onlyACount).toBe(2);
    expect(result.onlyBCount).toBe(2);
  });
});

describe("pointsByPosition", () => {
  it("sums starters' displayed points once and ignores the bench", () => {
    // livePoints already includes the captain multiplier (6 base x 2 shown as 12).
    const captain = { ...card(2, "MID", 12), multiplier: 2 };
    const result = pointsByPosition(row([card(1, "GKP", 3), captain], [card(9, "FWD", 8)]));

    expect(result).toEqual({ GKP: 3, DEF: 0, MID: 12, FWD: 0 });
  });
});

describe("squad slots", () => {
  it("marks a shared player as starter for one manager and bench for the other", () => {
    const a = row([card(1, "MID")], [card(2, "DEF")]);
    const b = row([card(2, "DEF")], [card(1, "MID")]);
    const result = compareSquads(a, b);

    expect(result.slotsA.get(1)?.bench).toBe(false);
    expect(result.slotsB.get(1)?.bench).toBe(true);
    expect(result.slotsA.get(2)?.bench).toBe(true);
    expect(result.slotsB.get(2)?.bench).toBe(false);
  });

  it("flags bench players as boosted only under Bench Boost, and carries captaincy", () => {
    const captain = { ...card(1, "MID"), isCaptain: true };
    const a = row([captain], [card(2, "DEF")], "bboost");
    const b = row([card(1, "MID")], [card(2, "DEF")]);
    const result = compareSquads(a, b);

    expect(result.slotsA.get(2)).toMatchObject({ bench: true, boosted: true });
    expect(result.slotsB.get(2)).toMatchObject({ bench: true, boosted: false });
    expect(result.slotsA.get(1)?.isCaptain).toBe(true);
    expect(result.slotsB.get(1)?.isCaptain).toBe(false);
  });
});
