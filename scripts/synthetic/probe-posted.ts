// Compare each scheduled model cost with the next payload, without uploading.
import { stagingTotalCents } from "@tokenburnmarket/core/staging";
import { readDaemonState } from "./daemon.ts";
import { readSyntheticDevice } from "./device.ts";
import { generateScheduledDays } from "./generator.ts";
import { readSendState } from "./send-state.ts";
import { stagingPlan } from "./staging.ts";

const device = readSyntheticDevice()!;
const schedule = stagingPlan();
const saved = readSendState();
const state = readDaemonState();
const now = new Date(process.env.PROBE_NOW ?? "2027-02-15T06:07:00Z");
const rows = generateScheduledDays({
  deviceId: device.deviceId,
  now,
  schedule,
  previous: saved.days,
  skipThrough: saved.skipThrough,
  lastSyncDay: state?.lastSyncDay,
  jitter: Number(process.env.PROBE_JITTER ?? state?.jitter ?? 0.12),
});

const probes = process.argv.length > 2 ? process.argv.slice(2) : new Set(rows.map((row) => row.day));
for (const day of probes) {
  const entry = schedule.find((r) => r.day === day);
  const payload = rows.filter((r) => r.day === day);
  if (!entry || !payload.length) {
    console.log(day, "held back");
    continue;
  }
  const actual = new Map(payload.map((r) => [r.model, Math.round(r.costUsd * 100)]));
  const total = payload.reduce((sum, r) => sum + Math.round(r.costUsd * 100), 0);
  const source = saved.days.some((r) => r.day === day) ? "replay" : "new";
  console.log(day, source, "file $" + (stagingTotalCents(entry) / 100).toFixed(2), "payload $" + (total / 100).toFixed(2));
  for (const [model, cents] of Object.entries(entry.modelCents)) {
    if (actual.get(model) !== cents) console.log(" ", model, "scheduled cents", cents, "payload cents", actual.get(model));
  }
}
