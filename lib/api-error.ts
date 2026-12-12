import type { FplFailureCode } from "@/lib/fpl-failure";

/** An error from our own /api routes; carries the failure code so the screen can word it. */
export class ApiError extends Error {
  constructor(message: string, readonly code: FplFailureCode | null) {
    super(message);
    this.name = "ApiError";
  }
}

/** Throws an ApiError for a non-ok response. The body text is never shown on screen. */
export async function throwApiError(response: Response, fallbackError: string): Promise<never> {
  const payload = (await response.json().catch(() => ({}))) as { code?: FplFailureCode };
  throw new ApiError(fallbackError, payload.code ?? null);
}
