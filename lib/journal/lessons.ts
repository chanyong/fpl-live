/**
 * Rule-based analysis of saved gameweek snapshots (issues #109, #111). Pure: no network, no DB, no AI call.
 * Anything the snapshot did not freeze stays null so the screen can say "not in the record".
 * Lessons never call a decision wrong from its result alone, and end with one thing to do next week.
 */
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";
import type { MarketPlayer } from "@/lib/journal/market";

export type Line = { ko: string; en: string };
type Named = { name: string; points: number | null };

/** Season lessons stay silent below these sample sizes. */
export const MIN_WEEKS = 6;
export const MIN_TRANSFERS = 6;
/** A bought or sold player is followed for this many gameweeks, the transfer week included. */
export const FOLLOW_WEEKS = 3;

/** A score this high outside the squad is worth naming. */
const KNOWN_MIN = 8;
const SURPRISE_MIN = 10;
const MIN_GAIN = 4;
const MAX_MISSED = 2;

export type TransferResult = {
  chip: "wildcard" | "freehit" | null;
  inPoints: number;
  outPoints: number;
  /** inPoints - outPoints - hit. */
  net: number;
  /** Same sum over the first `weeks` gameweeks from the transfer, only when more than one is recorded. */
  later: { weeks: number; net: number } | null;
};

/** A player outside the squad who could have replaced `out`: same position, affordable, club limit kept. */
export type Missed = { name: string; team: string; type: number; points: number; prior: number | null; price: number; out: string; outPoints: number };

export type MissedWeek = {
  /** Strong in the earlier weeks, so visible before the deadline. */
  known: Missed[];
  /** Only the result showed it. */
  surprise: Missed[];
  /** Weeks of form behind the split; below 2 nothing is called "known" or "surprise" and `plain` is used. */
  hotWeeks: number;
  plain: Missed[];
  priceAt: "deadline" | "later";
  bankKnown: boolean;
};

export type WeekAnalysis = {
  vsAverage: number | null;
  captain: { name: string; points: number; bestName: string; bestPoints: number; gap: number; vice: boolean } | null;
  autoSubs: Array<{ in: string; inPoints: number | null; out: string }> | null;
  /** Best formation-legal XI and captain chosen knowing the results: only computable afterwards. */
  best: { points: number; diff: number; formation: string } | null;
  transfers: { ins: Named[]; outs: Named[] } | null;
  transferResult: TransferResult | null;
  missed: MissedWeek | null;
  lessons: Line[];
};

type Squads = ReadonlyMap<number, WeeklySnapshot>;

const squadIds = (snapshot: WeeklySnapshot) => [...(snapshot.starters ?? []), ...(snapshot.bench ?? [])];

