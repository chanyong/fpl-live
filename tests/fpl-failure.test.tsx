import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PointsBreakdown } from "@/components/points-breakdown";
import { FplRequestError } from "@/lib/fpl-client";
import { classifyFplFailure, fplFailureResponse } from "@/lib/fpl-failure";

afterEach(() => vi.restoreAllMocks());

describe("fplFailureResponse", () => {
  it("maps FPL 503 to an updating notice without the FPL path", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = new FplRequestError("FPL request failed: /leagues-classic/1/standings/ (503)", 503, true, null);
    const response = fplFailureResponse("test", error);
    const body = JSON.stringify(await response.json());

    expect(response.status).toBe(503);
    expect(body).toContain("updating");
    expect(body).not.toContain("FPL request failed");
    expect(body).not.toContain("/leagues-classic");
  });

  it("classifies other failures without leaking text", () => {
    expect(classifyFplFailure(new FplRequestError("x", 404, false, null))).toBe("not_found");
    expect(classifyFplFailure(new Error("FPL request timed out after 10000ms: /x"))).toBe("timeout");
    expect(classifyFplFailure(new Error("boom"))).toBe("failed");
  });
});

describe("screen on FPL 503", () => {
  it("shows the preparing notice and never the raw error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "The gameweek is being prepared.", code: "updating" }), { status: 503 })
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <PointsBreakdown elementId={1} gw={3} />
      </QueryClientProvider>
    );

    expect(await screen.findByText(/게임위크를 준비하고 있습니다/)).toBeTruthy();
    expect(container.textContent).not.toContain("FPL request failed");
  });
});
