"use client";

import type { ReactNode } from "react";
import { StepHeading } from "@/components/journal-pitch";
import { useLocale } from "@/components/locale-provider";
import { MIN_TRANSFERS, type Line, type SeasonAnalysis, type WeekAnalysis } from "@/lib/journal/lessons";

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

export function WeekLessons({ analysis, benchPoints, transferCost, chip }: { analysis: WeekAnalysis; benchPoints: number; transferCost: number; chip: string | null }) {
  const { tr } = useLocale();
  const none = tr("기록에 없음", "Not in the record");
  const named = (items: Array<{ name: string; points: number | null }>) =>
    items.map((item) => `${item.name} ${item.points === null ? none : tr(`${item.points}점`, `${item.points} pts`)}`).join(", ");
  const { vsAverage, captain, autoSubs, best, transfers } = analysis;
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
        <Row label={tr("이적과 감점", "Transfers and hit")}>
          {transfers === null
            ? none
            : transfers.ins.length === 0
              ? tr("이적 없음", "No transfers")
              : tr(`들임: ${named(transfers.ins)} / 내보냄: ${named(transfers.outs)}`, `In: ${named(transfers.ins)} / Out: ${named(transfers.outs)}`)}
          {" · "}
          {transferCost > 0 ? tr(`감점 -${transferCost}점`, `hit -${transferCost}`) : tr("감점 없음", "no hit")}
        </Row>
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
  const { captain, bench, ins, outs, hits } = season;
  const sold = outs.count < MIN_TRANSFERS ? tr("기록이 더 쌓이면 보여 줍니다", "shown once there is more record") : average(outs.perWeek);

  return (
    <section aria-label={tr("시즌 교훈", "Season lessons")} className="mt-6 border-y border-[var(--border)] py-4">
      <h2 className="text-title-lg font-semibold">{tr("시즌 교훈", "Season lessons")}</h2>
      <p className="text-meta text-[var(--muted)]">{tr(`저장된 ${season.weeks}주 기준`, `Based on ${season.weeks} saved weeks`)}</p>
      <dl className="mt-2 grid gap-x-6 md:grid-cols-2">
        <Row label={tr("주장 (주장 미출전 주 제외)", "Captain (weeks he did not play excluded)")}>
          {captain
            ? tr(`${captain.weeks}주 중 ${captain.topWeeks}주 팀 안 최고 · 평균 차이 ${captain.averageGap}점`, `Top of squad in ${captain.topWeeks} of ${captain.weeks} weeks · average gap ${captain.averageGap}`)
            : none}
        </Row>
        <Row label={tr("후보 (벤치 부스트 주 제외)", "Bench (Bench Boost weeks excluded)")}>
          {bench ? tr(`${bench.weeks}주 합계 ${bench.total}점`, `${bench.total} points over ${bench.weeks} weeks`) : none}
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
        <Row label={tr("감점", "Hits")}>{tr(`${hits.weeks}주 합계 ${hits.total}점`, `${hits.total} points over ${hits.weeks} weeks`)}</Row>
      </dl>
      <Lessons
        title={tr("교훈", "Lessons")}
        lines={season.lessons}
        empty={season.enough ? tr("뚜렷하게 바꿀 점은 보이지 않습니다.", "Nothing stands out to change.") : tr("아직 자료가 적음", "Not enough data yet")}
      />
    </section>
  );
}