/** Points this snapshot recorded for a player, in the squad, recently dropped, or anywhere in the week's scores. */
function recordedPoints(snapshot: WeeklySnapshot | undefined, id: number): number | null {
  const found = snapshot?.players?.find((player) => player.id === id) ?? snapshot?.watch?.find((player) => player.id === id);
  if (found) return found.points;
  return snapshot?.market ? (snapshot.market.scores[String(id)] ?? 0) : null;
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

/** Points of `ids` summed over `gws`, or null when any of them has no record. */
function sumOver(byGw: Squads, gws: number[], ids: number[]): number | null {
  let total = 0;
  for (const gw of gws) {
    for (const id of ids) {
      const points = recordedPoints(byGw.get(gw), id);
      if (points === null) return null;
      total += points;
    }
  }
  return total;
}

function transferResultOf(snapshot: WeeklySnapshot, byGw: Squads, upTo = Infinity): TransferResult | null {
  const change = squadChange(snapshot, byGw);
  if (!change || change.ins.length === 0) return null;
  const chip = snapshot.chip === "wildcard" || snapshot.chip === "freehit" ? snapshot.chip : null;
  const inPoints = sumOver(byGw, [snapshot.gw], change.ins);
  const outPoints = sumOver(byGw, [snapshot.gw], change.outs);
  if (inPoints === null || outPoints === null) return null;
  let later: TransferResult["later"] = null;
  // A free hit squad is gone the next week.
  const span = chip === "freehit" ? 1 : FOLLOW_WEEKS;
  const gws = [snapshot.gw];
  for (let next = snapshot.gw + 1; next < snapshot.gw + span && next <= upTo; next += 1) {
    gws.push(next);
    const bought = sumOver(byGw, gws, change.ins);
    const sold = sumOver(byGw, gws, change.outs);
    if (bought === null || sold === null) break;
    later = { weeks: gws.length, net: bought - sold - snapshot.transferCost };
  }
  return { chip, inPoints, outPoints, net: inPoints - outPoints - snapshot.transferCost, later };
}

function missedOf(snapshot: WeeklySnapshot, byGw: Squads): MissedWeek | null {
  const market = snapshot.market;
  const squad = snapshot.players;
  if (!market || !squad || squad.length === 0) return null;
  // Players sold this week already show on the transfer line.
  const owned = new Set([...squad.map((player) => player.id), ...(squadChange(snapshot, byGw)?.outs ?? [])]);
  const bank = market.bank ?? 0;
  const rated = market.hotWeeks >= 2;
  const form = (player: SnapshotPlayer) => market.squadPrior[String(player.id)] ?? 0;

  /** The squad player to give up for this candidate: the weakest one the money and the three-per-club rule allow. */
  const swap = (candidate: MarketPlayer, weakness: (player: SnapshotPlayer) => number) =>
    squad
      .filter((player) => {
        const price = market.squad[String(player.id)];
        if (player.type !== candidate.type || price === undefined || candidate.price > price + bank) return false;
        return squad.filter((other) => other.id !== player.id && other.team === candidate.team).length < 3;
      })
      .sort((a, b) => weakness(a) - weakness(b) || a.id - b.id)[0];

  const pick = (list: MarketPlayer[], floor: number, weakness: (player: SnapshotPlayer) => number, ahead?: (candidate: MarketPlayer, out: SnapshotPlayer) => boolean) =>
    list
      .filter((candidate) => !owned.has(candidate.id) && candidate.points >= floor)
      .sort((a, b) => b.points - a.points || (b.prior ?? 0) - (a.prior ?? 0) || a.id - b.id)
      .flatMap((candidate): Missed[] => {
        const out = swap(candidate, weakness);
        if (!out || candidate.points - out.points < MIN_GAIN || (ahead && !ahead(candidate, out))) return [];
        return [{ name: candidate.name, team: candidate.team, type: candidate.type, points: candidate.points, prior: candidate.prior ?? null, price: candidate.price, out: out.name, outPoints: out.points }];
      })
      .slice(0, MAX_MISSED);

  const hotIds = new Set(market.hot.map((player) => player.id));
  return {
    hotWeeks: market.hotWeeks,
    // "Known" compares form with form, so the player to give up is chosen on what was visible before the deadline.
    known: rated ? pick(market.hot, KNOWN_MIN, form, (candidate, out) => (candidate.prior ?? 0) > form(out)) : [],
    surprise: rated ? pick(market.top.filter((player) => !hotIds.has(player.id)), SURPRISE_MIN, (player) => player.points) : [],
    plain: rated ? [] : pick(market.top, SURPRISE_MIN, (player) => player.points),
    priceAt: market.priceAt,
    bankKnown: market.bank !== undefined
  };
}

/** One thing to do next week. `id` is shared by wordings that differ only in a name or position. */
type Advice = Line & { id: string };

/** Kind drives the no-repeat rule; weight says how big the event was that week. `advice` is in order of preference. */
type Candidate = Line & { kind: string; weight: number; advice: Advice[] };

/** A lesson as told: the fact plus, when one is left that the last weeks did not use, a piece of advice. */
type Told = Line & { kind: string; adviceId: string | null };

/** How many earlier weeks a piece of advice is not said again. */
const ADVICE_MEMORY = 6;

const advise = (pool: string, ...lines: Array<[string, string]>): Advice[] => lines.map(([ko, en], index) => ({ id: `${pool}${index}`, ko, en }));

const POSITIONS: Record<number, [string, string]> = { 1: ["골키퍼", "goalkeeper"], 2: ["수비수", "defender"], 3: ["미드필더", "midfielder"], 4: ["공격수", "forward"] };
const signed = (value: number) => `${value > 0 ? "+" : ""}${value}`;
const listed = (names: string[]) => (names.length > 2 ? { ko: `${names.slice(0, 2).join("·")} 외 ${names.length - 2}명`, en: `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` } : { ko: names.join("·"), en: names.join(", ") });
const total = (players: SnapshotPlayer[]) => players.reduce((sum, player) => sum + player.points, 0);

type Facts = Omit<WeekAnalysis, "lessons">;

function candidatesFor(snapshot: WeeklySnapshot, byGw: Squads, facts: Facts): Candidate[] {
  const out: Candidate[] = [];
  const add = (kind: string, weight: number, ko: string, en: string, advice: Advice[] = []) => out.push({ kind, weight, ko, en, advice });
  const squad = snapshot.players ?? [];
  const starters = squad.filter((player) => player.slot <= 11);
  const { captain, transfers, transferResult: result, missed, vsAverage } = facts;
  const cost = snapshot.transferCost;

  if (result && transfers && !result.chip) {
    const ins = listed(transfers.ins.map((item) => item.name));
    const outs = listed(transfers.outs.map((item) => item.name));
    const hitKo = cost > 0 ? `, 감점 ${cost}점까지 빼면 ${signed(result.net)}점` : `, 차이 ${signed(result.net)}점`;
    const hitEn = cost > 0 ? `; after the ${cost}-point hit ${signed(result.net)}` : `, a ${signed(result.net)} difference`;
    const good = result.net > 0;
    // Only this week's numbers here: the running total is on the "transfer results" line and comes back two weeks later.
    add(
      "transfer",
      cost > 0 || Math.abs(result.net) >= 8 ? 75 : 60,
      `들인 ${ins.ko} ${result.inPoints}점, 내보낸 ${outs.ko} ${result.outPoints}점${hitKo}.`,
      `Bought ${ins.en}: ${result.inPoints}. Sold ${outs.en}: ${result.outPoints}${hitEn}.`,
      good
        ? advise(
            "bought-good",
            ["무엇을 보고 골랐는지 적어 두고 다음에도 써 보세요.", "Note what you saw in them and use it again."],
            ["다음 주에도 선발로 나오는지 확인하세요.", "Check they start again next week."]
          )
        : advise(
            "bought-early",
            ["한 주로는 이르니 다음 주 누적을 확인하세요.", "One week is early; check the running total next week."],
            ["다음 경기에서 뛰는 시간을 먼저 보세요.", "Look at their minutes in the next match first."]
          )
    );
  } else if (cost > 0) {
    add("transfer", 70, `감점 ${cost}점을 내고 이적했습니다.`, `You paid a ${cost}-point hit.`, advise("hit", ["다음 2주 동안 들인 선수 점수를 확인하세요.", "Check the new players' scores over the next two weeks."]));
  }

  // The transfer made two weeks ago now has its full three-week record.
  const earlier = byGw.get(snapshot.gw - FOLLOW_WEEKS + 1);
  if (earlier && earlier.chip !== "wildcard" && earlier.chip !== "freehit") {
    const past = transferResultOf(earlier, byGw, snapshot.gw);
    const change = squadChange(earlier, byGw);
    if (change && past?.later?.weeks === FOLLOW_WEEKS) {
      const ins = listed(change.ins.map((id) => nameOf(id, earlier)));
      add(
        "followup",
        52,
        `GW${earlier.gw}에 들인 ${ins.ko}: ${FOLLOW_WEEKS}주 누적 손익 ${signed(past.later.net)}점(내보낸 선수와 비교).`,
        `GW${earlier.gw} signings ${ins.en}: ${signed(past.later.net)} over ${FOLLOW_WEEKS} weeks against the players sold.`,
        past.later.net > 0 ? advise("followup", ["그때의 선택 기준을 다음 이적에도 써 보세요.", "Use the same yardstick next time."]) : []
      );
    }
  }

  const known = missed?.known[0];
  if (known) {
    const [ko, en] = POSITIONS[known.type];
    add(
      "missed",
      55 + Math.min(known.points - known.outPoints, 15),
      `최근 ${missed!.hotWeeks}주 ${known.prior}점이던 ${ko} ${known.name}, 이번 주 ${known.points}점. ${known.out}(${known.outPoints}점) 자리에 살 수 있는 가격이었습니다(추정).`,
      `${known.name} (${en}) had ${known.prior} points over ${missed!.hotWeeks} weeks and scored ${known.points}. He looked affordable in place of ${known.out} (${known.outPoints}), by estimate.`,
      advise(
        "missed",
        [`다음 이적 전에 ${ko} 최근 점수를 비교해 보세요.`, `Compare recent ${en} scores before your next move.`],
        [`관심 가는 ${ko} 한두 명을 적어 두고 다음 주 출전을 확인하세요.`, `Shortlist a ${en} or two and check they play next week.`]
      )
    );
  }
  const surprise = missed?.surprise[0] ?? missed?.plain[0];
  if (surprise) {
    const [ko, en] = POSITIONS[surprise.type];
    add(
      "surprise",
      40,
      `${ko} ${surprise.name}(${surprise.team})의 ${surprise.points}점은 ${missed!.surprise[0] ? "미리 알기 어려운 깜짝 득점이었습니다" : "이번 주 눈에 띈 점수입니다"}.`,
      `${surprise.name} (${en}, ${surprise.team}) scored ${surprise.points}${missed!.surprise[0] ? ", which was hard to see coming" : ""}.`,
      advise(
        "surprise",
        ["바로 따라 사기보다 다음 1~2경기의 출전 시간을 지켜보세요.", "Watch his minutes for a game or two before chasing."],
        ["다음 주에도 점수를 내는지 한 번 더 확인하세요.", "See whether he returns again next week."]
      )
    );
  }

  if (captain?.vice) {
    const [ko, en] = snapshot.chip === "3xc" ? ["세 배", "tripled"] : ["두 배", "doubled"];
    add("captain", 95, `주장이 출전하지 않아 부주장 점수가 ${ko}로 계산됐습니다.`, `Your captain did not play, so the vice-captain's points were ${en}.`, advise(
      "vice",
      ["마감 전에 주장의 출전 가능성을 확인해 보세요.", "Check your captain is likely to play before the deadline."],
      ["부주장도 출전이 확실한 선수로 두세요.", "Keep a sure starter as vice-captain."]
    ));
  } else if (captain && captain.gap >= 8) {
    add(
      "captain",
      50 + Math.min(captain.gap, 20),
      `주장 ${captain.name} ${captain.points}점, 팀 안 대안 ${captain.bestName} ${captain.bestPoints}점이었습니다.`,
      `Captain ${captain.name} ${captain.points}; the alternative ${captain.bestName} made ${captain.bestPoints}.`,
      advise(
        "captain",
        ["다음 마감 전에 두 후보를 상대와 출전 가능성으로 나란히 비교해 보세요.", "Next deadline, compare two candidates side by side on opponent and minutes."],
        ["주장을 정하기 전에 후보들의 최근 3경기 점수를 살펴보세요.", "Before naming a captain, look at each candidate's last three scores."],
        ["다음 주장은 고른 이유를 한 줄 남겨 두고 결과와 견줘 보세요.", "Write one line on your next captain pick and check it against the result."]
      )
    );
  } else if (captain && captain.gap === 0 && captain.points >= 6) {
    add("captain", 46, `주장 ${captain.name}의 ${captain.points}점이 팀 안 최고였습니다.`, `Captain ${captain.name} topped your squad with ${captain.points}.`, advise("captain-top", ["고른 기준을 적어 두면 다음에도 쓸 수 있습니다.", "Note why you picked him so you can reuse it."]));
  }

  // A finished week's picks have already moved a subbed-out starter to the bench slots.
  const subbedOut = new Set((snapshot.autoSubs ?? []).map((sub) => sub.out));
  const absent = squad.filter((player) => (subbedOut.has(player.id) || (player.slot <= 11 && player.minutes === 0)) && !(captain?.vice && player.isCaptain));
  if (absent.length > 0 && snapshot.autoSubs) {
    const names = listed(absent.map((player) => player.name));
    const came = snapshot.autoSubs.filter((sub) => absent.some((player) => player.id === sub.out)).flatMap((sub) => squad.filter((player) => player.id === sub.in));
    add(
      "noshow",
      62 + 5 * absent.length,
      `선발 ${names.ko} 미출전. ${came.length ? `자동 교체 ${listed(came.map((player) => player.name)).ko} 덕분에 ${total(came)}점을 얻었습니다.` : "자동 교체는 없었습니다."}`,
      `${names.en} did not play. ${came.length ? `Auto subs (${listed(came.map((player) => player.name)).en}) added ${total(came)}.` : "No auto sub came on."}`,
      advise(
        "noshow",
        ["마감 전에 출전 소식을 보고 후보 1순위를 정해 두세요.", "Check team news and set your first bench player before the deadline."],
        ["후보 순서를 뛸 가능성이 높은 선수부터 다시 놓아 보세요.", "Reorder the bench with the likeliest starters first."],
        ["출전이 잦게 끊기는 선수는 교체 후보로 올려 두세요.", "Put a player who keeps missing games on your list to replace."]
      )
    );
  }

  const bench = squad.filter((player) => player.slot > 11);
  if (snapshot.chip === "bboost" && bench.length) {
    add("chip", 90, `벤치 부스트로 후보 ${total(bench)}점이 더해졌습니다.`, `Bench Boost added ${total(bench)} from your bench.`, advise("bboost", ["남은 칩은 15명이 모두 뛸 가능성이 높은 주에 맞춰 보세요.", "Time the next chip for a week when your whole squad is likely to play."]));
  } else if (snapshot.chip === "3xc" && captain && !captain.vice) {
    add("chip", 90, `트리플 캡틴으로 ${captain.name} 점수가 한 번 더(+${captain.points}점) 더해졌습니다.`, `Triple Captain added ${captain.name}'s ${captain.points} once more.`, advise("triple", ["칩을 고른 이유를 적어 다음 시즌 판단에 써 보세요.", "Note why you played it, for next time."]));
  } else if (result?.chip) {
    const [ko, en] = result.chip === "wildcard" ? ["와일드카드", "Wildcard"] : ["프리 히트", "Free Hit"];
    add(
      "chip",
      90,
      `${ko}: 새로 넣은 선수 ${result.inPoints}점, 뺀 선수 ${result.outPoints}점(${signed(result.net)}점).`,
      `${en}: players brought in ${result.inPoints}, players left out ${result.outPoints} (${signed(result.net)}).`,
      result.chip === "wildcard"
        ? advise("wildcard", ["한 주로 판단하지 말고 3주 누적을 확인하세요.", "Judge it on the three-week total."])
        : advise("freehit", ["다음 주에는 원래 팀의 출전 가능성부터 확인하세요.", "Next week, check your usual squad's availability first."])
    );
  }

  const clubs = new Map<string, SnapshotPlayer[]>();
  for (const player of starters) if (player.team !== "-") clubs.set(player.team, [...(clubs.get(player.team) ?? []), player]);
  for (const [club, members] of clubs) {
    if (members.length < 3) continue;
    const sum = total(members);
    if (sum >= 20 && sum >= members.length * 6 && sum >= total(starters) * 0.4) {
      add("club", 34, `${club} ${members.length}명이 ${sum}점을 냈습니다.`, `Your ${members.length} ${club} players made ${sum}.`, advise("club-good", ["다음 상대를 보고 계속 함께 둘지 정해 보세요.", "Check their next opponent before keeping them all."]));
      break;
    }
    if (sum <= members.length * 2) {
      add("club", 36, `${club} ${members.length}명이 합쳐 ${sum}점이었습니다.`, `Your ${members.length} ${club} players made ${sum} between them.`, advise(
        "club-low",
        ["한 팀에 몰리면 한 경기에 크게 흔들리니 그 팀의 다음 일정을 보세요.", "One match moves them together, so check that club's coming fixtures."],
        ["그 팀 선수를 모두 둘지 한 자리는 나눌지 정해 보세요.", "Decide whether to keep them all or spread one spot elsewhere."]
      ));
      break;
    }
  }

  // Only a big week on the bench is news, and it is named.
  const left = bench.filter((player) => player.multiplier === 0).sort((a, b) => b.points - a.points);
  if (snapshot.chip !== "bboost" && left.length && (left[0].points >= 10 || snapshot.benchPoints >= 16)) {
    const names = left.filter((player) => player.points >= 5).slice(0, 2);
    if (names.length) {
      add(
        "bench",
        48 + Math.min(left[0].points, 20),
        `후보 ${names.map((player) => `${player.name} ${player.points}점`).join(", ")}이 점수에 들어가지 않았습니다.`,
        `${names.map((player) => `${player.name} ${player.points}`).join(", ")} stayed on the bench.`,
        advise(
          "bench",
          ["다음 마감 전에 이 선수의 상대를 선발과 비교해 보세요.", "Before the next deadline, compare that fixture with your starters'."],
          ["선발 끝자리와 후보 첫 자리를 한 번 더 맞바꿔 생각해 보세요.", "Weigh your last starter against your first bench player once more."],
          ["후보 선수의 최근 출전 시간을 보고 선발 여부를 정하세요.", "Use his recent minutes to decide whether he starts."]
        )
      );
    }
  }

  const lastThree = [snapshot.gw - 2, snapshot.gw - 1, snapshot.gw].map((gw) => byGw.get(gw));
  if (lastThree.every((week) => week)) {
    for (const type of [2, 3, 4]) {
      const low = lastThree.every((week) => {
        const line = (week!.players ?? []).filter((player) => player.slot <= 11 && player.type === type);
        return line.length > 0 && total(line) / line.length < 3;
      });
      if (!low) continue;
      const [ko, en] = POSITIONS[type];
      add("trend", 58, `3주 연속 선발 ${ko} 평균이 3점에 못 미쳤습니다.`, `Your starting ${en}s averaged under 3 three weeks running.`, advise(
        "trend",
        [`다음 이적 때 ${ko}부터 앞 일정을 비교해 보세요.`, `Compare your ${en}s' coming fixtures first.`],
        [`${ko} 중 출전이 가장 불안한 한 명을 먼저 점검하세요.`, `Start with the ${en} whose minutes are least certain.`]
      ));
      break;
    }
    const gaps = lastThree.map((week) => (week!.average != null ? week!.points - week!.average : null));
    if (gaps.every((gap) => gap !== null && gap > 0)) {
      add("run", 38, "3주 연속 평균보다 높았습니다.", "Above average three weeks running.", advise("run-up", ["잘 되는 뼈대는 두고 한 자리만 살펴보세요.", "Keep the core and look at one spot only."], ["서두르지 말고 무료 이적을 아껴 둘지 생각해 보세요.", "Consider saving the free transfer."]));
    } else if (gaps.every((gap) => gap !== null && gap < 0)) {
      add("run", 56, "3주 연속 평균보다 낮았습니다.", "Below average three weeks running.", advise("run-down", ["다음 주에는 출전이 불안한 선수 한 명부터 점검해 보세요.", "Start by checking one player whose minutes are in doubt."], ["앞 3경기 일정이 어려운 선수를 한 명 골라 대안을 찾아보세요.", "Pick one player with a hard run and line up an alternative."]));
    }
  }

  const top = [...starters].sort((a, b) => b.points - a.points)[0];
  if (vsAverage !== null && vsAverage >= 8 && top) {
    add("good", 44, `평균보다 ${vsAverage}점 높았고 ${top.name} ${top.points}점이 가장 컸습니다.`, `${vsAverage} above average, led by ${top.name} with ${top.points}.`, advise("good", ["잘 된 이유를 한 줄 적어 두세요.", "Write one line on what worked."], ["이번에 통한 선택이 다음 일정에도 맞는지 보세요.", "Check whether what worked still suits the next fixtures."]));
  }
  if (vsAverage !== null) {
    add(
      "average",
      10,
      vsAverage === 0 ? "평균과 같았습니다." : vsAverage > 0 ? `평균보다 ${vsAverage}점 높았습니다.` : `평균보다 ${-vsAverage}점 낮았습니다.`,
      vsAverage === 0 ? "Right on the average." : vsAverage > 0 ? `${vsAverage} above average.` : `${-vsAverage} below average.`,
      vsAverage >= 0
        ? advise("steady", ["급하게 바꾸기보다 흐름을 더 지켜보세요.", "No need to rush changes."])
        : advise("noisy", ["한 주는 운의 영향이 크니 2~3주 흐름을 보고 바꾸세요.", "One week is noisy; look at 2-3 weeks before changing."])
    );
  }
  return out;
}

/** A week this big is told even if last week told the same kind. */
const ALWAYS = 90;

/**
 * Two to four lessons: the biggest events of the week, skipping what last week already said (and leaning away from the
 * week before), with the plain average line only to make up the numbers.
 */
function choose(candidates: Candidate[], last: ReadonlySet<string>, before: ReadonlySet<string>): Candidate[] {
  const rank = (item: Candidate) => item.weight - (before.has(item.kind) ? 10 : 0);
  const sorted = [...candidates].sort((a, b) => rank(b) - rank(a));
  const chosen: Candidate[] = [];
  const take = (item: Candidate) => {
    const missedTwice = (item.kind === "missed" || item.kind === "surprise") && chosen.some((other) => other.kind === "missed" || other.kind === "surprise");
    if (!missedTwice && !chosen.includes(item)) chosen.push(item);
  };
  const fresh = (item: Candidate) => !last.has(item.kind) || item.weight >= ALWAYS;
  for (const item of sorted) {
    if (item.kind === "average" || !fresh(item)) continue;
    if (chosen.length < 3 || item.weight >= 80) take(item);
    if (chosen.length === 4) break;
  }
  for (const pass of [sorted.filter((item) => item.kind === "average" && fresh(item)), sorted.filter((item) => item.kind !== "average"), sorted]) {
    for (const item of pass) if (chosen.length < 2) take(item);
  }
  return chosen;
}

function factsOf(snapshot: WeeklySnapshot, byGw: Squads): Facts {
  const players = snapshot.players ?? [];
  const change = squadChange(snapshot, byGw);
  const lineup = bestLineup(players, snapshot.chip);
  return {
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
      : null,
    transferResult: transferResultOf(snapshot, byGw),
    missed: missedOf(snapshot, byGw)
  };
}

const toldCache = new WeakMap<Squads, Map<number, Told[]>>();

/** What this week says depends on what the weeks before said, so those are worked out first (and kept). */
function toldFor(snapshot: WeeklySnapshot, byGw: Squads): Told[] {
  let cache = toldCache.get(byGw);
  if (!cache) toldCache.set(byGw, (cache = new Map()));
  const hit = cache.get(snapshot.gw);
  if (hit) return hit;
  const earlier = (gw: number) => {
    const week = byGw.get(gw);
    return week ? toldFor(week, byGw) : [];
  };
  // Oldest first, so the recursion never runs deeper than one week at a time.
  const recent = Array.from({ length: ADVICE_MEMORY }, (_, back) => earlier(snapshot.gw - ADVICE_MEMORY + back));
  const kinds = (gw: number) => new Set(earlier(gw).map((item) => item.kind));
  const used = new Set(recent.flatMap((week) => week.map((item) => item.adviceId)));
  const chosen = choose(candidatesFor(snapshot, byGw, factsOf(snapshot, byGw)), kinds(snapshot.gw - 1), kinds(snapshot.gw - 2));
  const told = chosen.map(({ kind, ko, en, advice }): Told => {
    const next = advice.find((item) => !used.has(item.id));
    if (!next) return { kind, ko, en, adviceId: null };
    used.add(next.id);
    return { kind, ko: `${ko} ${next.ko}`, en: `${en} ${next.en}`, adviceId: next.id };
  });
  cache.set(snapshot.gw, told);
  return told;
}

export function analyzeWeek(snapshot: WeeklySnapshot, byGw: Squads): WeekAnalysis {
  return { ...factsOf(snapshot, byGw), lessons: toldFor(snapshot, byGw).map(({ ko, en }) => ({ ko, en })) };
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
  /** Bought minus sold over up to three weeks, hits taken off; null while the sample is small. */
  net: { total: number; weeks: number } | null;
  /** The position most often missed although it was visible before the deadline. */
  missed: { type: number; weeks: number; of: number } | null;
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
  let netTotal = 0;
  let netWeeks = 0;
  const missedByType = new Map<number, number>();
  let ratedWeeks = 0;
  for (const snapshot of snapshots) {
    const missed = missedOf(snapshot, byGw);
    if (missed && missed.hotWeeks >= 2) {
      ratedWeeks += 1;
      for (const type of new Set(missed.known.map((item) => item.type))) missedByType.set(type, (missedByType.get(type) ?? 0) + 1);
    }
    // Wildcard and free hit squads are rebuilt, not weekly transfer calls.
    if (snapshot.chip === "wildcard" || snapshot.chip === "freehit") continue;
    const change = squadChange(snapshot, byGw);
    if (!change) continue;
    insCount += change.ins.length;
    for (const id of change.ins) follow(ins, byGw, snapshot.gw, id);
    for (const id of change.outs) follow(outs, byGw, snapshot.gw, id);
    const result = transferResultOf(snapshot, byGw);
    if (result) {
      netTotal += result.later?.net ?? result.net;
      netWeeks += 1;
    }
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
  const net = transfersReady && netWeeks > 0 ? { total: netTotal, weeks: netWeeks } : null;
  if (transfersReady) {
    const compare = samePeriod && outs.players >= MIN_TRANSFERS && outAverage !== null;
    lessons.push({
      ko: `들인 선수는 주당 평균 ${inAverage}점${compare ? `, 내보낸 선수는 ${outAverage}점` : ""}이었습니다.${net ? ` 감점까지 뺀 이적 누적 손익은 ${signed(net.total)}점입니다.` : ""}${hits.total > 0 ? ` 감점 이적(합계 ${hits.total}점)은 몇 주 안에 되찾을 수 있는지 먼저 따져 보세요.` : " 한두 주 결과에는 운이 섞이니 흐름으로 보세요."}`,
      en: `Players you bought averaged ${inAverage} a week${compare ? `, players you sold ${outAverage}` : ""}.${net ? ` Net of hits, your transfers are ${signed(net.total)}.` : ""}${hits.total > 0 ? ` Before another hit (${hits.total} points so far), ask whether it can be won back within weeks.` : " A week or two is partly luck; read the trend."}`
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
  const [type, count] = [...missedByType].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [0, 0];
  const missed = ratedWeeks >= MIN_WEEKS && count >= 3 ? { type, weeks: count, of: ratedWeeks } : null;
  if (missed) {
    const [ko, en] = POSITIONS[missed.type];
    lessons.push({
      ko: `마감 전에 점수가 좋았던 후보를 놓친 주는 ${ko}가 가장 많았습니다(${missed.of}주 중 ${missed.weeks}주). 다음 이적 때 ${ko}부터 비교해 보세요.`,
      en: `In ${missed.weeks} of ${missed.of} weeks an in-form ${en} got away, more than any other position. Compare ${en}s first next time.`
    });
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
    net,
    missed,
    enough: transfersReady || captainReady || benchReady || missed !== null,
    lessons: lessons.slice(0, 4)
  };
}
