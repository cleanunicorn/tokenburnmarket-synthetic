/**
 * Probe: what does the next Sync actually post, and does it survive the
 * server's own checks?
 *
 * Replays the daemon's generation (live device, live sent.json, the approved
 * schedule) and reports per day: posted cost against the approved figure,
 * receipts against the 50K per-row cap, tokens, and the cost per million
 * processed tokens.
 *
 *   node --import ./resolve-hooks.mjs probe-six-k.ts [YYYY-MM-DD]
 *
 * TBM_STATE_DIR points at a scratch copy of the state to try a reset.
 */
import { stagingTotalCents } from "@tokenburnmarket/core/staging";

import { generateScheduledDays } from "./generator.ts";
import { readSyntheticDevice, STATE_DIR } from "./device.ts";
import { readSendState } from "./send-state.ts";
import { checkEnvelope, readDaemonState } from "./daemon.ts";
import { stagingPlan } from "./staging.ts";

const schedule = stagingPlan();
const targets = new Map(schedule.map((entry) => [entry.day, stagingTotalCents(entry) / 100]));
const state = readDaemonState();
const device = readSyntheticDevice()!;
const sendState = readSendState();

const day = process.argv[2] ?? "2026-12-17";
const now = new Date(`${day}T00:07:00.000Z`);

const days = generateScheduledDays({
  deviceId: device.deviceId,
  now,
  schedule,
  lastSyncDay: state?.lastSyncDay,
  jitter: state?.jitter,
  previous: sendState.days,
  skipThrough: sendState.skipThrough,
});

const byDay = new Map<string, typeof days>();
for (const row of days) byDay.set(row.day, [...(byDay.get(row.day) ?? []), row]);

console.log(`now          ${now.toISOString()}  (day ${day})`);
console.log(`state dir    ${STATE_DIR}`);
console.log(`previous     ${sendState.days.length} saved rows, skipThrough ${sendState.skipThrough ?? "none"}`);
console.log(`payload days ${[...byDay.keys()].join(" ") || "(none)"}`);
console.log();

const money = (n: number, width = 9) => `$${n.toFixed(2).padStart(width)}`;

for (const [d, rows] of byDay) {
  const target = targets.get(d);
  const total = rows.reduce((sum, r) => sum + r.costUsd, 0);
  const receipts = rows.reduce((sum, r) => sum + r.receipts.length, 0);
  const drift = target === undefined ? "" : `   approved ${money(target)}  drift ${(total - target >= 0 ? "+" : "") + (total - target).toFixed(2)}`;
  console.log(`${d}  ${rows.length} rows  ${money(total)}  ${String(receipts).padStart(6)} receipts${drift}`);
  for (const r of rows) {
    const produced = r.outputTokens + r.reasoningTokens;
    const processed = r.inputTokens + r.cachedInputTokens + r.cacheWriteTokens + r.outputTokens + r.reasoningTokens;
    const perM = (r.costUsd / processed) * 1e6;
    const verdict = checkEnvelope(r, now);
    console.log(
      `  ${r.model.padEnd(20)} ${money(r.costUsd)}  ${String(r.receipts.length).padStart(5)} rcpt` +
        `${(r.receipts.length > 50_000 ? " OVER CAP" : "").padEnd(9)}  ` +
        `${(processed / 1e6).toFixed(0).padStart(4)}M tokens  ` +
        `$${perM.toFixed(0).padStart(4)}/M  ` +
        `${String(Math.round(produced / Math.max(1, r.receipts.length))).padStart(5)} out/turn  ` +
        `${verdict.ok ? "verified" : `HOLDS: ${verdict.problems.join("; ")}`}`,
    );
  }
  console.log();
}