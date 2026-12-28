/**
 * Rule-based analysis of saved gameweek snapshots (issue #109). Pure: no network, no DB, no AI call.
 * Anything the snapshot did not freeze stays null so the screen can say "not in the record".
 * Lessons never call a decision wrong from its result alone: one week is mostly luck.
 */
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";

export type Line = { ko: string; en: string };
type Named = { name: string; points: number | null };

/** Season lessons stay silent below these sample sizes. */
export const MIN_WEEKS = 6;
export const MIN_TRANSFERS = 6;
/** A bought or sold player is followed for this many gameweeks, the transfer week included. */
export const FOLLOW_WEEKS = 3;

export type WeekAnalysis = {
  vsAverage: number | null;
  captain: { name: string; points: number; bestName: string; bestPoints: number; gap: number; vice: boolean } | null;
  autoSubs: Array<{ in: string; inPoints: number | null; out: string }> | null;
  /** Best formation-legal XI and captain chosen knowing the results: only computable afterwards. */
  best: { points: number; diff: number; formation: string } | null;
  transfers: { ins: Named[]; outs: Named[] } | null;
  lessons: Line[];
};

type Squads = ReadonlyMap<number, WeeklySnapshot>;

const squadIds = (snapshot: WeeklySnapshot) => [...(snapshot.starters ?? []), ...(snapshot.bench ?? [])];

/** Points this snapshot recorded for a player, whether still in the squad or recently dropped from it. */
function recordedPoints(snapshot: WeeklySnapshot | undefined, id: number): number | null {
  const found = snapshot?.players?.find((player) => player.id === id) ?? snapshot?.watch?.find((player) => player.id === id);
  return found ? found.points : null;
}

function nameOf(id: number, ...snapshots: Array<WeeklySnapshot | undefined>) {
  for (const snapshot of snapshots) {
    const found = snapshot?.players?.find((player) => player.id === id) ?? snapshot?.watch?.find((player) => player.id === id);
    if (found) return found.name;
  }
  return `#${id}`;
}

/** Who came in and went out, compared with the squad before (a free hit reverts, so it is skipped over). */
function squadChange(snapshot: WeeklySnapshot, byGw: Squads) {
  let base = byGw.get(snapshot.gw - 1);
  if (base?.chip === "freehit") base = byGw.get(snapshot.gw - 2);
  if (!base) return null;
  const before = squadIds(base);
  const now = squadIds(snapshot);
  if (before.length === 0 || now.length === 0) return null;
  return { base, ins: now.filter((id) => !before.includes(id)), outs: before.filter((id) => !now.includes(id)) };
}

/** Highest score any legal XI (1 GK, 3-5 DEF, 2-5 MID, 1-3 FWD) plus captain could have made. */
export function bestLineup(players: SnapshotPlayer[], chip: string | null): { points: number; formation: string } | null {
  if (players.length < 15 || chip === "manager") return null;
  const byType = (type: number) => players.filter((player) => player.type === type).map((player) => player.points).sort((a, b) => b - a);
  const [gk, def, mid, fwd] = [byType(1), byType(2), byType(3), byType(4)];
  const sum = (values: number[], count: number) => values.slice(0, count).reduce((total, value) => total + value, 0);
  const extra = chip === "3xc" ? 2 : 1;
  let best: { points: number; formation: string } | null = null;
  for (let d = 3; d <= 5; d += 1) {
    for (let m = 2; m <= 5; m += 1) {
      const f = 10 - d - m;
      if (f < 1 || f > 3 || gk.length < 1 || def.length < d || mid.length < m || fwd.length < f) continue;
      const chosen = [gk[0], ...def.slice(0, d), ...mid.slice(0, m), ...fwd.slice(0, f)];
      const base = chip === "bboost" ? sum(players.map((player) => player.points), players.length) : sum(gk, 1) + sum(def, d) + sum(mid, m) + sum(fwd, f);
      const points = base + extra * Math.max(...chosen);
      if (!best || points > best.points) best = { points, formation: `${d}-${m}-${f}` };
    }
  }
  return best;
}

function captainOf(snapshot: WeeklySnapshot): WeekAnalysis["captain"] {
  const players = snapshot.players;
  if (!players || players.length === 0) return null;
  // The multiplier moves to the vice-captain when the captain did not play.
  const captain = players.find((player) => player.multiplier > 1) ?? players.find((player) => player.isCaptain);
  if (!captain) return null;
  const best = players.reduce((top, player) => (player.points > top.points ? player : top), captain);
  return { name: captain.name, points: captain.points, bestName: best.name, bestPoints: best.points, gap: best.points - captain.points, vice: !captain.isCaptain };
}

