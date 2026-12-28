import type { Lesson, Piece } from "@/lib/journal/lessons";

export const flat = (pieces: Piece[]) => pieces.map((piece) => (typeof piece === "string" ? piece : `${piece.pre ?? ""}${piece.name}${piece.post ?? ""}`)).join("");

/** Everything a lesson says, one language, as one line. */
export const said = (lesson: Lesson, lang: "ko" | "en" = "ko") =>
  [lesson.title[lang], lesson.value?.[lang], lesson.detail && flat(lesson.detail[lang]), ...lesson.marks.map((mark) => `[${mark[lang]}]`), lesson.action?.[lang]].filter(Boolean).join(" | ");
