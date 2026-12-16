/*
  The last successful window and the boundary between synthetic model mixes.
  The server keys rows by model. Replaying a day under new IDs would add a
  second set of rows instead of correcting the original upload.
*/
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SyncDay } from "@tokenburnmarket/core";
import { STATE_DIR } from "./device.ts";
import { isSyntheticModel } from "./generator.ts";

const SEND_STATE_PATH = join(STATE_DIR, "sent.json");

export interface SendState {
  derivedOn: string;
  days: SyncDay[];
  /** Last day already uploaded with a retired model. Keep it across window changes. */
  skipThrough?: string;
}

export function readSendState(): SendState {
  let saved: SendState;
  try {
    saved = JSON.parse(readFileSync(SEND_STATE_PATH, "utf8")) as SendState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { derivedOn: "", days: [] };
    throw error;
  }
  if (!Array.isArray(saved.days)) throw new Error(`Invalid synthetic upload state: ${SEND_STATE_PATH}`);

  // Upgrade existing state in memory. Persist the boundary with the next success.
  for (const row of saved.days) {
    if (!isSyntheticModel(row.model) && (!saved.skipThrough || row.day > saved.skipThrough)) {
      saved.skipThrough = row.day;
    }
  }
  if (saved.skipThrough) {
    const cutoff = saved.skipThrough;
    saved.days = saved.days.filter((row) => row.day > cutoff);
  }
  return saved;
}

export function writeSendState(derivedOn: string, days: readonly SyncDay[], skipThrough?: string): void {
  mkdirSync(dirname(SEND_STATE_PATH), { recursive: true, mode: 0o700 });
  const temp = `${SEND_STATE_PATH}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ derivedOn, days, skipThrough }, null, 1)}\n`, { mode: 0o600 });
  renameSync(temp, SEND_STATE_PATH);
}
