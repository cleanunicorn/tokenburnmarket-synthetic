#!/usr/bin/env node
/*
  Generate staging-costs.json for the next unposted day through a future day.

  Reads the posted frontier from the live daemon state (`sent.json` /
  `daemon.json` in TBM_STATE_DIR), extends the existing schedule with fresh
  figures for every day after the frontier, and writes the file back.

  The figures are not invented per day: the generator's own heavy-user
  baseline (MIX x WEEKDAY_MESSAGES x PRICES, with its day noise, spikes and
  jitter) is replayed for each day, scaled to a daily budget in cents, and
  split across models in the same proportions as the current schedule, so a
  regenerated stretch keeps the file's mix and texture.

    node --import ./resolve-hooks.mjs scripts/generate-staging-costs.mjs [options]

  Options:
    --from=YYYY-MM-DD   First day to write. Default: day after the posted frontier.
    --to=YYYY-MM-DD     Last day to write. Default: 60 days from `from`.
                        The stretch may run past 60 days; the daemon posts
                        60 per batch, so later days land on later slots.
    --cents=X           Daily budget in cents. Default: the current schedule's
                        average (keeps the file's overall average per day).
    --avg-cents=X       Alias for --cents.
    --spike=multiplier  Extra factor on rare deep-work days. Default 1.6.
    --jitter=X           Per-day size swing. Default: the daemon state's jitter.
    --out=PATH          Write here instead of scripts/synthetic/staging-costs.json.
    --print             Print to stdout instead of writing.
*/
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEDULE = resolve(HERE, "../staging-costs.json");
const STATE_DIR = process.env.TBM_STATE_DIR?.trim() || join(homedir(), ".config", "tokenburnmarket-synthetic");
const DAY_MS = 86_400_000;

/* --------------------------------------------------------------- */
/* The generator's constants, mirrored from scripts/synthetic/generator.ts.
   Kept local so the writer stays a plain node script; the generator's
   generator.test.ts guards these values on its side. */

