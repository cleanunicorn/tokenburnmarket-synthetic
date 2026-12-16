import { nextSyncSlot, syncSlotStart } from "@tokenburnmarket/core";

export const SLOT_OFFSET_MS = 7 * 60_000;

/** Next scheduled wake-up in epoch milliseconds, including across UTC midnight. */
export function nextWakeAt(now: Date): number {
  const wake = syncSlotStart(now).getTime() + SLOT_OFFSET_MS;
  return wake > now.getTime() ? wake : nextSyncSlot(now).getTime() + SLOT_OFFSET_MS;
}
