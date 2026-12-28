import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SeasonLessons, WeekLessons } from "@/components/journal-lessons";
import { analyzeSeason, analyzeWeek, lessonCandidates, type Lesson } from "@/lib/journal/lessons";
import { buildMarket } from "@/lib/journal/market";
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";
import { flat, said } from "./helpers/lesson-text";

// Issue #113: every lesson is a short conclusion, a number and at most one action. All names and numbers are made up.
const TYPES = [1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 1, 2, 3, 4];
const CATALOG = Array.from({ length: 40 }, (_, index) => ({ id: index + 1, name: `Fake${index + 1}`, team: (index % 6) + 1, type: index < 15 ? TYPES[index] : (index % 4) + 1, price: 50 + (index % 5), costChangeEvent: 0 }));
const TEAMS = [1, 2, 3, 4, 5, 6].map((id) => ({ id, short: `C${id}` }));

/** Fourteen repeatable made-up weeks with transfers, chips, absences and vice-captain stand-ins. */
function season(start: number): WeeklySnapshot[] {
  let seed = start * 7919 + 13;
  const rnd = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;
  let ids = Array.from({ length: 15 }, (_, index) => index + 1);
  const prior: Array<Record<string, number>> = [];
  return Array.from({ length: 14 }, (_, index) => {
    const gw = index + 1;
    ids = [...ids];
    if (rnd(2))
      for (let turn = 0, turns = rnd(2); turn <= turns; turn += 1) {
        const slot = rnd(15);
        const free = CATALOG.filter((player) => player.type === TYPES[slot] && !ids.includes(player.id));
        ids[slot] = free[rnd(free.length)].id;
      }
    const quiet = rnd(4) === 0;
    const scores = CATALOG.map((player) => ({ id: player.id, points: rnd(quiet ? 4 : 16), minutes: rnd(8) ? 90 : 0, explain: [] }));
    const chip = rnd(5) ? null : ["wildcard", "freehit", "3xc", "bboost"][rnd(4)];
    const players: SnapshotPlayer[] = ids.map((id, slot) => ({
      id, name: `Fake${id}`, team: `C${CATALOG[id - 1].team}`, type: TYPES[slot], slot: slot + 1,
      multiplier: slot === 5 ? (chip === "3xc" ? 3 : 2) : slot < 11 || chip === "bboost" ? 1 : 0,
      isCaptain: slot === 5, isVice: slot === 6, points: scores[id - 1].points, minutes: scores[id - 1].minutes, fixtures: []
    }));
    if (!rnd(6)) {
      players[5].multiplier = 0;
      players[6].multiplier = 2;
    }
    const market = buildMarket({ squadIds: ids, players: CATALOG, teams: TEAMS, live: scores, prior: prior.slice(-4), current: true, bank: 5 });
    prior.push(Object.fromEntries(scores.map((score) => [String(score.id), score.points])));
    const points = players.slice(0, 11).reduce((sum, player) => sum + player.points * player.multiplier, 0);
    return {
      gw, points, totalPoints: points * gw, overallRank: 1, transfers: 0, transferCost: rnd(4) ? 0 : 4,
      benchPoints: players.slice(11).reduce((sum, player) => sum + player.points, 0), chip, captain: ids[5],
      starters: ids.slice(0, 11), bench: ids.slice(11), fixtures: [], average: points + rnd(25) - 12,
      autoSubs: rnd(2) ? [{ in: ids[12], out: ids[rnd(11)] }] : [], players, market
    };
  });
}
const SEASONS = Array.from({ length: 300 }, (_, index) => season(index));
const byGwOf = (weeks: WeeklySnapshot[]) => new Map(weeks.map((week) => [week.gw, week]));

const WEEK_KINDS = [
  "average-down", "average-even", "average-up", "bench", "captain-gap", "captain-top", "captain-vice", "chip-3xc", "chip-bboost",
  "chip-freehit", "chip-wildcard", "club-good", "club-low", "followup-down", "followup-even", "followup-up", "good", "missed",
  "noshow-none", "noshow-sub", "plain", "run-down", "run-up", "surprise", "transfer-down", "transfer-even", "transfer-hit",
  "transfer-up", "trend"
];
const SEASON_KINDS = ["s-bench", "s-captain-close", "s-captain-gap", "s-missed", "s-none", "s-short", "s-transfer-down", "s-transfer-even", "s-transfer-noNet", "s-transfer-up"];

/** Six made-up bought players with records but no week before them to net against. */
const quietSeason = (weeks: number) => season(1).slice(0, weeks).map((week) => ({ ...week, players: undefined, market: undefined, benchPoints: 0 }));

