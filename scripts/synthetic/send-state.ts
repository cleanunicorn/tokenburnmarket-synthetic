/*
  What this Device already uploaded, so the growing days can be merged instead
  of replaced.

  The Collector keeps its watermark in the CLI config; this script keeps a tiny
  JSON file of the last payload's days beside the Device identity. It is a
  convenience, not authority: the server is the authority, and a state file
  that goes missing only costs a day's growth memory, never a refusal.
*/
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SyncDay } from "@tokenburnmarket/core";
import { STATE_DIR } from "./device.ts";

const SEND_STATE_PATH = join(STATE_DIR, "sent.json");

export interface SendState {
  /** UTC day the rows were last derived for, so a stale file is ignored. */
  derivedOn: string;
  days: SyncDay[];
}

export function readSendState(): SyncDay[] {
  try {
    const parsed = JSON.parse(readFileSync(SEND_STATE_PATH, "utf8")) as Partial<SendState>;
    if (!Array.isArray(parsed.days)) return [];
    return parsed.days;
  } catch {
    return [];
  }
}

export function writeSendState(derivedOn: string, days: readonly SyncDay[]): void {
  try {
    mkdirSync(dirname(SEND_STATE_PATH), { recursive: true, mode: 0o700 });
    writeFileSync(SEND_STATE_PATH, `${JSON.stringify({ derivedOn, days }, null, 1)}\n`, { mode: 0o600 });
  } catch {
    // A state file that will not write is not worth failing a Sync over.
  }
}