import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StagingScheduleSchema, stagingTotalCents, type StagingDay } from "@tokenburnmarket/core/staging";
import { afterEach, beforeEach, expect, it } from "vitest";
import { shiftDay } from "./generator.ts";

const first = "2027-01-01";
const mix = {
  "claude-opus-5-5": 5000,
  "claude-sonnet-5-5": 2000,
  "claude-fable-5-2": 1200,
  "gpt-6.3-astra": 800,
  "gemini-4-neon": 600,
  "gemini-4-carbon": 400,
};
const original = Array.from({ length: 4 }, (_, i) => ({ day: shiftDay(first, i), modelCents: mix }));
const script = "scripts/generate-staging-costs.mjs";
const schedule = "staging-costs.json";
let dir: string;
const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
const read = (name = schedule) => readFileSync(join(dir, name), "utf8");
const parse = (data: string) => StagingScheduleSchema.parse(JSON.parse(data));

// Run the actual CLI with a private default schedule, including for bad flags
// where a regression might silently ignore --out.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "staging-writer-"));
  mkdirSync(join(dir, "scripts"));
  copyFileSync(join(import.meta.dirname, script), join(dir, script));
  for (const name of ["node_modules", "generator.ts", "resolve-hooks.mjs"]) {
    symlinkSync(join(import.meta.dirname, name), join(dir, name));
  }
  save(schedule, original);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: dir, env: { ...process.env, TBM_STATE_DIR: dir }, encoding: "utf8", timeout: 10_000,
  });
  if (result.error) throw result.error;
  return result;
}

function succeeds(...args: string[]) {
  const result = run(...args);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

it.each([
  ["2027-01-01", "2027-01-03", undefined],
  ["2027-01-03", "2027-01-01", undefined],
  ["2027-01-01", "2027-01-02", "2027-01-03"],
])("keeps all posted rows for daemon %s, sent %s, skipThrough %s", (lastSyncDay, day, skipThrough) => {
  save("daemon.json", { lastSyncDay });
  save("sent.json", { days: [{ day }, { day: first }], skipThrough });
  succeeds("--to=2027-01-04", "--cents=20000");
  const rows = parse(read());
  expect(rows.slice(0, 3)).toEqual(original.slice(0, 3));
  expect(rows).toHaveLength(4);
  expect(stagingTotalCents(rows[3]!)).toBe(20000);
  const before = read();
  expect(run("--from=2027-01-03").status).toBe(1);
  expect(read()).toBe(before);
});

it.each([
  "--dry-rnu", "--out", "--out=", "--from=2027-02-30", "--to=2027-02-30",
  "--jitter=x", "--jitter=-1", "--spike=Infinity", "--cents=1", "--cents=6000001",
])("rejects %s without touching the schedule", (arg) => {
  const before = read();
  const result = run(arg);
  expect(result.status).toBe(1);
  expect(read()).toBe(before);
});

it("leaves an existing output intact on schema failure", () => {
  save("output.json", original);
  const result = run("--out=output.json", "--to=2027-01-05", "--cents=2500000");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("modelCents");
  expect(read("output.json")).toBe(read());
});

it("rejects conflicting budget aliases and malformed input schedules", () => {
  expect(run("--cents=123", "--avg-cents=456").status).toBe(1);
  expect(read()).toBe(JSON.stringify(original));
  save(schedule, [original[0], original[0]]);
  const before = read();
  expect(run("--from=2027-01-01").status).toBe(1);
  expect(read()).toBe(before);
});

it("refuses corrupt state even when another upload date is available", () => {
  save("daemon.json", { lastSyncDay: first });
  writeFileSync(join(dir, "sent.json"), "{");
  expect(run().status).toBe(1);
  save("sent.json", { days: [{ day: "2027-02-30" }] });
  expect(run().status).toBe(1);
  expect(read()).toBe(JSON.stringify(original));
});

it("previews without writing and hits the requested average across jittered days", () => {
  const args = ["--avg-cents=621856", "--jitter=0.25"];
  succeeds(...args, "--dry-run");
  const preview = succeeds(...args, "--print", "--totals");
  expect(read()).toBe(JSON.stringify(original));
  succeeds(...args, "--out=result.json");
  expect(read("result.json")).toBe(preview);
  expect(read()).toBe(JSON.stringify(original));
  const rows = parse(preview).slice(original.length);
  expect(rows).toHaveLength(60);
  expect(rows[0]!.day).toBe("2027-01-05");
  const totals = rows.map(stagingTotalCents);
  expect(new Set(totals).size).toBeGreaterThan(1);
  expect(totals.reduce((a, b) => a + b, 0)).toBe(60 * 621856);
});

it("uses the source model proportions even when the daily average stays the same", () => {
  const totals = (rows: StagingDay[]) => Object.fromEntries(Object.keys(mix).map((model) =>
    [model, rows.reduce((sum, row) => sum + row.modelCents[model], 0)]));
  for (const modelCents of [mix, { ...mix, "claude-opus-5-5": 2000, "claude-sonnet-5-5": 5000 }]) {
    save(schedule, [{ day: first, modelCents }]);
    succeeds("--to=2027-01-08");
    const rows = parse(read()).slice(1);
    expect(totals(rows)).toEqual(Object.fromEntries(Object.entries(modelCents).map(([m, c]) => [m, 7 * c])));
  }
});

it("keeps every model positive even at the minimum budget", () => {
  succeeds("--cents=6", "--jitter=1");
  const rows = parse(read()).slice(original.length);
  expect(rows.map(stagingTotalCents)).toEqual(Array(60).fill(6));
});

it("bounds the final daily totals to 13% while preserving the exact average", () => {
  const args = ["--from=2026-12-20", "--cents=101432", "--jitter=0.13", "--print"];
  const preview = succeeds(...args);
  expect(succeeds(...args)).toBe(preview);
  const totals = parse(preview).map(stagingTotalCents);
  expect(totals).toHaveLength(60);
  expect(Math.min(...totals)).toBeGreaterThanOrEqual(88246);
  expect(Math.max(...totals)).toBeLessThanOrEqual(114618);
  expect(new Set(totals).size).toBeGreaterThan(1);
  expect(totals.reduce((a, b) => a + b, 0)).toBe(60 * 101432);
});

it.each([
  [101432, 0, 0],
  [101, 0.009, 0],
  [17, 0.13, 2],
  [7, 1, 1],
])("respects whole-cent bounds for a budget of %i and jitter %f", (budget, jitter, limit) => {
  save("daemon.json", { lastSyncDay: original.at(-1)!.day, jitter });
  const rows = parse(succeeds(`--cents=${budget}`, "--print")).slice(original.length);
  const totals = rows.map(stagingTotalCents);
  expect(totals.every((cents) => Math.abs(cents - budget) <= limit)).toBe(true);
  expect(totals.reduce((a, b) => a + b, 0)).toBe(rows.length * budget);
});
