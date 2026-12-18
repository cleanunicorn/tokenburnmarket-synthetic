// Throwaway: does the day the daemon posts equal the day the schedule file says?
// Runs the real `generateSyncDays` path (shape, scaling, merge with whatever an
// earlier tick uploaded, then the shrink-to-target cap) for the probed days.
import { stagingTotalCents } from "@tokenburnmarket/core/staging";
import { readFileSync } from "node:fs";
import { readSyntheticDevice } from "./device.ts";
import type { SyncDay } from "@tokenburnmarket/core";
import { generateSyncDays } from "./generator.ts";

const device = readSyntheticDevice()!;
const file = new URL("./staging-costs.json", import.meta.url);
const raw = JSON.parse(readFileSync(file, "utf8")) as { day: string; modelCents: Record<string, number> }[];
const byDay = new Map(raw.map((row) => [row.day, row.modelCents]));
const now = new Date(process.env.PROBE_NOW ?? "2027-02-15T06:07:00Z");
const today = now.toISOString().slice(0, 10);
const jitter = Number(process.env.PROBE_JITTER ?? 0.12);

// The days the daemon would actually carry on the tick at `PROBE_NOW`.
const window = new Set<string>();
for (let i = 7; i >= 0; i -= 1) {
  const d = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
  window.add(d);
}

const probes = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [...window].sort();

const posted = (day: string, target: number, previous: SyncDay[]) =>
  generateSyncDays({
    deviceId: device.deviceId,
    now,
    days: 7,
    jitter,
    previous,
    targetCostPerDay: new Map([[day, target]]),
  })
    .filter((row) => row.day === day)
    .reduce((sum, row) => sum + row.costUsd, 0);

for (const day of probes) {
  const cents = byDay.get(day);
  const target = cents ? Object.values(cents).reduce((a, b) => a + b, 0) / 100 : 0;
  const inWindow = window.has(day);
  // An earlier tick's reading of the same day: the merge can only raise a row.
  const earlier: SyncDay[] = inWindow
    ? Object.entries(cents ?? {}).map(([model, c]) => ({
        day,
        provider: "claude",
        model,
        costUsd: c / 100,
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500_000,
        reasoningTokens: 0,
        receipts: [],
      }))
    : [];
  const fresh = inWindow ? posted(day, target, []) : 0;
  const repost = inWindow ? posted(day, target, earlier) : 0;
  console.log(
    day,
    inWindow ? " in-window " : " held back ",
    "file $" + target.toFixed(2).padStart(9),
    "| fresh $" + fresh.toFixed(2).padStart(9),
    "| re-post $" + repost.toFixed(2).padStart(9),
  );
}