import { SYNC_WINDOW_MS, inSyncWindow, nextSyncSlot, syncSlotStart } from "@tokenburnmarket/core";
import { shiftDay, utcDay } from "./generator.ts";

/**
 * A Sync slot opens on the hour, at 00:00, 06:00, 12:00 and 18:00 UTC, and
 * stays open for `SYNC_WINDOW_MS`. The offset is the daemon's own habit: it
 * waits seven minutes into a slot before it acts, so a restart inside a slot
 * that has already opened still has time to send.
 */
export const SLOT_OFFSET_MS = 7 * 60_000;

/**
 * True when the daemon may send right now: inside the server's automatic Sync
 * window and past the daemon's own offset. The hour is the server's rule, the
 * minute is the daemon's habit, and the offset has to fit inside the window.
 */
export function inSyncSlot(now: Date): boolean {
  if (!inSyncWindow(now)) return false;
  const into = now.getTime() - syncSlotStart(now).getTime();
  return into >= SLOT_OFFSET_MS && into < SYNC_WINDOW_MS;
}

/** Next scheduled wake-up in epoch milliseconds, including across UTC midnight. */
export function nextWakeAt(now: Date): number {
  const wake = syncSlotStart(now).getTime() + SLOT_OFFSET_MS;
  return wake > now.getTime() ? wake : nextSyncSlot(now).getTime() + SLOT_OFFSET_MS;
}

/**
 * Whether a tick is due to send: inside a Sync window, and not already sent for
 * the newest day this feed would post.
 *
 * A window carries days ending today, so the newest day a post carries is today
 * at every slot. 00:07 posts a stub of today, and 06:07, 12:07 and 18:07
 * re-derive the same window to let today grow. Anything in `lastSyncDay` behind
 * today is therefore a day that has not been re-posted, and the next slot is due.
 *
 * With nothing sent yet, a restart inside an open window sends at once, but a
 * tick that already sent does not look due again before the window closes:
 * past the offset there is no room for another post.
 */
export function tickDue(lastSyncDay: string | null, now: Date): boolean {
  if (!inSyncSlot(now)) return false;
  if (lastSyncDay === null) return now.getTime() - syncSlotStart(now).getTime() < SLOT_OFFSET_MS + 1_000;
  return lastSyncDay < utcDay(now);
}
