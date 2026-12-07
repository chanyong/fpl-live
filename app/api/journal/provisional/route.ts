import { NextRequest, NextResponse } from "next/server";
import { getEntryPicks, getEventLive } from "@/lib/fpl-client";
import { toScoringContext } from "@/lib/league-aggregator";
import { buildProvisionalWeek, pickProvisional, type ProvisionalWeek } from "@/lib/journal/provisional";
import { currentMember, requireStore } from "@/lib/journal/session";
import { getBase } from "@/lib/public-data";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** Per team and gameweek, 60 seconds: reloading the journal never costs more than two FPL calls a minute per member. */
const TTL_MS = 60_000;
const MAX_ENTRIES = 200;
const cache = new Map<string, { at: number; week: ProvisionalWeek }>();

/**
 * The signed-in member's own provisional week (issue #89): the current gameweek while FPL has not finished it.
 * The team comes from the member's profile, never from the request, so nobody can read another team through it.
 * Nothing is stored; the journal row is still written only by the snapshot job after FPL marks the week finished.
 */
export async function GET(request: NextRequest) {
  const store = requireStore();
  if (!store) return NextResponse.json({ error: "not_configured" }, { status: 503, headers: NO_STORE });
  const member = await currentMember(request, store).catch(() => null);
  if (!member) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });

  try {
    const profile = await store.getProfile(member.user.id);
    if (!profile) return NextResponse.json({ provisional: null }, { headers: NO_STORE });
    const base = await getBase();
    if (!base) return NextResponse.json({ provisional: null }, { headers: NO_STORE });
    const target = pickProvisional(base.bootstrap.events, base.fixtures);
    if (!target) return NextResponse.json({ provisional: null }, { headers: NO_STORE });
    // A week that is already saved is shown as the saved journal card, not as a provisional one.
    if ((await store.savedGws(member.user.id)).includes(target.gw)) return NextResponse.json({ provisional: null }, { headers: NO_STORE });

    const key = `${profile.teamId}:${target.gw}:${target.state}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return NextResponse.json({ provisional: hit.week }, { headers: NO_STORE });

    const [picks, live] = await Promise.all([getEntryPicks(profile.teamId, target.gw), getEventLive(target.gw)]);
    const fixtures = base.fixtures.filter((fixture) => fixture.event === target.gw);
    const context = toScoringContext({
      elements: base.bootstrap.elements.map((element) => ({
        id: element.id,
        webName: element.web_name,
        teamId: element.team,
        elementType: element.element_type,
        photo: element.photo
      })),
      teams: base.bootstrap.teams.map((team) => ({ id: team.id, name: team.name, shortName: team.short_name, code: team.code })),
      liveElements: live.elements,
      fixtures
    });
    const week = buildProvisionalWeek({ gw: target.gw, state: target.state, fixturesTotal: target.total, fixturesEnded: target.ended, picks, context });
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
    cache.set(key, { at: Date.now(), week });
    return NextResponse.json({ provisional: week }, { headers: NO_STORE });
  } catch (error) {
    // A missing provisional card must never break the journal itself.
    console.error("journal: provisional failed", error instanceof Error ? error.message : "unknown");
    return NextResponse.json({ provisional: null }, { headers: NO_STORE });
  }
}
