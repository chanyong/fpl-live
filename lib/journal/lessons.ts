/**
 * Rule-based analysis of saved gameweek snapshots (issues #109, #111). Pure: no network, no DB, no AI call.
 * Anything the snapshot did not freeze stays null so the screen can say "not in the record".
 * Lessons never call a decision wrong from its result alone. Each one is a short conclusion, a number and,
 * when there is one, a single thing to do (issue #113).
 */
import type { SnapshotPlayer, WeeklySnapshot } from "@/lib/journal-snapshot";
import type { MarketPlayer } from "@/lib/journal/market";

export type Line = { ko: string; en: string };
/** Plain text, or a name with the words that must stay on its line; only the name may be cut short. */
export type Piece = string | { pre?: string; name: string; post?: string };
export type Lesson = {
  kind: string;
  group: "good" | "fix" | "info";
  /** The conclusion. Never carries a player's name. */
  title: Line;
  value: Line | null;
  detail: { ko: Piece[]; en: Piece[] } | null;
  /** Limits on how to read the number: estimate, hindsight, before multiplier. */
  marks: Line[];
  action: Line | null;
};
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
  lessons: Lesson[];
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

/** One thing to do. `id` is the sentence with names and positions left as blanks, so the variants count as one. */
type Advice = Line & { id: string };

/** `category` drives the no-repeat rule; weight says how big the event was that week. `advice` is in order of preference. */
type Candidate = { category: string; weight: number; lesson: Lesson; advice: Advice[] };

/** A lesson as told, with the action left after what the last weeks already used. */
type Told = { category: string; lesson: Lesson; adviceId: string | null };

/** How many earlier weeks a piece of advice is not said again. */
const ADVICE_MEMORY = 6;

/** `ko` may hold blanks like {position}; the unfilled sentence is the id. */
function advise(ko: string, en: string, blanks: Record<string, string> = {}): Advice {
  return { id: ko, ko: ko.replace(/\{(\w+)\}/g, (_, key: string) => blanks[key]), en };
}

const POSITIONS: Record<number, [string, string]> = { 1: ["골키퍼", "goalkeeper"], 2: ["수비수", "defender"], 3: ["미드필더", "midfielder"], 4: ["공격수", "forward"] };
const POSITION_CODES: Record<number, string> = { 1: "GKP", 2: "DEF", 3: "MID", 4: "FWD" };
const signed = (value: number) => `${value > 0 ? "+" : ""}${value}`;
const total = (players: SnapshotPlayer[]) => players.reduce((sum, player) => sum + player.points, 0);
const line = (ko: string, en: string): Line => ({ ko, en });
const points = (value: number) => line(`${value}점`, `${value}`);
const change = (value: number) => line(`${signed(value)}점`, signed(value));

/** At most two names then "외 N명"; `pre` and `post` stay on the line of the first and last name. */
function people(names: string[], pre: Line = line("", ""), post: Line = line("", "")): { ko: Piece[]; en: Piece[] } {
  const shown = names.slice(0, 2);
  const more = names.length - shown.length;
  const build = (lang: keyof Line) =>
    shown.flatMap((name, index): Piece[] => {
      const last = index === shown.length - 1;
      const tail = last ? (more > 0 ? (lang === "ko" ? ` 외 ${more}명` : ` +${more} more`) : "") + post[lang] : lang === "ko" ? "·" : ",";
      const unit = { pre: index === 0 ? pre[lang] : "", name, post: tail };
      return last || lang === "ko" ? [unit] : [unit, " "];
    });
  return { ko: build("ko"), en: build("en") };
}

/** Two detail chunks, broken only between them. */
const both = (first: { ko: Piece[]; en: Piece[] }, second: { ko: Piece[]; en: Piece[] }) => ({ ko: [...first.ko, " ", ...second.ko], en: [...first.en, " ", ...second.en] });
const text = (ko: string, en: string) => ({ ko: [ko], en: [en] });

type Facts = Omit<WeekAnalysis, "lessons">;

