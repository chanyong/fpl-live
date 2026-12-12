import { NextResponse } from "next/server";
import { FplRequestError } from "@/lib/fpl-client";

/** Why a request to FPL failed, in terms the screen can explain. Never carries FPL paths or status text. */
export type FplFailureCode = "updating" | "not_found" | "timeout" | "failed";

export function classifyFplFailure(error: unknown): FplFailureCode {
  if (error instanceof FplRequestError) {
    if (error.status === 503) return "updating";
    if (error.status === 404) return "not_found";
    return "failed";
  }

  const message = error instanceof Error ? error.message : "";
  if (/timed out/i.test(message)) return "timeout";
  if (/\(503\)/.test(message)) return "updating";
  if (/\(404\)/.test(message)) return "not_found";
  return "failed";
}

const STATUS: Record<FplFailureCode, number> = { updating: 503, not_found: 404, timeout: 504, failed: 500 };
const SAFE_TEXT: Record<FplFailureCode, string> = {
  updating: "The gameweek is being prepared.",
  not_found: "Data not found.",
  timeout: "The data source is slow to respond.",
  failed: "Could not load data."
};

/** JSON error response for an API route. The details go to the server log only. */
export function fplFailureResponse(tag: string, error: unknown) {
  const code = classifyFplFailure(error);
  console.error(`[${tag}]`, error);
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (code === "updating") headers["Retry-After"] = "60";
  return NextResponse.json({ error: SAFE_TEXT[code], code }, { status: STATUS[code], headers });
}
