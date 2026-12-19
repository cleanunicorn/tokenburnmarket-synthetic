#!/usr/bin/env node
/*
  node scripts/generate-staging-costs.mjs [options]   (from scripts/synthetic)

  Replace the unposted tail of staging-costs.json with a deterministic schedule.
  --from=YYYY-MM-DD   First day, defaulting to the day after the last upload
                      or after the schedule when no upload history exists.
  --to=YYYY-MM-DD     Inclusive end date. Default length is 60 days.
  --cents=X           Average daily budget in whole cents. Defaults to the
                      rounded schedule average. Alias: --avg-cents.
  --spike=X           Deep-work day multiplier (default 1.6).
  --jitter=X          Maximum daily deviation from the average, as a fraction
                      from 0 to 1 (default from daemon or generator).
  --out=PATH          Write to a separate file.
  --dry-run           Preview without writing.
  --print             Print JSON to stdout without writing.
  --totals            Include daily model totals in the summary.
*/
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import "../resolve-hooks.mjs";
import { DEFAULT_JITTER, shiftDay, stagingDayWeight } from "../generator.ts";

// Load the workspace TypeScript sources after registering the resolution hook.
const { UtcDaySchema } = await import("@tokenburnmarket/core");
const { StagingScheduleSchema, stagingTotalCents } = await import("@tokenburnmarket/core/staging");

const SCHEDULE = resolve(import.meta.dirname, "../staging-costs.json");
const STATE_DIR = process.env.TBM_STATE_DIR?.trim() || join(homedir(), ".config", "tokenburnmarket-synthetic");

const { values, tokens } = parseArgs({
  tokens: true,
  options: {
    from: { type: "string" },
    to: { type: "string" },
    cents: { type: "string" },
    "avg-cents": { type: "string" },
    spike: { type: "string" },
    jitter: { type: "string" },
    out: { type: "string" },
    print: { type: "boolean" },
    "dry-run": { type: "boolean" },
    totals: { type: "boolean" },
  },
});
const seen = new Set();
for (const token of tokens) {
  if (token.kind !== "option") continue;
  const name = token.name === "avg-cents" ? "cents" : token.name;
  if (seen.has(name)) throw new Error(`Duplicate option --${name}`);
  if (token.value?.trim() === "") throw new Error(`Missing value for --${name}`);
  seen.add(name);
}

