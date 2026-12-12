"use client";

import { ApiError } from "@/lib/api-error";
import { useLocale } from "@/components/locale-provider";

/**
 * Error box for screens that read our /api routes. When FPL is updating (503, right after a gameweek
 * closes) it says so in plain words instead of showing an error; raw FPL text never reaches the screen.
 */
export function FetchErrorNotice({
  error,
  fallback,
  className = "p-6"
}: {
  error: unknown;
  fallback: string;
  className?: string;
}) {
  const { tr } = useLocale();
  const code = error instanceof ApiError ? error.code : null;

  if (code === "updating") {
    return (
      <div
        role="status"
        className={`rounded-md border border-[var(--border)] bg-[var(--surface)] text-[var(--text)] ${className}`}
      >
        {tr(
          "이번 주 게임위크를 준비하고 있습니다. 잠시 뒤 다시 열어 주세요.",
          "We are getting this week's gameweek ready. Please open this page again in a little while."
        )}
      </div>
    );
  }

  const text =
    code === "not_found"
      ? tr("요청한 데이터를 찾지 못했습니다.", "We could not find the requested data.")
      : code === "timeout"
        ? tr("FPL 응답이 느립니다. 잠시 뒤 다시 시도해 주세요.", "FPL is slow to respond. Please try again shortly.")
        : fallback;

  return (
    <div role="alert" className={`rounded-md border border-red-200 bg-red-50 text-[var(--danger)] ${className}`}>
      {text}
    </div>
  );
}