function candidatesFor(snapshot: WeeklySnapshot, byGw: Squads, facts: Facts): Candidate[] {
  const out: Candidate[] = [];
  const add = (
    category: string,
    weight: number,
    kind: string,
    group: Lesson["group"],
    title: Line,
    value: Line | null,
    detail: Lesson["detail"],
    marks: Line[] = [],
    advice: Advice[] = []
  ) => out.push({ category, weight, advice, lesson: { kind, group, title, value, detail, marks, action: advice[0] ? line(advice[0].ko, advice[0].en) : null } });
  const squad = snapshot.players ?? [];
  const starters = squad.filter((player) => player.slot <= 11);
  const { captain, transfers, transferResult: result, missed, vsAverage } = facts;
  const cost = snapshot.transferCost;
  const hitsOff = line("감점 반영", "hits off");

  if (result && transfers && !result.chip) {
    const [kind, group, title] =
      result.net > 0
        ? (["transfer-up", "good", line("이번 주 이적으로 이득", "Transfer ahead this week")] as const)
        : result.net < 0
          ? (["transfer-down", "info", line("이번 주 이적으로 손해", "Transfer behind this week")] as const)
          : (["transfer-even", "info", line("이번 주 이적은 본전", "Transfer even this week")] as const);
    // Only this week's numbers here: the running total is on the "transfer results" line and comes back two weeks later.
    add(
      "transfer",
      cost > 0 || Math.abs(result.net) >= 8 ? 75 : 60,
      kind,
      group,
      title,
      change(result.net),
      both(
        people(transfers.ins.map((item) => item.name), line("들인 ", "in "), line(` ${result.inPoints},`, ` ${result.inPoints},`)),
        people(transfers.outs.map((item) => item.name), line("내보낸 ", "out "), line(` ${result.outPoints}`, ` ${result.outPoints}`))
      ),
      cost > 0 ? [line(`감점 ${cost}점 반영`, `after -${cost} hit`)] : [],
      result.net > 0 ? [] : [advise("3주 합계 보고 판단하기", "Judge it over three weeks")]
    );
  } else if (cost > 0) {
    add("transfer", 70, "transfer-hit", "info", line("감점 이적", "Took a hit"), change(-cost), text("선수 점수 비교 기록 없음", "no player comparison"), [], [
      advise("들인 선수 2주 지켜보기", "Watch your signings for two weeks")
    ]);
  }

  // The transfer made two weeks ago now has its full three-week record.
  const earlier = byGw.get(snapshot.gw - FOLLOW_WEEKS + 1);
  if (earlier && earlier.chip !== "wildcard" && earlier.chip !== "freehit") {
    const past = transferResultOf(earlier, byGw, snapshot.gw);
    const swapped = squadChange(earlier, byGw);
    if (swapped && past?.later?.weeks === FOLLOW_WEEKS) {
      const net = past.later.net;
      const [kind, group, title] =
        net > 0
          ? (["followup-up", "good", line("3주 지난 이적은 이득", "Three weeks on: ahead")] as const)
          : net < 0
            ? (["followup-down", "info", line("3주 지난 이적은 손해", "Three weeks on: behind")] as const)
            : (["followup-even", "info", line("3주 지난 이적은 본전", "Three weeks on: even")] as const);
      const names = people(swapped.ins.map((id) => nameOf(id, earlier)), line(`GW${earlier.gw} `, `GW${earlier.gw} `), net === 0 ? line("", "") : line(",", ""));
      const against = text("내보낸 선수 대비", "v player sold");
      add("followup", 52, kind, group, title, change(net), net === 0 ? names : both(names, against), [hitsOff]);
    }
  }

  const known = missed?.known[0];
  if (known) {
    const [ko, en] = POSITIONS[known.type];
    add(
      "missed",
      55 + Math.min(known.points - known.outPoints, 15),
      "missed",
      "fix",
      line(`놓친 ${ko}`, `A ${en} you missed`),
      points(known.points),
      both(
        people([known.name], undefined, line(`(직전 ${missed!.hotWeeks}주 ${known.prior}점),`, ` (${known.prior} in last ${missed!.hotWeeks}),`)),
        people([known.out], line("내 ", "your "), line(` ${known.outPoints}점`, ` ${known.outPoints}`))
      ),
      [line("추정 가격", "est. price")],
      [
        advise("다음 이적 때 {position} 비교하기", `Compare ${en}s next move`, { position: ko }),
        advise("{name} 다음 출전 확인하기", `Check ${known.name}'s minutes`, { name: known.name })
      ]
    );
  }
  const surprise = missed?.surprise[0] ?? missed?.plain[0];
  if (surprise) {
    const unseen = Boolean(missed!.surprise[0]);
    add(
      "surprise",
      40,
      unseen ? "surprise" : "plain",
      "info",
      unseen ? line("예상 밖의 고득점", "A surprise haul") : line("내 팀 밖의 고득점", "A haul you didn't have"),
      points(surprise.points),
      people([surprise.name], undefined, line(` (${POSITIONS[surprise.type][0]})`, ` (${POSITION_CODES[surprise.type]})`)),
      [unseen ? line("결과로 본 값·추정 가격", "hindsight, est. price") : line("추정 가격", "est. price")],
      [advise("사기 전에 1~2경기 지켜보기", "Watch a game or two before buying")]
    );
  }

  if (captain?.vice) {
    const times = snapshot.chip === "3xc" ? 3 : 2;
    add("captain", 95, "captain-vice", "info", line("주장 결장, 부주장 적용", "Vice-captain stepped in"), line(`${captain.points}점 ×${times}`, `${captain.points} ×${times}`), people([captain.name]), [], [
      advise("마감 전 주장 출전 소식 보기", "Check captain's team news"),
      advise("부주장은 확실한 선발로", "Pick a nailed-on vice")
    ]);
  } else if (captain && captain.gap >= 8) {
    add(
      "captain",
      50 + Math.min(captain.gap, 20),
      "captain-gap",
      "info",
      line("주장보다 잘한 선수가 있음", "Someone outscored captain"),
      line(`${captain.gap}점 차`, `${captain.gap} more`),
      both(
        people([captain.bestName], undefined, line(` ${captain.bestPoints},`, ` ${captain.bestPoints},`)),
        people([captain.name], line("주장 ", "captain "), line(` ${captain.points}`, ` ${captain.points}`))
      ),
      [line("결과로 본 값·배수 전", "hindsight, before multiplier")],
      [advise("다음 주장 후보 둘 비교하기", "Compare two captain picks"), advise("후보들 최근 3경기 보기", "Check last three scores")]
    );
  } else if (captain && captain.gap === 0 && captain.points >= 6) {
    add("captain", 46, "captain-top", "good", line("주장이 팀 최고점", "Captain was your top scorer"), points(captain.points), people([captain.name]), [line("배수 전", "before multiplier")]);
  }

  // A finished week's picks have already moved a subbed-out starter to the bench slots.
  const subbedOut = new Set((snapshot.autoSubs ?? []).map((sub) => sub.out));
  const absent = squad.filter((player) => (subbedOut.has(player.id) || (player.slot <= 11 && player.minutes === 0)) && !(captain?.vice && player.isCaptain));
  if (absent.length > 0 && snapshot.autoSubs) {
    const names = absent.map((player) => player.name);
    const came = snapshot.autoSubs.filter((sub) => absent.some((player) => player.id === sub.out)).flatMap((sub) => squad.filter((player) => player.id === sub.in));
    const weight = 62 + 5 * absent.length;
    if (came.length) {
      const gained = total(came);
      add(
        "noshow",
        weight,
        "noshow-sub",
        "info",
        line(`선발 ${absent.length}명 결장`, `${absent.length} ${absent.length === 1 ? "starter" : "starters"} didn't play`),
        line(`교체로 ${signed(gained)}점`, `${signed(gained)} from subs`),
        people(names, undefined, line(" 결장", " out")),
        [],
        [advise("마감 전 출전 소식 보기", "Check team news before deadline"), advise("자주 빠지면 이적 검토하기", "Frequent absentee? Consider selling")]
      );
    } else {
      add("noshow", weight, "noshow-none", "fix", line("선발 결장, 교체도 없음", "Starter out, no sub came"), line(`${absent.length}명 결장`, `${absent.length} out`), people(names), [], [
        advise("벤치에 뛸 선수 두기", "Keep playing subs on the bench")
      ]);
    }
  }

  const bench = squad.filter((player) => player.slot > 11);
  if (snapshot.chip === "bboost" && bench.length) {
    add("chip", 90, "chip-bboost", "info", line("벤치 부스트 결과", "Bench Boost result"), change(total(bench)), text("벤치 합계", "from the bench"));
  } else if (snapshot.chip === "3xc" && captain && !captain.vice) {
    add("chip", 90, "chip-3xc", "info", line("트리플 캡틴 결과", "Triple Captain result"), change(captain.points), people([captain.name], undefined, line(" 점수 한 번 더", " counted once more")));
  } else if (result?.chip) {
    const detail = text(`새 선수 ${result.inPoints}, 뺀 선수 ${result.outPoints}`, `in ${result.inPoints}, out ${result.outPoints}`);
    if (result.chip === "wildcard") {
      add("chip", 90, "chip-wildcard", "info", line("와일드카드 첫 주", "Wildcard, week one"), change(result.net), detail, [], [advise("3주 합계로 판단하기", "Judge it over three weeks")]);
    } else {
      add("chip", 90, "chip-freehit", "info", line("프리 히트 결과", "Free Hit result"), change(result.net), detail, [], [advise("원래 팀 출전 소식 보기", "Check your old squad's news")]);
    }
  }

  const clubs = new Map<string, SnapshotPlayer[]>();
  for (const player of starters) if (player.team !== "-") clubs.set(player.team, [...(clubs.get(player.team) ?? []), player]);
  for (const [club, members] of clubs) {
    if (members.length < 3) continue;
    const sum = total(members);
    const count = members.length;
    const trio = count === 3 ? "trio" : count === 4 ? "four" : `${count}`;
    const detail = text(`${club} ${count}명 합계`, `${count} ${club} players`);
    if (sum >= 20 && sum >= count * 6 && sum >= total(starters) * 0.4) {
      add("club", 34, "club-good", "good", line(`같은 팀 ${count}명이 활약`, `Your club ${trio} delivered`), points(sum), detail, [], [
        advise("{club} 다음 상대 보기", `Check ${club}'s next fixture`, { club })
      ]);
      break;
    }
    if (sum <= count * 2) {
      add("club", 36, "club-low", "info", line(`같은 팀 ${count}명이 동반 부진`, `Your club ${trio} blanked`), points(sum), detail, [], [
        advise("{club} 다음 일정 보고 분산 검토하기", `Check ${club}'s run; spread out?`, { club })
      ]);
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
        "bench",
        "info",
        line("벤치에 남은 고득점", "Points left on the bench"),
        points(total(names)),
        names.length === 1
          ? people([names[0].name])
          : both(
              people([names[0].name], undefined, line(` ${names[0].points},`, ` ${names[0].points},`)),
              people([names[1].name], undefined, line(` ${names[1].points}`, ` ${names[1].points}`))
            ),
        [],
        [advise("다음 상대 보고 선발 정하기", "Pick by next fixture")]
      );
    }
  }

  const lastThree = [snapshot.gw - 2, snapshot.gw - 1, snapshot.gw].map((gw) => byGw.get(gw));
  if (lastThree.every((week) => week)) {
    for (const type of [2, 3, 4]) {
      const low = lastThree.every((week) => {
        const row = (week!.players ?? []).filter((player) => player.slot <= 11 && player.type === type);
        return row.length > 0 && total(row) / row.length < 3;
      });
      if (!low) continue;
      const [ko, en] = POSITIONS[type];
      add("trend", 58, "trend", "fix", line(`${ko} 3주 연속 부진`, `${en[0].toUpperCase()}${en.slice(1)}s quiet for 3 weeks`), line("3점 미만", "Under 3"), text("매주 선발 평균", "starter average each week"), [], [
        advise("{position} 다음 일정 비교하기", `Compare ${en}s' fixtures`, { position: ko }),
        advise("출전 불안한 {position}부터 보기", "Check doubtful starters first", { position: ko })
      ]);
      break;
    }
    const gaps = lastThree.map((week) => (week!.average != null ? week!.points - week!.average : null));
    const run = gaps.map((gap) => signed(gap ?? 0)).join(" · ");
    if (gaps.every((gap) => gap !== null && gap > 0)) {
      add("run", 38, "run-up", "good", line("3주 연속 평균 위", "Above average 3 weeks"), line(run, run), null, [], [advise("급하지 않으면 이적 아끼기", "No rush? Save the transfer")]);
    } else if (gaps.every((gap) => gap !== null && gap < 0)) {
      add("run", 56, "run-down", "fix", line("3주 연속 평균 아래", "Below average 3 weeks"), line(run, run), null, [], [
        advise("출전 불안한 선수부터 보기", "Start with doubtful starters"),
        advise("일정 어려운 선수 대안 찾기", "Line up cover for hard fixtures")
      ]);
    }
  }

  const top = [...starters].sort((a, b) => b.points - a.points)[0];
  if (vsAverage !== null && vsAverage >= 8 && top) {
    add("good", 44, "good", "good", line("평균을 크게 넘은 주", "Well above average"), change(vsAverage), people([top.name], line("최고 ", "top: "), line(` ${top.points}점`, ` ${top.points}`)));
  }
  if (vsAverage !== null) {
    const [kind, title] =
      vsAverage > 0
        ? (["average-up", line("평균보다 높은 주", "Above average")] as const)
        : vsAverage < 0
          ? (["average-down", line("평균보다 낮은 주", "Below average")] as const)
          : (["average-even", line("평균과 같은 주", "Right on average")] as const);
    add("average", 10, kind, "info", title, change(vsAverage), null, [], vsAverage < 0 ? [advise("2~3주 흐름 보고 바꾸기", "Look at 2–3 weeks first")] : []);
  }
  return out;
}