const PRICES = {
  "claude-opus-5-5": { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
  "claude-sonnet-5-5": { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  "claude-fable-5-2": { input: 8, cacheRead: 0.2, cacheWrite: 10, output: 40 },
  "gpt-6.3-astra": { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
  "gemini-4-neon": { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 },
  "gemini-4-carbon": { input: 4, cacheRead: 0.2, cacheWrite: 0, output: 20 },
};

const MIX = [
  { model: "claude-opus-5-5", share: 0.2, cacheRead: 0.92, cacheWrite: 0.05, medianInput: 900, medianOutput: 2_400, reasoning: 0.3 },
  { model: "claude-sonnet-5-5", share: 0.16, cacheRead: 0.88, cacheWrite: 0.07, medianInput: 700, medianOutput: 1_500, reasoning: 0.15 },
  { model: "claude-fable-5-2", share: 0.05, cacheRead: 0.9, cacheWrite: 0.06, medianInput: 1_100, medianOutput: 3_200, reasoning: 0.45 },
  { model: "gpt-6.3-astra", share: 0.07, cacheRead: 0.6, cacheWrite: 0.25, medianInput: 1_600, medianOutput: 1_100, reasoning: 0.4 },
  { model: "gemini-4-neon", share: 0.05, cacheRead: 0.7, cacheWrite: 0, medianInput: 800, medianOutput: 1_400, reasoning: 0.25 },
  { model: "gemini-4-carbon", share: 0.03, cacheRead: 0.55, cacheWrite: 0, medianInput: 1_200, medianOutput: 1_800, reasoning: 0.35 },
];

const WEEKDAY_MESSAGES = [1_750, 3_200, 3_400, 3_500, 3_400, 3_300, 2_600];
const DAY_NOISE_MEDIAN = 0.85;
const DAY_NOISE_SIGMA = 0.28;
const MESSAGE_NOISE_MEDIAN = 0.85;
const MESSAGE_NOISE_SIGMA = 0.6;
const MESSAGE_JITTER_SIGMA = 0.18;
const FLOOR_RATIO = 0.72;

/* --------------------------------------------------------------- */

const args = process.argv.slice(2);
const opt = (name) => {
  const prefix = `--${name}=`;
  return args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
};
const days = JSON.parse(readFileSync(SCHEDULE, "utf8"));
const lastDay = days.at(-1).day;

const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// The frontier: the newest day the daemon has actually posted.
const daemon = readJson(join(STATE_DIR, "daemon.json"));
const sent = readJson(join(STATE_DIR, "sent.json"));
const sentDays = [...new Set((sent?.days ?? []).map((r) => r.day))].sort();
const frontier = daemon?.lastSyncDay ?? sentDays.at(-1) ?? lastDay;

const totalCents = (row) => Object.values(row.modelCents).reduce((a, b) => a + b, 0);
const scheduleAvg = Math.round(days.reduce((s, r) => s + totalCents(r), 0) / days.length);

// The current file's per-model share of the total, so new days keep its mix.
const modelTotals = {};
for (const row of days) for (const [m, c] of Object.entries(row.modelCents)) modelTotals[m] = (modelTotals[m] ?? 0) + c;
const grand = Object.values(modelTotals).reduce((a, b) => a + b, 0);
const mixShares = Object.fromEntries(Object.entries(modelTotals).map(([m, c]) => [m, c / grand]));

const from = opt("from") ?? shiftDay(frontier, 1);
const to = opt("to") ?? shiftDay(from, 59);
const budgetCents = Number(opt("cents") ?? opt("avg-cents") ?? scheduleAvg);
const spikeMultiplier = Number(opt("spike") ?? 1.6);
const jitter = Number(opt("jitter") ?? daemon?.jitter ?? 0.12);

if (!(from > frontier) && !(from <= lastDay)) {
  // A `from` before the frontier is allowed (it rewrites the tail), but say so.
}
if (!(to >= from)) throw new Error(`--to (${to}) must not be before --from (${from})`);
if (!Number.isFinite(budgetCents) || budgetCents <= 0) throw new Error("--cents must be a positive number");

/* Deterministic randomness, same construction as the generator. */
function seed32(prefix) {
  let state = 0x811c9dc5;
  for (let i = 0; i < prefix.length; i += 1) {
    state ^= prefix.charCodeAt(i);
    state = Math.imul(state, 0x0100_0193);
  }
  return state >>> 0;
}
function unitFloat(seed, index) {
  let h = seed ^ Math.imul(index + 1, 0x9e37_79b9);
  h = Math.imul(h ^ (h >>> 16), 0x85eb_ca6b);
  h ^= h >>> 15;
  return (h >>> 0) / 2 ** 32;
}
function lognormal(seed, index, median, sigma) {
  const u = Math.max(unitFloat(seed, index), 1e-9);
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * unitFloat(seed, index + 0x4000_0000));
  return median * Math.exp(sigma * z);
}

/** Baseline dollars one model's day would earn at the heavy-user profile. */
function modelBaseline(day, mix, deviceId) {
  const price = PRICES[mix.model];
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const seed = seed32(`${deviceId}:${day}`);
  const noise = lognormal(seed, 0, DAY_NOISE_MEDIAN, DAY_NOISE_SIGMA);
  const rare = unitFloat(seed, 1);
  const spike = rare > 0.96 ? spikeMultiplier : rare < 0.04 ? 0.55 : 1;
  const size = 1 + (unitFloat(seed32(`${deviceId}:${day}:jitter`), 0) - 0.5) * 2 * jitter;

  let messages = Math.round(WEEKDAY_MESSAGES[weekday] * mix.share * noise * spike);
  let cost = 0;
  for (let m = 0; m < messages; m += 1) {
    const t = size * lognormal(seed, m * 16, 1, MESSAGE_JITTER_SIGMA);
    const floor = Math.max(1, size * FLOOR_RATIO);
    const input = Math.max(12, Math.round(Math.max(floor, t) * lognormal(seed, m * 8, mix.medianInput, MESSAGE_NOISE_MEDIAN)));
    const output = Math.max(20, Math.round(Math.max(floor, t) * lognormal(seed, m * 8 + 1, mix.medianOutput, MESSAGE_NOISE_MEDIAN)));
    const cached = Math.round(input * mix.cacheRead);
    const written = Math.round((input - cached) * mix.cacheWrite);
    const fresh = input - cached - written;
    cost += (fresh * price.input + cached * price.cacheRead + written * price.cacheWrite + output * price.output) / 1e6;
  }
  return cost;
}

// A stable pseudo-device so the noise pattern is deterministic across runs
// and unrelated to whichever Device posts the schedule.
const deviceId = createHash("sha256").update("staging-costs-writer").digest("hex").slice(0, 16);

// The stretch's raw generator baselines in dollars, and their mean: the scale
// that maps the generator's own shape onto the daily budget. Each day's
// figure is this scale times the day's baseline times its jitter factor, so
// the schedule carries the generator's weekday noise, spikes and texture
// instead of a flat line, while the 60-day mean still lands on the budget.
const rawBaselines = [];
for (let day = from; day <= to; day = shiftDay(day, 1)) {
  rawBaselines.push(MIX.map((mix) => modelBaseline(day, mix, deviceId)).reduce((a, b) => a + b, 0));
}
const rawMean = rawBaselines.reduce((a, b) => a + b, 0) / rawBaselines.length;

const out = [];
let stretchIndex = 0;
for (let day = from; day <= to; day = shiftDay(day, 1)) {
  const baselines = MIX.map((mix) => modelBaseline(day, mix, deviceId));
  const sum = baselines.reduce((a, b) => a + b, 0);
  // The day's figure swings with the jitter the daemon runs with, on top of
  // the generator's own day-to-day baseline.
  const factor = 1 + (unitFloat(seed32(`${deviceId}:${day}:total`), 0) - 0.5) * 2 * jitter;
  const dayCents = Math.round((rawBaselines[stretchIndex] / rawMean) * budgetCents * factor);
  stretchIndex += 1;
  const modelCents = {};
  for (let i = 0; i < MIX.length; i += 1) {
    const model = MIX[i].model;
    const share = baselines[i] / sum; // keeps the profile's per-day texture
    modelCents[model] = Math.max(1, Math.round(dayCents * share));
  }
  // Absorb the rounding cent into the largest model so the day lands on its total.
  const drift = dayCents - Object.values(modelCents).reduce((a, b) => a + b, 0);
  const biggest = Object.keys(modelCents).reduce((a, b) => (modelCents[a] >= modelCents[b] ? a : b));
  modelCents[biggest] += drift;
  out.push({ day, modelCents });
}

// Re-center: nudge the largest day and smallest day so the stretch's average
// is as close to the budget as integer cents allow.
{
  let drift = budgetCents - Math.round(out.reduce((s, r) => s + Object.values(r.modelCents).reduce((a, b) => a + b, 0), 0) / out.length);
  const byTotal = [...out].sort((a, b) =>
    Object.values(b.modelCents).reduce((x, y) => x + y, 0) - Object.values(a.modelCents).reduce((x, y) => x + y, 0));
  const steps = Math.min(Math.abs(drift), out.length);
  for (let i = 0; i < steps; i += 1) {
    const row = drift > 0 ? byTotal[i] : byTotal[byTotal.length - 1 - i];
    const biggest = Object.keys(row.modelCents).reduce((a, b) => (row.modelCents[a] >= row.modelCents[b] ? a : b));
    row.modelCents[biggest] += drift > 0 ? 1 : -1;
    drift += drift > 0 ? -1 : 1;
  }
}

const written = [...days.filter((r) => r.day < from), ...out];


// The schema caps one POST at 60 days. The daemon posts a batch per due day
// (staging.ts slices the plan), so a file longer than 60 is fine as long as
// every stretch of 60 days is itself a valid batch. Warn when the stretch
// crosses a batch boundary the daemon would have to catch up on.
const stretch = written.filter((r) => r.day >= from);
const crossedBatch = stretch.length > 60;

console.log(`frontier     ${frontier} (last posted)`);
console.log(`schedule     ${days.length} days, ${days[0].day} to ${lastDay}, avg ${(scheduleAvg / 100).toFixed(2)}/day`);
console.log(`writing      ${from} to ${to} at ${(budgetCents / 100).toFixed(2)}/day avg (+/-${(jitter * 100).toFixed(0)}% jitter), mix ${Object.entries(mixShares).map(([m, s]) => `${m.slice(0, 13)} ${(s * 100).toFixed(0)}%`).join(", ")}`);
console.log(`result       ${written.length} days, ${days.length} kept + ${out.length} new`);
if (crossedBatch) {
  console.log(`note         the stretch is ${stretch.length} days: the daemon posts 60 per batch, so day 61+ lands on a later slot. Fine, just know the board fills one batch late.`);
}

const file = `[\n${written.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`;

if (args.includes("--totals")) {
  // Per-day generated value in dollars, split by model. The total swings with
  // the jitter; the mix column shows which days lean heavy on opus vs. the
  // smaller models.
  const models = Object.keys(mixShares).sort((a, b) => mixShares[b] - mixShares[a]);
  const pad = (c) => ((c ?? 0) / 100).toFixed(2).padStart(10);
  console.log("");
  console.log(`day        total   ${models.map((m) => m.slice(0, 10).padStart(10)).join("")}`);
  for (const row of out) {
    const total = Object.values(row.modelCents).reduce((a, b) => a + b, 0);
    console.log(`${row.day}  ${(total / 100).toFixed(2).padStart(9)}  ${models.map((m) => pad(row.modelCents[m])).join("")}`);
  }
  const sumTotal = out.reduce((s, r) => s + Object.values(r.modelCents).reduce((a, b) => a + b, 0), 0);
  console.log(`${"60 days".padEnd(11)}${(sumTotal / 100).toFixed(2).padStart(9)}  ${models.map((m) => pad(out.reduce((s, r) => s + (r.modelCents[m] ?? 0), 0))).join("")}`);
  console.log("");
}

const target = opt("out") ? resolve(opt("out")) : SCHEDULE;
if (args.includes("--print")) {
  console.log(file);
} else {
  writeFileSync(target, file);
  console.log(`wrote      ${target}`);
}