function weekLessons(snapshot: WeeklySnapshot, week: Omit<WeekAnalysis, "lessons">): Line[] {
  const lines: Line[] = [];
  const cost = snapshot.transferCost;
  if (cost > 0) {
    lines.push({
      ko: `감점 ${cost}점을 내고 이적했습니다. 들인 선수의 몇 주 점수까지 보고 판단하세요.`,
      en: `You paid a ${cost}-point hit. Judge it on the new players' next few weeks, not on this one.`
    });
  }
  if (snapshot.benchPoints >= 10 && snapshot.chip !== "bboost") {
    lines.push({
      ko: `후보에 ${snapshot.benchPoints}점이 남았습니다. 마감 전에 출전 가능성과 상대를 한 번 더 확인해 보세요.`,
      en: `${snapshot.benchPoints} points stayed on the bench. Check minutes and opponents once more before the deadline.`
    });
  }
  if (week.captain?.vice) {
    // The squad's top scorer is compared with the vice-captain here, so say what happened instead of "your captain".
    const [ko, en] = snapshot.chip === "3xc" ? ["세 배", "tripled"] : ["두 배", "doubled"];
    lines.push({
      ko: `주장이 출전하지 않아 부주장 점수가 ${ko}로 계산됐습니다. 마감 전에 주장의 출전 가능성을 확인해 보세요.`,
      en: `Your captain did not play, so the vice-captain's points were ${en}. Check your captain is likely to play before the deadline.`
    });
  } else if (week.captain && week.captain.gap >= 8) {
    lines.push({
      ko: `주장보다 ${week.captain.gap}점 높은 선수가 팀에 있었습니다. 한 주 결과만으로는 선택을 평가하기 어려우니 여러 주의 흐름을 보세요.`,
      en: `A squad player outscored your captain by ${week.captain.gap}. One week cannot judge the choice; watch the trend.`
    });
  } else if (week.captain && week.captain.gap === 0 && week.captain.points > 0) {
    lines.push({
      ko: "주장이 팀 안 최고 점수였습니다. 고른 기준을 적어 두면 다음에도 쓸 수 있습니다.",
      en: "Your captain was the top scorer in the squad. Note why you picked him so you can reuse it."
    });
  }
  if (lines.length === 0 && week.vsAverage !== null) {
    lines.push(
      week.vsAverage === 0
        ? { ko: "평균과 같았습니다. 급하게 바꾸기보다 흐름을 더 지켜보세요.", en: "Right on the average. No need to rush changes." }
        : week.vsAverage > 0
        ? { ko: `평균보다 ${week.vsAverage}점 높았습니다. 급하게 바꾸기보다 흐름을 더 지켜보세요.`, en: `${week.vsAverage} above average. No need to rush changes.` }
        : { ko: `평균보다 ${-week.vsAverage}점 낮았습니다. 한 주는 운의 영향이 크니 2~3주 흐름을 보고 바꾸세요.`, en: `${-week.vsAverage} below average. One week is noisy; look at 2-3 weeks before changing.` }
    );
  }
  return lines.slice(0, 2);
}

export function analyzeWeek(snapshot: WeeklySnapshot, byGw: Squads): WeekAnalysis {
  const players = snapshot.players ?? [];
  const change = squadChange(snapshot, byGw);
  const lineup = bestLineup(players, snapshot.chip);
  const week: Omit<WeekAnalysis, "lessons"> = {
    vsAverage: snapshot.average != null ? snapshot.points - snapshot.average : null,
    captain: captainOf(snapshot),
    autoSubs: snapshot.autoSubs
      ? snapshot.autoSubs.map((sub) => ({ in: nameOf(sub.in, snapshot), inPoints: recordedPoints(snapshot, sub.in), out: nameOf(sub.out, snapshot) }))
      : null,
    best: lineup ? { points: lineup.points, diff: Math.max(0, lineup.points - snapshot.points), formation: lineup.formation } : null,
    transfers: change
      ? {
          ins: change.ins.map((id) => ({ name: nameOf(id, snapshot), points: recordedPoints(snapshot, id) })),
          outs: change.outs.map((id) => ({ name: nameOf(id, snapshot, change.base), points: recordedPoints(snapshot, id) }))
        }
      : null
  };
  return { ...week, lessons: weekLessons(snapshot, week) };
}

/** `seen` lists the recorded (transfer week, followed week) pairs, to tell whether two samples cover the same period. */
type Followed = { players: number; weeks: number; points: number; seen: string[] };

/** Average points per recorded week, or null when nothing was recorded. */
const perWeek = (followed: Followed) => (followed.weeks > 0 ? Math.round((followed.points / followed.weeks) * 10) / 10 : null);

function follow(total: Followed, byGw: Squads, gw: number, id: number) {
  let weeks = 0;
  for (let next = gw; next < gw + FOLLOW_WEEKS; next += 1) {
    const points = recordedPoints(byGw.get(next), id);
    if (points === null) continue;
    weeks += 1;
    total.points += points;
    total.seen.push(`${gw}-${next}`);
  }
  total.weeks += weeks;
  if (weeks > 0) total.players += 1;
}

export type SeasonAnalysis = {
  weeks: number;
  captain: { weeks: number; averageGap: number; topWeeks: number } | null;
  bench: { weeks: number; total: number } | null;
  ins: { count: number; perWeek: number | null };
  /** `count` is the sold players with a record; `samePeriod` says whether it may be set beside `ins`. */
  outs: { count: number; perWeek: number | null; samePeriod: boolean };
  hits: { total: number; weeks: number };
  /** False while every sample is too small to draw a lesson from. */
  enough: boolean;
  lessons: Line[];
};