/** A week this big is told even if last week told the same kind. */
const ALWAYS = 90;

/**
 * Two to four lessons: the biggest events of the week, skipping what last week already said (and leaning away from the
 * week before), with the plain average line only to make up the numbers, and never beside the big-week line.
 */
function choose(candidates: Candidate[], last: ReadonlySet<string>, before: ReadonlySet<string>): Candidate[] {
  const rank = (item: Candidate) => item.weight - (before.has(item.category) ? 10 : 0);
  const sorted = [...candidates].sort((a, b) => rank(b) - rank(a));
  const chosen: Candidate[] = [];
  const take = (item: Candidate) => {
    const missedTwice = (item.category === "missed" || item.category === "surprise") && chosen.some((other) => other.category === "missed" || other.category === "surprise");
    if (!missedTwice && !chosen.includes(item)) chosen.push(item);
  };
  const fresh = (item: Candidate) => !last.has(item.category) || item.weight >= ALWAYS;
  for (const item of sorted) {
    if (item.category === "average" || !fresh(item)) continue;
    if (chosen.length < 3 || item.weight >= 80) take(item);
    if (chosen.length === 4) break;
  }
  for (const pass of [sorted.filter((item) => item.category === "average" && fresh(item)), sorted.filter((item) => item.category !== "average"), sorted]) {
    for (const item of pass) if (chosen.length < 2) take(item);
  }
  // "Well above average" already says it.
  return chosen.some((item) => item.category === "good") ? chosen.filter((item) => item.category !== "average") : chosen;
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
  const categories = (gw: number) => new Set(earlier(gw).map((item) => item.category));
  const used = new Set(recent.flatMap((week) => week.map((item) => item.adviceId)));
  const chosen = choose(candidatesFor(snapshot, byGw, factsOf(snapshot, byGw)), categories(snapshot.gw - 1), categories(snapshot.gw - 2));
  const told = chosen.map(({ category, lesson, advice }): Told => {
    const next = advice.find((item) => !used.has(item.id));
    if (next) used.add(next.id);
    return { category, adviceId: next?.id ?? null, lesson: { ...lesson, action: next ? { ko: next.ko, en: next.en } : null } };
  });
  cache.set(snapshot.gw, told);
  return told;
}