describe("lesson wording (issue #113)", () => {
  const found = new Map<string, Array<Lesson & { actions?: Array<{ ko: string; en: string }> }>>();
  const keep = (lesson: Lesson) => found.set(lesson.kind, [...(found.get(lesson.kind) ?? []), lesson]);
  for (const weeks of SEASONS) {
    const byGw = byGwOf(weeks);
    for (const week of weeks) lessonCandidates(week, byGw).forEach(keep);
    analyzeSeason(weeks).lessons.forEach(keep);
  }
  analyzeSeason(quietSeason(8)).lessons.forEach(keep);
  analyzeSeason(quietSeason(1)).lessons.forEach(keep);

  it("reaches every week kind and every season kind the data can make", () => {
    // s-transfer-noNet needs bought players with records and no netted week; a saved record cannot produce it.
    expect([...found.keys()].sort()).toEqual([...WEEK_KINDS, ...SEASON_KINDS.filter((kind) => kind !== "s-transfer-noNet")].sort());
  });

  it("keeps conclusions short and free of player names, with no lecturing endings", () => {
    for (const lesson of [...found.values()].flat()) {
      expect(lesson.title.ko.length, lesson.title.ko).toBeLessThanOrEqual(16);
      expect(lesson.title.en.length, lesson.title.en).toBeLessThanOrEqual(32);
      expect(`${lesson.title.ko} ${lesson.title.en}`).not.toMatch(/Fake/);
      const all = [said(lesson), ...(lesson.actions ?? []).map((action) => action.ko)].join(" ");
      expect(all).not.toMatch(/해 보세요|보세요|이었습니다|습니다|undefined|null|NaN|\{/);
    }
  });

  it("spells out the unit on both transfer balances and keeps the name out of the fallback action", () => {
    for (const lesson of [...found.get("s-transfer-up")!, ...found.get("s-transfer-down")!]) {
      expect(flat(lesson.detail!.ko)).toContain("(1명 1주 평균)");
      expect(flat(lesson.detail!.en)).toContain("(per player per week)");
    }
    for (const lesson of found.get("missed")!) expect(lesson.actions![1]).toEqual({ ko: "그 선수 다음 출전 확인하기", en: "Check that player's minutes" });
  });

  it("shows at most two names and counts the rest", () => {
    const absent = [...found.get("noshow-sub")!, ...found.get("noshow-none")!];
    for (const lesson of absent) expect(lesson.detail!.ko.filter((piece) => typeof piece !== "string").length).toBeLessThanOrEqual(2);
    expect(absent.some((lesson) => /외 \d+명/.test(flat(lesson.detail!.ko)) && /\+\d+ more/.test(flat(lesson.detail!.en)))).toBe(true);
  });

  it("never sets the plain average beside the big-week line", () => {
    for (const weeks of SEASONS) {
      const byGw = byGwOf(weeks);
      for (const week of weeks) {
        const kinds = analyzeWeek(week, byGw).lessons.map((lesson) => lesson.kind);
        if (kinds.includes("good")) expect(kinds.filter((kind) => kind.startsWith("average"))).toEqual([]);
      }
    }
  });

  // Recorded from the selection rules before #113 (checked against that code over 21,000 made-up weeks).
  it("still picks the same lessons in the same order", () => {
    const weeks = SEASONS[0];
    const byGw = byGwOf(weeks);
    expect(weeks.map((week) => analyzeWeek(week, byGw).lessons.map((lesson) => lesson.kind).join(","))).toMatchSnapshot();
  });
});

const lessonText = (element: HTMLElement) => element.textContent ?? "";

describe("lesson layout (issue #113)", () => {
  const weeks = SEASONS[0];
  const byGw = byGwOf(weeks);

  it("orders the season by group, then keeps the table closed behind a summary", () => {
    const data = analyzeSeason(weeks);
    render(<SeasonLessons season={data} />);
    const groups = screen.queryAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(groups).toEqual([["good", "잘한 것"], ["fix", "살펴볼 것"]].filter(([group]) => data.lessons.some((lesson) => lesson.group === group)).map(([, title]) => title));
    // One list, good first, each item tagged; CSS shows the group titles on phones and the tags from md.
    const items = within(screen.getAllByRole("list")[0]).getAllByRole("listitem");
    expect(items).toHaveLength(data.lessons.length);
    const order = ["잘한 것", "살펴볼 것", "이번 주 기록"];
    const tags = items.map((item) => item.querySelector("p")!.textContent!);
    expect(tags).toEqual([...tags].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    expect(screen.getAllByRole("list")[0].className).toContain(`md:grid-cols-${data.lessons.length}`);
    const summary = screen.getByText("계산한 숫자 보기");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    expect(summary.tagName).toBe("SUMMARY");
    expect(lessonText(details)).toContain("주장 (주장 미출전 주 제외)");
  });

  it("tags each week lesson, puts it above the table and drops an empty action line", () => {
    const week = weeks.find((item) => {
      const lessons = analyzeWeek(item, byGw).lessons;
      return lessons.some((lesson) => lesson.action) && lessons.some((lesson) => !lesson.action);
    })!;
    const analysis = analyzeWeek(week, byGw);
    render(<WeekLessons analysis={analysis} benchPoints={week.benchPoints} transferCost={week.transferCost} chip={week.chip} />);
    const heading = screen.getByRole("heading", { name: "이번 주 교훈" });
    const details = screen.getByText("계산한 숫자 보기").closest("details")!;
    expect(details.open).toBe(false);
    expect(heading.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const items = within(heading.nextElementSibling as HTMLElement).getAllByRole("listitem");
    expect(items).toHaveLength(analysis.lessons.length);
    items.forEach((item, index) => {
      const lesson = analysis.lessons[index];
      expect(lessonText(item)).toContain(lesson.title.ko);
      expect(lessonText(item)).toMatch(/잘한 것|살펴볼 것|이번 주 기록/);
      expect(lessonText(item).includes("→")).toBe(Boolean(lesson.action));
    });
  });
});