export function analyzeSeason(snapshots: WeeklySnapshot[]): SeasonAnalysis {
  const byGw = new Map(snapshots.map((snapshot) => [snapshot.gw, snapshot]));
  // Weeks the vice-captain stood in say nothing about how the captain was picked.
  const captains = snapshots.map(captainOf).filter((captain) => captain !== null && !captain.vice) as Array<NonNullable<WeekAnalysis["captain"]>>;
  const benchWeeks = snapshots.filter((snapshot) => snapshot.chip !== "bboost");
  const ins: Followed = { players: 0, weeks: 0, points: 0, seen: [] };
  const outs: Followed = { players: 0, weeks: 0, points: 0, seen: [] };
  let insCount = 0;
  for (const snapshot of snapshots) {
    // Wildcard and free hit squads are rebuilt, not weekly transfer calls.
    if (snapshot.chip === "wildcard" || snapshot.chip === "freehit") continue;
    const change = squadChange(snapshot, byGw);
    if (!change) continue;
    insCount += change.ins.length;
    for (const id of change.ins) follow(ins, byGw, snapshot.gw, id);
    for (const id of change.outs) follow(outs, byGw, snapshot.gw, id);
  }
  const hitWeeks = snapshots.filter((snapshot) => snapshot.transferCost > 0);
  const hits = { total: hitWeeks.reduce((sum, snapshot) => sum + snapshot.transferCost, 0), weeks: hitWeeks.length };
  const captain = captains.length
    ? {
        weeks: captains.length,
        averageGap: Math.round((captains.reduce((sum, item) => sum + item.gap, 0) / captains.length) * 10) / 10,
        topWeeks: captains.filter((item) => item.gap === 0).length
      }
    : null;
  const bench = benchWeeks.length ? { weeks: benchWeeks.length, total: benchWeeks.reduce((sum, snapshot) => sum + snapshot.benchPoints, 0) } : null;

  const lessons: Line[] = [];
  const inAverage = perWeek(ins);
  const outAverage = perWeek(outs);
  const transfersReady = ins.players >= MIN_TRANSFERS && inAverage !== null;
  const samePeriod = ins.seen.sort().join() === outs.seen.sort().join();
  if (transfersReady) {
    const compare = samePeriod && outs.players >= MIN_TRANSFERS && outAverage !== null;
    lessons.push({
      ko: `들인 선수는 주당 평균 ${inAverage}점${compare ? `, 내보낸 선수는 ${outAverage}점` : ""}이었습니다.${hits.total > 0 ? ` 감점 이적(합계 ${hits.total}점)은 몇 주 안에 되찾을 수 있는지 먼저 따져 보세요.` : " 한두 주 결과에는 운이 섞이니 흐름으로 보세요."}`,
      en: `Players you bought averaged ${inAverage} a week${compare ? `, players you sold ${outAverage}` : ""}.${hits.total > 0 ? ` Before another hit (${hits.total} points so far), ask whether it can be won back within weeks.` : " A week or two is partly luck; read the trend."}`
    });
  }
  const captainReady = captain !== null && captain.weeks >= MIN_WEEKS;
  if (captainReady) {
    lessons.push(
      captain.averageGap >= 5
        ? {
            ko: `주장과 팀 안 최고 선수의 차이가 주당 평균 ${captain.averageGap}점입니다. 결과를 보고서야 알 수 있는 값이지만, 주장을 고르는 기준(상대, 출전 가능성)을 하나 정해 두세요.`,
            en: `Your captain trailed the squad's top scorer by ${captain.averageGap} a week. That is hindsight, but settle on one rule for picking (opponent, minutes).`
          }
        : {
            ko: `주장 점수가 팀 안 최고와 크게 벌어지지 않았습니다(평균 ${captain.averageGap}점). 지금 기준을 유지해 보세요.`,
            en: `Your captain stayed close to the squad's top scorer (${captain.averageGap} on average). Keep your current rule.`
          }
    );
  }
  const benchReady = bench !== null && bench.weeks >= MIN_WEEKS;
  if (benchReady && bench.total / bench.weeks >= 8) {
    const average = Math.round((bench.total / bench.weeks) * 10) / 10;
    lessons.push({
      ko: `후보에 주당 평균 ${average}점이 남았습니다. 후보 순서와 선발을 마감 전에 한 번 더 확인해 보세요.`,
      en: `${average} points a week stayed on your bench. Re-check the lineup and bench order before the deadline.`
    });
  }

  return {
    weeks: snapshots.length,
    captain,
    bench,
    ins: { count: insCount, perWeek: inAverage },
    outs: { count: outs.players, perWeek: outAverage, samePeriod },
    hits,
    enough: transfersReady || captainReady || benchReady,
    lessons: lessons.slice(0, 3)
  };
}
