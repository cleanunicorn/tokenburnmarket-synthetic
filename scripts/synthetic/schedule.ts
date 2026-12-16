import { SYNC_WINDOW_MS, inSyncWindow, nextSyncSlot, syncSlotStart } from "@tokenburnmarket/core";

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