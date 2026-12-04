/**
 * The harvest's clock (project-profile-design §2.2.2, §2.2.9). The console
 * and the design speak UTC+8; there is no deployment time-zone setting, so
 * the daily window, the dedupe date and the month all use that offset.
 */
import { createHash } from "node:crypto";

const OFFSET_MS = 8 * 60 * 60 * 1000;
/** The daily window opens at 02:00 and is 4 hours wide. */
const WINDOW_START_MINUTES = 2 * 60;
const WINDOW_MINUTES = 4 * 60;

function local(now: Date): Date {
  return new Date(now.getTime() + OFFSET_MS);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** `YYYY-MM-DD` in UTC+8: the dedupe key's date. */
export function profileHarvestDateKey(now: Date): string {
  const at = local(now);
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

/** `YYYY-MM` in UTC+8: the monthly token cap's month. */
export function profileHarvestMonthKey(now: Date): string {
  const at = local(now);
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}`;
}

/** A project's fixed minute in the 02:00–06:00 window, from a hash of its id. */
export function profileHarvestSlotMinute(projectId: number): number {
  const digest = createHash("sha256").update(`profile-harvest:${projectId}`).digest();
  return digest.readUInt32BE(0) % WINDOW_MINUTES;
}

/**
 * The project's next slot strictly after `now`: today's if it is still
 * ahead, else tomorrow's. After a run at the slot that is the next day's.
 */
export function nextProfileHarvestRunAt(projectId: number, now: Date): string {
  const at = local(now);
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - OFFSET_MS;
  const offset = (WINDOW_START_MINUTES + profileHarvestSlotMinute(projectId)) * 60 * 1000;
  const today = midnight + offset;
  return new Date(today > now.getTime() ? today : today + 24 * 60 * 60 * 1000).toISOString();
}
