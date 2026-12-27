"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useLocale } from "@/components/locale-provider";
import {
  STATUS_STYLE,
  SortHeader,
  fetchPriceChanges,
  priceStatusLabels,
  signed,
  useSort
} from "@/components/price-changes-section";
import { daysUntilUnlock } from "@/lib/price-changes";
import { formatMoney } from "@/lib/season-summary";
import { buildSquadPriceRows, sortSquadPriceRows, type SquadPriceRow, type SquadPriceSortKey } from "@/lib/squad-price";
import type { SquadPlayer } from "@/lib/squad-types";

const pad = (value: number) => String(value).padStart(2, "0");

/** "12/28 09:00" on the viewer's own clock. */
function shortTime(value: string | number) {
  const date = new Date(value);
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Direction is carried by the sign and the arrow; the colour only repeats it. */
function Progress({ value }: { value: number | null }) {
  if (value === null) {
    return <span className="text-[var(--muted)]">-</span>;
  }

  const rising = value > 0;
  return (
    <>
      <span className="whitespace-nowrap font-semibold tabular-nums">
        <span aria-hidden="true" className={rising ? "text-[var(--accent)]" : value < 0 ? "text-[var(--danger)]" : ""}>
          {rising ? "▲ " : value < 0 ? "▼ " : ""}
        </span>
        {signed(value)}
      </span>
      <span aria-hidden="true" className="mt-0.5 block h-1.5 w-full max-w-[9rem] overflow-hidden rounded-sm bg-[var(--surface-strong)]">
        <span
          data-testid="price-bar"
          className={`block h-full ${rising ? "bg-[var(--accent)]" : "bg-[var(--danger)]"}`}
          style={{ width: `${Math.min(100, Math.abs(value))}%` }}
        />
      </span>
    </>
  );
}

function Timing({ row, updates }: { row: SquadPriceRow; updates: string[] }) {
  const { tr } = useLocale();
  const { window, direction, status } = row.timing;
  const muted = "text-caption text-[var(--muted)]";

  if (window === "locked" && row.lockedUntil) {
    const days = daysUntilUnlock(row.lockedUntil);
    return <span className={muted}>{tr(`${days}일 후 잠금 해제`, `Unlocks in ${days} days`)}</span>;
  }
  if (window === "calibrating") {
    return <span className={muted}>{tr("보정 중", "Calibrating")}</span>;
  }
  if (window === "later") {
    return <span className={muted}>{tr("2일 넘음", "Over 2 days")}</span>;
  }
  if (window !== "next" && window !== "after") {
    return <span className={muted}>{tr("자료 없음", "No data")}</span>;
  }

  const style = STATUS_STYLE[status ?? (direction === "drop" ? "likely-drop" : "likely-rise")];
  const label = status
    ? priceStatusLabels(tr)[status]
    : direction === "drop"
      ? tr("하락 예상", "Drop expected")
      : tr("상승 예상", "Rise expected");
  const at = updates[window === "next" ? 0 : 1];

  return (
    <>
      <span className={`inline-block rounded-md px-1.5 py-0.5 text-caption font-semibold ${style}`}>{label}</span>
      <span className={`mt-0.5 block ${muted}`}>
        <span className="whitespace-nowrap">{window === "next" ? tr("다음 변동", "Next update") : tr("그다음 변동", "Update after")}</span>
        {at ? <span className="block whitespace-nowrap tabular-nums">{shortTime(at)}</span> : null}
      </span>
    </>
  );
}

/** Price watch for the fifteen players of one squad (issue #105). */
export function SquadPriceTable({ squad }: { squad: SquadPlayer[] }) {
  const { tr } = useLocale();
  const { sort, toggle } = useSort<SquadPriceSortKey>();
  const fallback = tr("가격 예상 자료를 불러오지 못했습니다.", "Could not load price predictions.");
  // Same query and server route as /price-changes; no new call to FPL of its own.
  const query = useQuery({ queryKey: ["price-changes"], queryFn: () => fetchPriceChanges(fallback), staleTime: 60_000 });

  if (squad.length === 0) {
    return null;
  }

  const data = Array.isArray(query.data?.players) ? query.data : null;
  const updates = data?.upcomingUpdates ?? (data?.nextUpdate ? [data.nextUpdate] : []);
  const rows = data ? sortSquadPriceRows(buildSquadPriceRows(squad, data.players), sort) : [];
  const header = (key: SquadPriceSortKey, ko: string, en: string) => (
    <SortHeader label={tr(ko, en)} active={sort?.key === key} dir={sort?.dir ?? "desc"} onSort={() => toggle(key)} />
  );
  const th = "px-1 py-1.5 align-bottom";
  const td = "border-t border-[var(--border)] px-1 py-1.5 align-top";

  return (
    <section aria-labelledby="squad-prices-title" className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-2 sm:p-3">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="squad-prices-title" className="text-body-lg font-semibold">
          {tr("내 스쿼드 가격 변동 예상", "Price changes expected in this squad")}
        </h2>
        <Link href="/price-changes" className="text-meta font-semibold text-[var(--accent)] underline underline-offset-4">
          {tr("전체 선수 가격 변동", "All players' price changes")}
        </Link>
      </div>

      {data ? (
        <>
          <p className="mb-1 text-caption text-[var(--muted)]">
            {tr(
              "FPL 공식 자료의 예상치이며 실제와 다를 수 있습니다.",
              "These are projections from FPL's official data and may not happen."
            )}
            {data.fetchedAt ? (
              <span className="ml-1 whitespace-nowrap tabular-nums">
                {tr(`자료 기준 ${shortTime(data.fetchedAt)}`, `Data as of ${shortTime(data.fetchedAt)}`)}
              </span>
            ) : null}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full border-separate border-spacing-0 text-left text-meta">
              <thead className="text-caption text-[var(--muted)]">
                <tr>
                  <th scope="col" className="py-1.5 pr-1 align-bottom font-semibold">{tr("선수", "Player")}</th>
                  <th scope="col" className={th}>
                    <span className="flex flex-col items-start">
                      {header("cost", "현재가", "Price")}
                      {header("purchase", "구매가(추정)", "Bought (est.)")}
                    </span>
                  </th>
                  <th scope="col" className={th}>
                    <span className="flex flex-col items-start">
                      {header("progress", "진행률", "Progress")}
                      {header("hourly", "시간당(약)", "Per hour (approx.)")}
                    </span>
                  </th>
                  <th scope="col" className={th}>{header("timing", "예상 시점", "When")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.elementId}>
                    <th scope="row" className="border-t border-[var(--border)] py-1.5 pr-1 text-left align-top font-semibold">
                      <span className="block [overflow-wrap:anywhere]">{row.webName}</span>
                      <span className="block whitespace-nowrap text-caption font-normal text-[var(--muted)]">
                        {row.teamShortName} · {row.position}
                      </span>
                    </th>
                    <td className={`${td} whitespace-nowrap tabular-nums`}>
                      <span className="block">{formatMoney(row.cost)}</span>
                      <span className="block text-caption text-[var(--muted)]">
                        {tr("구매 ", "Paid ")}
                        {formatMoney(row.purchaseCost)}
                      </span>
                    </td>
                    <td className={`${td} w-[30%]`}>
                      <Progress value={row.progress} />
                      <span className="mt-0.5 block whitespace-nowrap text-caption tabular-nums text-[var(--muted)]">
                        {row.hourly === null ? "-" : tr(`약 ${signedHourly(row.hourly)}/시`, `≈ ${signedHourly(row.hourly)}/h`)}
                      </span>
                    </td>
                    <td className={td}>
                      <Timing row={row} updates={updates} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-caption leading-relaxed text-[var(--muted)]">
            {tr(
              "구매가는 FPL에 로그인해야 볼 수 있어 공개 이적 기록(기록이 없으면 처음 팀을 만든 때의 가격)으로 추정합니다. 시간당 진행은 FPL의 다음 두 번 예상치 차이를 24시간으로 나눈 대략의 값(%p)입니다.",
              "The price paid is only shown after logging in to FPL, so it is estimated from public transfer records (or the price when the squad was first built). Per hour is the difference between FPL's next two projections divided by 24 (percentage points)."
            )}
          </p>
        </>
      ) : query.isLoading ? (
        <p role="status" className="py-4 text-center text-body text-[var(--muted)]">
          {tr("가격 예상 자료를 불러오는 중…", "Loading price predictions…")}
        </p>
      ) : (
        // A side section: a quiet status, not an alert that would interrupt the squad screen.
        <div role="status" className="py-3 text-body text-[var(--muted)]">
          {fallback}
          <button type="button" onClick={() => void query.refetch()} className="ml-2 font-semibold text-[var(--accent)] underline underline-offset-4">
            {tr("다시 시도", "Retry")}
          </button>
        </div>
      )}
    </section>
  );
}

function signedHourly(value: number) {
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%p`;
}
