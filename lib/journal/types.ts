import { z } from "zod";
import { passwordTooLong } from "@/lib/journal/password";

const newPassword = z.string().min(8).refine((value) => !passwordTooLong(value));

export const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: newPassword,
  teamId: z.coerce.number().int().positive().max(100_000_000)
});

export const teamChangeSchema = z.object({
  teamId: z.coerce.number().int().positive().max(100_000_000)
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(72)
});

export const emailSchema = z.object({ email: z.string().trim().toLowerCase().email().max(254) });

export const resetPasswordSchema = z.object({
  accessToken: z.string().min(20).max(4000),
  password: newPassword
});

const text = z.string().max(4000);
export const notesSchema = z.object({
  gw: z.coerce.number().int().min(1).max(38),
  review: text.optional(),
  good: text.optional(),
  bad: text.optional(),
  plan: text.optional(),
  principles: text.optional()
});
/** A save may carry only some columns; the store updates just those. */
export type JournalNotesPatch = z.infer<typeof notesSchema>;
export type JournalNotes = Required<JournalNotesPatch>;

export type JournalUser = { id: string; email: string };

/** Days a member must wait after changing the registered team before changing it again (issue #47). */
export const TEAM_CHANGE_COOLDOWN_DAYS = 30;

/** nextChangeAt (ISO) only comes with too_soon. "error" means the database call itself failed. */
export type ChangeTeamResult =
  | { code: "ok" }
  | { code: "same_team" }
  | { code: "team_taken" }
  | { code: "too_soon"; nextChangeAt: string }
  | { code: "error" };

export type JournalProfile = { teamId: number; teamChangedAt: string | null };

/** Storage seam. The Supabase implementation and the test fake both satisfy it. */
export interface JournalStore {
  /** existing=true when the email already has an account (Supabase returns a fake user with no identities). */
  /** redirectTo is where the confirmation mail link returns to (Supabase redirect allow list). */
  signUp(email: string, password: string, redirectTo?: string): Promise<{ user: JournalUser; existing: boolean } | { error: string }>;
  signOut(accessToken: string): Promise<void>;
  /** code is GoTrue's error_code (e.g. email_not_confirmed); GoTrue only reports it after the password was right. */
  signIn(email: string, password: string): Promise<{ accessToken: string; user: JournalUser } | { error: string; code?: string }>;
  /** Sends a recovery mail. Resolves the same way for unknown emails; callers must not expose the outcome. */
  requestPasswordReset(email: string, redirectTo: string): Promise<void>;
  /** Re-sends the signup confirmation mail. Same silent behaviour as requestPasswordReset. */
  resendConfirmation(email: string, redirectTo: string): Promise<void>;
  /** Sets a new password using the recovery access token from the mail link. */
  updatePassword(accessToken: string, password: string): Promise<"ok" | "invalid_token" | "error">;
  deleteUser(userId: string): Promise<void>;
  teamTaken(teamId: number): Promise<boolean>;
  getUser(accessToken: string): Promise<JournalUser | null>;
  /** team_taken only for the unique team constraint; other failures are 'error' and must not delete the account. */
  createProfile(userId: string, teamId: number): Promise<"ok" | "team_taken" | "error">;
  getProfile(userId: string): Promise<JournalProfile | null>;
  /**
   * Atomic team change (database function journal_change_team): same-team and cooldown checks, the new team number,
   * and removal of the member's auto-saved snapshots (hand-written notes stay). Creates the profile when it is missing.
   */
  changeTeam(userId: string, teamId: number, cooldownDays: number): Promise<ChangeTeamResult>;
  listProfiles(): Promise<Array<{ userId: string; teamId: number }>>;
  listSnapshots(userId: string, accessToken: string): Promise<Array<{ gw: number; snapshot: unknown }>>;
  savedGws(userId: string): Promise<number[]>;
  /** Server-side read of a member's saved snapshots (service key). Used only by the detail backfill. */
  /** Squad ids of each saved week; reads only those parts of the snapshot. Service role. */
  squadsOf(userId: string): Promise<Array<{ gw: number; starters: number[] | null; bench: number[] | null; chip?: string | null; scores?: Record<string, number> | null }>>;
  snapshotsOf(userId: string): Promise<Array<{ gw: number; snapshot: unknown }>>;
  /**
   * Market backfill only: updates an existing row and never creates one. The row must still look as it was read
   * (same total points, same form weeks in `market` or no `market`); false means it was gone or had changed.
   */
  updateSnapshot(userId: string, gw: number, snapshot: unknown, expected: { totalPoints: number | null; hotWeeks: number | null }): Promise<boolean>;
  /** keepSavedAt: leave the row's saved_at as it was (backfill only; a normal save stamps the time). */
  saveSnapshot(userId: string, gw: number, snapshot: unknown, options?: { keepSavedAt?: boolean }): Promise<void>;
  listNotes(userId: string, accessToken: string): Promise<JournalNotes[]>;
  saveNotes(userId: string, accessToken: string, notes: JournalNotesPatch): Promise<void>;
}
