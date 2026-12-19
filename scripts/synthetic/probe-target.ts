/**
 * Probe: how does the generator absorb a per-day target?
 *
 * Exercises the generic daily target, separate from the daemon's per-model schedule. Sweeps
 * one day's approved figure, reporting what comes back: posted cost against the
 * figure asked for, receipts against the 50K per-row cap, tokens, cost per
 * million processed tokens, and the first row that fails `checkEnvelope`.
 *
 *   node --import ./resolve-hooks.mjs probe-target.ts [YYYY-MM-DD] [target,target,...]
 *
 * TBM_STATE_DIR points at a scratch copy of the state. A sweep wants a clean
 * one: a day this Device already uploaded floors every figure it is merged
 * with, and the merged receipts ride over the cap the fresh ones stay inside.
 */
import { readFileSync } from "node:fs";

import type { StagingDay } from "@tokenburnmarket/core/staging";
import { stagingTotalCents } from "@tokenburnmarket/core/staging";

import { generateSyncDays } from "./generator.ts";
import { readSyntheticDevice, STATE_DIR } from "./device.ts";
import { readSendState } from "./send-state.ts";
import { checkEnvelope } from "./daemon.ts";

const HISTORY_DAYS = 7;
/** A Sync runs in the window that opens at 00:00 UTC (SLOT_OFFSET_MS = 7 minutes). */
const SLOT = "00:07:00.000Z";
const MAX_RECEIPTS_PER_DAY = 50_000;

const schedule = JSON.parse(readFileSync(new URL("./staging-costs.json", import.meta.url), "utf8")) as StagingDay[];
const device = readSyntheticDevice()!;
const sendState = readSendState();

const day = process.argv[2] ?? "2026-12-17";
const sweep = (process.argv[3] ?? "1000,3365.08,6000,7000,7500,8000").split(",").map(Number);

const now = new Date(`${day}T${SLOT}`);
const approved = stagingTotalCents(schedule.find((entry) => entry.day === day)!) / 100;

console.log(`state dir    ${STATE_DIR}`);
console.log(`previous     ${sendState.days.length} saved rows, skipThrough ${sendState.skipThrough ?? "none"}`);
console.log(`approved     ${day} = $${approved.toFixed(2)}`);
console.log();
console.log("  target     posted  drift    receipts    cap   tokens   $/M  out/turn  worst row");

for (const target of sweep) {
  const scaled = new Map<string, number>();
  for (const entry of schedule) {
    // The schedule is the plan for every day; the swept figure replaces its own.
    scaled.set(entry.day, entry.day === day ? target : stagingTotalCents(entry) / 100);
  }
  const days = generateSyncDays({
    deviceId: device.deviceId,
    now,
    days: HISTORY_DAYS,
    previous: sendState.days,
    skipThrough: sendState.skipThrough,
    targetCostPerDay: scaled,
  }).filter((row) => row.day === day);

  const posted = days.reduce((sum, r) => sum + r.costUsd, 0);
  const receipts = days.reduce((sum, r) => sum + r.receipts.length, 0);
  const produced = days.reduce((sum, r) => sum + r.outputTokens + r.reasoningTokens, 0);
  const processed = days.reduce(
    (sum, r) => sum + r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens + r.outputTokens + r.reasoningTokens,
    0,
  );
  const over = days.filter((r) => r.receipts.length > MAX_RECEIPTS_PER_DAY);
  const holding = days.flatMap((r) => checkEnvelope(r, now).problems);
  console.log(
    `  ${`$${target.toFixed(2)}`.padStart(8)}  ${`$${posted.toFixed(2)}`.padStart(8)}  ` +
      `${(posted - target >= 0 ? "+" : "") + (posted - target).toFixed(2).padStart(6)}  ` +
      `${String(receipts).padStart(8)}  ${(receipts / MAX_RECEIPTS_PER_DAY).toFixed(2).padStart(4)}x  ` +
      `${(processed / 1e6).toFixed(0).padStart(5)}M  ${((posted / processed) * 1e6).toFixed(0).padStart(4)}  ` +
      `${String(Math.round(produced / Math.max(1, receipts))).padStart(8)}  ` +
      `${holding.length > 0 ? holding[0] : over.length > 0 ? `${over.length} rows over cap` : "ok"}`,
  );
}