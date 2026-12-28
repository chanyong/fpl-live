"use client";

import type { ReactNode } from "react";
import { StepHeading } from "@/components/journal-pitch";
import { useLocale } from "@/components/locale-provider";
import { MIN_TRANSFERS, type Line, type Missed, type MissedWeek, type SeasonAnalysis, type WeekAnalysis } from "@/lib/journal/lessons";

const POSITION: Record<number, string> = { 1: "GKP", 2: "DEF", 3: "MID", 4: "FWD" };

/** "1 week", "2 weeks". */
const weeksEn = (count: number) => `${count} ${count === 1 ? "week" : "weeks"}`;

function Row({ label, children, note }: { label: string; children: ReactNode; note?: string }) {
  return (
    <div className="py-2">
      <dt className="text-meta font-semibold text-[var(--muted)]">{label}</dt>
      <dd className="text-body-lg">{children}</dd>
      {note && <dd className="text-meta text-[var(--muted)]">{note}</dd>}
    </div>
  );
}

function Lessons({ title, lines, empty }: { title: string; lines: Line[]; empty: string }) {
  const { tr } = useLocale();
  return (
    <div className="mt-3 border-l-4 border-[var(--accent)] pl-3">
      <p className="text-body-lg font-semibold">{title}</p>
      {lines.length === 0 ? (
        <p className="text-body-lg">{empty}</p>
      ) : (
        <ul className="space-y-1 text-body-lg">
          {lines.map((line) => (
            <li key={line.en}>{tr(line.ko, line.en)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function MissedRow({ missed }: { missed: MissedWeek | null }) {
  const { tr } = useLocale();
  const label = tr("놓친 고득점 선수", "High scorers you could have had");
  if (!missed) return <Row label={label}>{tr("기록에 없음", "Not in the record")}</Row>;
  const item = (player: Missed) => (
    <li key={player.name + player.team}>
      {tr(
        `${player.name} (${POSITION[player.type]} ${player.team}) ${player.points}점${player.prior === null ? "" : ` · 직전 ${missed.hotWeeks}주 ${player.prior}점`} · £${(player.price / 10).toFixed(1)}m · ${player.out}(${player.outPoints}점) 대신`,
        `${player.name} (${POSITION[player.type]} ${player.team}) ${player.points} pts${player.prior === null ? "" : ` · ${player.prior} over the previous ${missed.hotWeeks}`} · £${(player.price / 10).toFixed(1)}m · for ${player.out} (${player.outPoints})`
      )}
    </li>
  );
  const groups: Array<[string, Missed[]]> = [
    [tr("마감 전에도 점수가 좋았던 선수", "Already scoring before the deadline"), missed.known],
    [tr("결과로만 알 수 있었던 깜짝 고득점", "Surprises only the result showed"), missed.surprise],
    [tr("이번 주 고득점 (직전 자료가 적어 구분하지 않음)", "This week's high scorers (too little earlier data to sort them)"), missed.plain]
  ];
  const shown = groups.filter(([, players]) => players.length > 0);
  const price =
    missed.priceAt === "deadline"
      ? tr("가격은 저장할 때 계산한 추정값입니다.", "Prices are estimates worked out when the week was saved.")
      : tr("그때 가격 자료가 없어, 이 주를 나중에 채운 날의 가격으로 추정했습니다.", "Prices from that week are not on record; estimated with the prices on the day this week was filled in later.");
  const bank = missed.bankKnown ? "" : tr(" 남은 예산은 기록에 없어 0으로 봤습니다.", " Money in the bank is not on record and counted as zero.");
  return (
    <Row label={label} note={shown.length ? price + bank + tr(" 실제 판매가는 다를 수 있습니다.", " Your real selling price may differ.") : undefined}>
      {shown.length === 0
        ? tr("조건(같은 포지션·가격·한 팀 3명)에 맞는 선수 없음", "None fits (same position, price, three per club)")
        : shown.map(([title, players]) => (
            <div key={title}>
              <span className="text-meta font-semibold">{title}</span>
              <ul>{players.map(item)}</ul>
            </div>
          ))}
    </Row>
  );
}

export function WeekLessons({ analysis, benchPoints, transferCost, chip }: { analysis: WeekAnalysis; benchPoints: number; transferCost: number; chip: string | null }) {
  const { tr } = useLocale();
  const none = tr("기록에 없음", "Not in the record");
  const named = (items: Array<{ name: string; points: number | null }>) =>
    items.map((item) => `${item.name} ${item.points === null ? none : tr(`${item.points}점`, `${item.points} pts`)}`).join(", ");
  const { vsAverage, captain, autoSubs, best, transfers, transferResult, missed } = analysis;
  const signed = (value: number) => `${value > 0 ? "+" : ""}${value}`;
  const chips: Record<string, [string, string]> = {
    "3xc": ["트리플 캡틴", "Triple Captain"],
    bboost: ["벤치 부스트", "Bench Boost"],
    freehit: ["프리 히트", "Free Hit"],
    wildcard: ["와일드카드", "Wildcard"],
    manager: ["어시스턴트 매니저", "Assistant Manager"]
  };

  return (
    <section aria-label={tr("자동 분석과 교훈", "Analysis and lessons")}>
      <StepHeading step={4} title={tr("자동 분석과 교훈", "Analysis and lessons")} hint={tr("저장된 기록으로만 계산했습니다", "Computed from the saved record only")} />
      <dl className="mt-2 divide-y divide-[var(--border)]">
        <Row label={tr("평균 대비", "Against average")}>{vsAverage === null ? none : tr(`${vsAverage > 0 ? "+" : ""}${vsAverage}점`, `${vsAverage > 0 ? "+" : ""}${vsAverage} pts`)}</Row>
        <Row label={tr("주장", "Captain")}>
          {captain
            ? (captain.vice ? tr("부주장(주장 미출전) ", "Vice-captain (captain did not play) ") : "") +
              tr(
                `${captain.name} ${captain.points}점 · 팀 안 최고 ${captain.bestName} ${captain.bestPoints}점 (차이 ${captain.gap}점, 배수 적용 전)`,
                `${captain.name} ${captain.points} · top in squad ${captain.bestName} ${captain.bestPoints} (gap ${captain.gap}, before multiplier)`
              )
            : none}
        </Row>
        <Row label={tr("후보와 자동 교체", "Bench and auto subs")}>
          {tr(`후보에 남긴 점수 ${benchPoints}점`, `${benchPoints} points left on the bench`)}
          {" · "}
          {autoSubs === null
            ? tr("자동 교체 기록에 없음", "auto subs not in the record")
            : autoSubs.length === 0
              ? tr("자동 교체 없음", "no auto subs")
              : autoSubs.map((sub) => `${sub.out} → ${sub.in}${sub.inPoints === null ? "" : tr(` ${sub.inPoints}점`, ` ${sub.inPoints} pts`)}`).join(", ")}
        </Row>
        <Row
          label={tr("결과를 알고 고른 최고 배치", "Best lineup with hindsight")}
          note={best ? tr("뒤늦게만 알 수 있는 값입니다. 선택이 잘못됐다는 뜻은 아닙니다.", "Only knowable afterwards. It does not mean your choice was wrong.") : undefined}
        >
          {best ? tr(`${best.points}점 (${best.formation}) · 실제와 ${best.diff}점 차이`, `${best.points} pts (${best.formation}) · ${best.diff} more than yours`) : none}
        </Row>
        <Row
          label={tr("이적 결과", "Transfer results")}
          note={
            transferResult
              ? (transferResult.chip ? tr("칩을 쓴 주라 평소 이적과 나누어 봅니다. ", "A chip week, kept apart from ordinary transfers. ") : "") +
                tr(
                  `이번 주 ${transferResult.inPoints}점 대 ${transferResult.outPoints}점, 감점 반영 ${signed(transferResult.net)}점`,
                  `This week ${transferResult.inPoints} v ${transferResult.outPoints}, ${signed(transferResult.net)} after hits`
                ) +
                (transferResult.later ? tr(` · ${transferResult.later.weeks}주 누적 ${signed(transferResult.later.net)}점`, ` · ${signed(transferResult.later.net)} over ${transferResult.later.weeks} weeks`) : "")
              : undefined
          }
        >
          {transfers === null
            ? none
            : transfers.ins.length === 0
              ? tr("이적 없음", "No transfers")
              : tr(`들임: ${named(transfers.ins)} / 내보냄: ${named(transfers.outs)}`, `In: ${named(transfers.ins)} / Out: ${named(transfers.outs)}`)}
          {" · "}
          {transferCost > 0 ? tr(`감점 -${transferCost}점`, `hit -${transferCost}`) : tr("감점 없음", "no hit")}
        </Row>
        <MissedRow missed={missed} />
        <Row label={tr("칩", "Chip")}>{chip ? tr(...(chips[chip] ?? [chip, chip])) : tr("사용 안 함", "None")}</Row>
      </dl>
      <Lessons title={tr("이번 주 교훈", "This week's lesson")} lines={analysis.lessons} empty={none} />
    </section>
  );
}

export function SeasonLessons({ season }: { season: SeasonAnalysis }) {
  const { tr } = useLocale();
  const none = tr("기록에 없음", "Not in the record");
  const average = (value: number | null) => (value === null ? none : tr(`주당 평균 ${value}점`, `${value} a week`));
  const { captain, bench, ins, outs, hits, net, missed } = season;
  const positions = ["", tr("골키퍼", "Goalkeeper"), tr("수비수", "Defender"), tr("미드필더", "Midfielder"), tr("공격수", "Forward")];
  const sold = outs.count < MIN_TRANSFERS ? tr("기록이 더 쌓이면 보여 줍니다", "shown once there is more record") : average(outs.perWeek);

  return (
    <section aria-label={tr("시즌 교훈", "Season lessons")} className="mt-6 border-y border-[var(--border)] py-4">
      <h2 className="text-title-lg font-semibold">{tr("시즌 교훈", "Season lessons")}</h2>
      <p className="text-meta text-[var(--muted)]">{tr(`저장된 ${season.weeks}주 기준`, `Based on ${season.weeks} saved ${season.weeks === 1 ? "week" : "weeks"}`)}</p>
      <dl className="mt-2 grid gap-x-6 md:grid-cols-2">
        <Row label={tr("주장 (주장 미출전 주 제외)", "Captain (weeks he did not play excluded)")}>
          {captain
            ? tr(`${captain.weeks}주 중 ${captain.topWeeks}주 팀 안 최고 · 평균 차이 ${captain.averageGap}점`, `Top of squad in ${captain.topWeeks} of ${weeksEn(captain.weeks)} · average gap ${captain.averageGap}`)
            : none}
        </Row>
        <Row label={tr("후보 (벤치 부스트 주 제외)", "Bench (Bench Boost weeks excluded)")}>
          {bench ? tr(`${bench.weeks}주 합계 ${bench.total}점`, `${bench.total} points over ${weeksEn(bench.weeks)}`) : none}
        </Row>
        <Row
          label={tr("이적 (이후 최대 3주, 와일드카드·프리 히트 제외)", "Transfers (next 3 weeks max, no wildcard or free hit)")}
          note={ins.count > 0 && outs.count >= MIN_TRANSFERS && !outs.samePeriod ? tr("기록된 기간이 달라 직접 비교하지 않습니다.", "The two cover different weeks, so do not compare them directly.") : undefined}
        >
          {ins.count === 0
            ? tr("확인된 이적 없음", "No transfers found")
            : (
              <>
                <span className="block">{tr(`들인 ${ins.count}명 ${average(ins.perWeek)}`, `${ins.count} bought: ${average(ins.perWeek)}`)}</span>
                <span className="block">{tr(`내보낸 선수 ${sold}`, `Sold: ${sold}`)}</span>
              </>
            )}
        </Row>
        {net && <Row label={tr("이적 누적 손익 (감점 포함)", "Transfer balance (hits included)")} note={tr(`결과가 기록된 ${net.weeks}주의 이적, 각각 최대 3주까지의 점수 기준`, `Transfers from ${net.weeks} recorded ${net.weeks === 1 ? "week" : "weeks"}, each followed for up to 3 weeks`)}>{tr(`${net.total > 0 ? "+" : ""}${net.total}점`, `${net.total > 0 ? "+" : ""}${net.total} pts`)}</Row>}
        {missed && (
          <Row label={tr("자주 놓친 포지션", "Position you miss most")} note={tr("추정 가격으로 고른 후보 기준입니다.", "Based on candidates picked with estimated prices.")}>
            {tr(`${positions[missed.type]} · ${missed.of}주 중 ${missed.weeks}주`, `${positions[missed.type]} · ${missed.weeks} of ${weeksEn(missed.of)}`)}
          </Row>
        )}
        <Row label={tr("감점", "Hits")}>{tr(`${hits.weeks}주 합계 ${hits.total}점`, `${hits.total} points over ${weeksEn(hits.weeks)}`)}</Row>
      </dl>
      <Lessons
        title={tr("교훈", "Lessons")}
        lines={season.lessons}
        empty={season.enough ? tr("뚜렷하게 바꿀 점은 보이지 않습니다.", "Nothing stands out to change.") : tr("아직 자료가 적음", "Not enough data yet")}
      />
    </section>
  );
}
