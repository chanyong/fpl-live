import { NextRequest, NextResponse } from "next/server";
import { currentMember, isSameOrigin, requireStore } from "@/lib/journal/session";
import { notesSchema } from "@/lib/journal/types";

export const dynamic = "force-dynamic";

export async function PUT(request: NextRequest) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const store = requireStore();
  if (!store) return NextResponse.json({ error: "not_configured" }, { status: 503 });
  const member = await currentMember(request, store);
  if (!member) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = notesSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  // The four columns of the old journal are read-only now: an old open tab may still send them, but a blank never
  // erases saved text. Columns that are not sent are not written at all.
  const patch = { ...parsed.data };
  for (const key of ["good", "bad", "plan", "principles"] as const) {
    if (!patch[key]?.trim()) delete patch[key];
  }

  try {
    await store.saveNotes(member.user.id, member.token, patch);
  } catch {
    return NextResponse.json({ error: "save_failed" }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
