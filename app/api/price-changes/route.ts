import { NextResponse } from "next/server";
import { getPriceChangeData } from "@/lib/player-stats";
import { fplFailureResponse } from "@/lib/fpl-failure";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  try {
    const data = await getPriceChangeData();

    return NextResponse.json(
      data,
      { headers: { "Cache-Control": "public, max-age=30, s-maxage=60" } }
    );
  } catch (error) {
    return fplFailureResponse("price-changes", error);
  }
}