function readState(file) {
  const path = join(STATE_DIR, file);
  try {
    const state = JSON.parse(readFileSync(path, "utf8"));
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error(`Invalid state in ${path}`);
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

// Manual sends update only sent.json. A daemon tick also writes it first.
function uploadState() {
  const daemon = readState("daemon.json");
  const sent = readState("sent.json");
  const dates = [];
  if (daemon?.lastSyncDay != null) dates.push(UtcDaySchema.parse(daemon.lastSyncDay));
  if (sent) {
    if (!Array.isArray(sent.days)) throw new Error("Invalid days in sent.json");
    for (const row of sent.days) dates.push(UtcDaySchema.parse(row?.day));
    if (sent.skipThrough !== undefined) dates.push(UtcDaySchema.parse(sent.skipThrough));
  }
  return { frontier: dates.sort().at(-1), jitter: daemon?.jitter };
}

// Award leftover cents to the largest fractional remainders.
function roundQuotas(total, quotas) {
  const cents = quotas.map(Math.floor);
  const remaining = total - cents.reduce((a, b) => a + b, 0);
  const order = quotas.map((q, i) => ({ i, remainder: q - Math.floor(q) }))
    .sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < remaining; i++) cents[order[i].i]++;
  return cents;
}

function allocate(total, weights, minimum = 0) {
  if (total === 0) return weights.map(() => 0);
  const sum = weights.reduce((a, b) => a + b, 0);
  const reserve = weights.some((w) => total * w / sum < minimum) ? minimum : 0;
  const available = total - reserve * weights.length;
  return roundQuotas(total, weights.map((w) => reserve + available * w / sum));
}

// Shrink every deviation by the same factor so busy and quiet days keep
// their relative ordering. Centering first preserves the requested mean.
function dailyBudgets(dates, budget, limit, spike) {
  if (limit === 0 || dates.length === 1) return dates.map(() => budget);
  const weights = dates.map((day) => stagingDayWeight(day, spike));
  const mean = weights.reduce((sum, w) => sum + w, 0) / dates.length;
  const peak = weights.reduce((max, w) => Math.max(max, Math.abs(w - mean)), 0);
  const scale = Math.min(budget / mean, limit / peak);
  const quotas = weights.map((w) => budget + (w - mean) * scale);
  return roundQuotas(budget * dates.length, quotas);
}

const days = StagingScheduleSchema.parse(JSON.parse(readFileSync(SCHEDULE, "utf8")));
const lastDay = days.at(-1).day;
const state = uploadState();
const from = UtcDaySchema.parse(values.from ?? shiftDay(state.frontier ?? lastDay, 1));
const to = UtcDaySchema.parse(values.to ?? shiftDay(from, 59));
if (state.frontier && from <= state.frontier) throw new Error(`--from must be after the last posted day (${state.frontier})`);
if (to < from) throw new Error("--to must not be before --from");

const models = Object.keys(days[0].modelCents);
const mix = models.map((m) => days.reduce((sum, row) => sum + row.modelCents[m], 0));
const grand = mix.reduce((a, b) => a + b, 0);
const budget = Number(values.cents ?? values["avg-cents"] ?? Math.round(grand / days.length));
const spike = Number(values.spike ?? 1.6);
const jitter = values.jitter === undefined ? state.jitter ?? DEFAULT_JITTER : Number(values.jitter);
if (!Number.isSafeInteger(budget) || budget < models.length) {
  throw new Error(`--cents must be a whole number of at least ${models.length} cents`);
}
if (!Number.isFinite(spike) || spike <= 0) throw new Error("--spike must be finite and positive");
if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new Error("--jitter must be between 0 and 1");

const dates = [];
for (let day = from; ; day = shiftDay(day, 1)) {
  dates.push(day);
  if (day === to) break;
}
const total = budget * dates.length;
if (!Number.isSafeInteger(total)) throw new Error("Schedule budget exceeds safe integer precision");

// Round the permitted deviation inward and leave at least one cent per model.
const limit = Math.min(Math.floor(budget * jitter), budget - models.length);
const daily = dailyBudgets(dates, budget, limit, spike);
const targets = allocate(total, mix, dates.length);
// Reserve one cent per model per day, then draw each day's balance from
// the remaining model totals. Rounding a model cannot change a day's cost.
const remaining = targets.map((target) => target - dates.length);
const out = dates.map((day, i) => {
  const split = allocate(daily[i] - models.length, remaining);
  const modelCents = {};
  for (const [j, model] of models.entries()) {
    modelCents[model] = 1 + split[j];
    remaining[j] -= split[j];
  }
  return { day, modelCents };
});
const kept = days.filter((row) => row.day < from);
const written = StagingScheduleSchema.parse([...kept, ...out]);
const file = `[\n${written.map((row) => JSON.stringify(row)).join(",\n")}\n]\n`;

const log = values.print ? console.error : console.log;
const dollars = (cents) => (cents / 100).toFixed(2);
log(`Last posted day: ${state.frontier ?? "unknown"}`);
log(`${from} to ${to}, average $${dollars(budget)}/day, jitter limit ${jitter * 100}% ($${dollars(budget - limit)} to $${dollars(budget + limit)})`);
log(`Mix: ${models.map((m, i) => `${m} ${(targets[i] * 100 / total).toFixed(1)}%`).join(", ")}`);
log(`${written.length} days, ${kept.length} kept + ${out.length} new`);
if (values.totals) {
  log(["day", "total", ...models].join("\t"));
  for (const row of out) {
    log([row.day, dollars(stagingTotalCents(row)), ...models.map((m) => dollars(row.modelCents[m]))].join("\t"));
  }
  log([`${out.length} days`, dollars(total), ...targets.map(dollars)].join("\t"));
}

if (values.print) {
  process.stdout.write(file);
} else if (!values["dry-run"]) {
  const target = values.out ? resolve(values.out) : SCHEDULE;
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, file, { flag: "wx" });
    const latest = uploadState().frontier;
    if (latest && latest >= from) throw new Error("An upload crossed the start date during generation. Retry.");
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  log(`Wrote ${target}`);
}