export function analyzeWeek(snapshot: WeeklySnapshot, byGw: Squads): WeekAnalysis {
  return { ...factsOf(snapshot, byGw), lessons: toldFor(snapshot, byGw).map((item) => item.lesson) };
}

/** Every lesson the week could tell, with each wording of its action. For tests of the wording. */
export function lessonCandidates(snapshot: WeeklySnapshot, byGw: Squads) {
  return candidatesFor(snapshot, byGw, factsOf(snapshot, byGw)).map(({ lesson, advice }) => ({ ...lesson, actions: advice.map(({ ko, en }) => ({ ko, en })) }));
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
  lessons: Lesson[];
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

  const lessons: Lesson[] = [];
  const tell = (kind: string, group: Lesson["group"], title: Line, value: Line | null, detail: Lesson["detail"] = null, marks: Line[] = [], action: Line | null = null) =>
    lessons.push({ kind, group, title, value, detail, marks, action });
  // One decimal for every average, so a whole number sits evenly beside a fraction.
  const oneDecimal = (value: number) => value.toFixed(1);
  const inAverage = perWeek(ins);
  const outAverage = perWeek(outs);
  const transfersReady = ins.players >= MIN_TRANSFERS && inAverage !== null;
  const samePeriod = ins.seen.sort().join() === outs.seen.sort().join();
  const net = transfersReady && netWeeks > 0 ? { total: netTotal, weeks: netWeeks } : null;
  if (transfersReady) {
    const compare = samePeriod && outs.players >= MIN_TRANSFERS && outAverage !== null;
    const span = line("감점 반영·최대 3주", "hits off, up to 3 wks");
    if (!net) {
      tell("s-transfer-noNet", "info", line("들인 선수 성적", "Your signings"), line(`${oneDecimal(inAverage)}점`, oneDecimal(inAverage)), text("1명 1주 평균", "per player per week"));
    } else if (net.total === 0) {
      tell("s-transfer-even", "info", line("이적은 본전", "Transfers broke even"), change(0), null, [span]);
    } else {
      const up = net.total > 0;
      const bought = line(`들인 선수 ${oneDecimal(inAverage)}`, `bought ${oneDecimal(inAverage)}`);
      const sold = compare ? line(`내보낸 선수 ${oneDecimal(outAverage)}`, `sold ${oneDecimal(outAverage)}`) : null;
      const unit = up ? line(" (1명 1주 평균)", " (per player per week)") : line("", "");
      tell(
        up ? "s-transfer-up" : "s-transfer-down",
        up ? "good" : "fix",
        up ? line("이적으로 이득", "Transfers are ahead") : line("이적으로 손해", "Transfers are behind"),
        change(net.total),
        sold ? text(`${bought.ko}, ${sold.ko}${unit.ko}`, `${bought.en}, ${sold.en}${unit.en}`) : text(`${bought.ko}${unit.ko}`, `${bought.en}${unit.en}`),
        compare ? [span] : [line("비교 제외", "not compared"), span],
        hits.total > 0 ? line("감점 이적 전 만회 가능성 따지기", "Weigh the payback before a hit") : null
      );
    }
  }
  const captainReady = captain !== null && captain.weeks >= MIN_WEEKS;
  if (captainReady) {
    const gap = line(`${oneDecimal(captain.averageGap)}점`, oneDecimal(captain.averageGap));
    const detail = text("주당 평균 차이", "average weekly gap");
    if (captain.averageGap >= 5) {
      tell(
        "s-captain-gap",
        "fix",
        line("주장과 팀 최고점 차이가 큼", "Captain well off the top"),
        gap,
        detail,
        [line("결과로 본 값·배수 전·결장 주 제외", "hindsight, before multiplier, no-shows excluded")],
        line("후보 둘의 상대·출전 비교하기", "Compare two picks: fixture, minutes")
      );
    } else {
      tell("s-captain-close", "good", line("주장이 팀 최고점에 가까움", "Captain close to the top"), gap, detail, [line("배수 전·결장 주 제외", "before multiplier, no-shows excluded")]);
    }
  }
  const [type, count] = [...missedByType].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [0, 0];
  const missed = ratedWeeks >= MIN_WEEKS && count >= 3 ? { type, weeks: count, of: ratedWeeks } : null;
  if (missed) {
    const [ko, en] = POSITIONS[missed.type];
    tell(
      "s-missed",
      "fix",
      line(`${ko}를 가장 자주 놓침`, `${en[0].toUpperCase()}${en.slice(1)}s got away most`),
      line(`${missed.weeks}주`, `${missed.weeks}`),
      text(`${missed.of}주 중`, `of ${missed.of} weeks`),
      [line("추정 가격", "est. prices")],
      line(`다음 이적은 ${ko}부터 보기`, `Check ${en}s first next time`)
    );
  }
  const benchReady = bench !== null && bench.weeks >= MIN_WEEKS;
  if (benchReady && bench.total / bench.weeks >= 8) {
    const average = oneDecimal(Math.round((bench.total / bench.weeks) * 10) / 10);
    tell(
      "s-bench",
      "fix",
      line("벤치에 남는 점수가 많음", "Lots left on the bench"),
      line(`${average}점`, average),
      text("주당 평균", "a week"),
      [line("벤치 부스트 주 제외", "excl. Bench Boost")],
      line("마지막 선발과 벤치 1순위 비교하기", "Compare last starter and first sub")
    );
  }
  const enough = transfersReady || captainReady || benchReady || missed !== null;
  if (lessons.length === 0) {
    if (enough) tell("s-none", "info", line("크게 바꿀 점 없음", "Nothing stands out"), null);
    else tell("s-short", "info", line("아직 기록이 적음", "Not enough data yet"), null, text("기록이 쌓이면 표시", "Shows as weeks add up"));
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
    enough,
    lessons: lessons.slice(0, 4)
  };
}
