import { NextRequest, NextResponse } from "next/server";
import { getLeagueRankChangePayload } from "@/lib/rank-change-aggregator";
import { parseLeagueId } from "@/lib/request-params";
import { fplFailureResponse } from "@/lib/fpl-failure";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(request: NextRequest) {
  const league = parseLeagueId(request.nextUrl.searchParams.get("leagueId"));
  if ("error" in league) {
    return NextResponse.json({ error: league.error }, { status: 400 });
  }

  try {
    const payload = await getLeagueRankChangePayload({ leagueId: league.leagueId });

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "no-store"
      }
    });
  } catch (error) {
    return fplFailureResponse("league-rank-change", error);
  }
}
