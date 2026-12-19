import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDeviceKeyPair, KNOWN_MODELS, verifySyncBody, type SyncDay } from "@tokenburnmarket/core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { DaemonState } from "./daemon.ts";
import { generateDays, generateScheduledDays } from "./generator.ts";
import { stagingPlan } from "./staging.ts";
import { uploadSync } from "./upload.ts";

/*
  Every tick here writes `sent.json`, and each test gets its own directory so
  one test's leftovers cannot be another's baseline. The directory is passed to
  the tick as `stateDir` rather than set in the environment: `STATE_DIR` is
  resolved when `device.ts` is imported, so an environment stub that lands after
  the import leaves a tick writing the state directory of whatever machine runs
  it.
*/
const roots: string[] = [];
const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "synthetic-upload-"));
  roots.push(dir);
  return dir;
};
const { daemonTick } = await import("./daemon.ts");
const device = {
  ...(await generateDeviceKeyPair()),
  deviceId: "3f9c1b2e-6a44-4c11-9d2f-8ab12e6f0d3c",
  deviceToken: "fixture",
  handle: "fixture",
  serverUrl: "https://example.invalid",
};
const now = new Date("2026-12-25T00:07:00Z");
const state = (): DaemonState => ({
  schedule: true,
  lastSyncDay: null,
  last: null,
  history: [],
});

afterEach(() => vi.unstubAllGlobals());

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** A tick against the scratch state directory. */
const tick = (run: DaemonState, at: string | Date, dir: string) =>
  daemonTick({ device, state: run, now: at instanceof Date ? at : new Date(at), stateDir: dir });

it("keeps previously uploaded dates out of the new model mix, even after a restart", async () => {
  const dir = scratchDir();
  const legacy = ["claude-opus-5", "claude-sonnet-4-6", "claude-haiku-4-5", "gpt-5.6-sol"];
  const days = legacy.map((model) => ({ day: "2026-12-16", model }));
  const path = join(dir, "sent.json");
  writeFileSync(path, JSON.stringify({ derivedOn: "2026-12-16", days }));
  const received: SyncDay[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const page: SyncDay[] = JSON.parse(String(init.body)).payload.days;
    received.push(...page);
    return Response.json({ days: page.map(({ day }) => ({ day, trustLevel: "verified" })) });
  });
  const run = state();
  const post = (date: string) => tick(run, date, dir);
  // The schedule starts 2026-12-17, so the 16th posts nothing and the 17th does.
  expect((await post("2026-12-16T12:07:00Z")).sent).toBe(false);
  expect(received).toHaveLength(0);
  // The schedule's first day is already reached, so the 17th posts.
  expect((await post("2026-12-17T00:07:00Z")).sent).toBe(true);
  expect(received.map((row) => row.model).sort()).toEqual([...KNOWN_MODELS].sort());
  // The legacy mix stops at the 16th; the saved rows keep only the newer mix.
  const saved = JSON.parse(readFileSync(path, "utf8"));
  expect(saved.days.every((row: { day: string }) => row.day > "2026-12-16")).toBe(true);
  expect(saved.days.map((row: { day: string }) => row.day)).not.toContain("2026-12-16");
  expect(new Set(received.map((row) => row.day))).toEqual(new Set(["2026-12-17"]));
});

it("skips a daemon tick at the UTC window cutoff without uploading", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const run = state();
  const result = await tick(run, "2026-12-25T06:15:00Z", scratchDir());
  expect(result.sent).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(run.lastSyncDay).toBeNull();
});

it("rejects an obsolete model before sending any rows", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const rows = generateDays(device.deviceId, ["2026-12-18"], now);
  await expect(uploadSync(device, [...rows, { ...rows[0]!, model: "gpt-5.6-sol" }], 60_000))
    .rejects.toThrow("Unknown synthetic model");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("rejects a row too large for one request before uploading any earlier pages", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const rows = generateDays(device.deviceId, ["2026-12-18"], now);
  const oversized = { ...rows[0]!, receipts: Array(53_000).fill("a".repeat(64)) };
  await expect(uploadSync(device, [...rows, oversized], 60_000)).rejects.toThrow("on its own");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("uploads the full window in ordered, independently signed pages within the byte budget", async () => {
  const dir = scratchDir();
  const received: SyncDay[] = [];
  const sizes: number[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("x-sync-trigger")).toBe("scheduled");
    const body = String(init.body);
    sizes.push(Buffer.byteLength(body));
    const verified = await verifySyncBody(device.publicKey, JSON.parse(body));
    if (!verified.ok) throw new Error(verified.error);
    const { days } = verified.payload;
    received.push(...days);
    return Response.json({ days: days.map(({ day }) => ({ day, trustLevel: "verified" })) });
  });

  const run = state();
  const result = await tick(run, now, dir);
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(3_500_000);
  expect(received).toEqual(result.days);
  expect(result.sent).toBe(true);
  const plan = stagingPlan().filter(({ day }) => day >= "2026-12-17" && day <= "2026-12-25");
  expect([...new Set(received.map((row) => row.day))]).toEqual(plan.map((row) => row.day));
  for (const { day, modelCents } of plan) {
    const rows = received.filter((row) => row.day === day);
    expect(rows).toHaveLength(Object.keys(modelCents).length);
    expect(Object.fromEntries(rows.map((r) => [r.model, Math.round(r.costUsd * 100)]))).toEqual(modelCents);
  }
  expect(run.history).toMatchObject([{ ok: true, rows: received.length, verified: received.length }]);
  expect(JSON.parse(readFileSync(join(dir, "sent.json"), "utf8")).days).toEqual(received);
}, 30_000);

it("does not mark a partial upload as sent when a page fails", async () => {
  const dir = scratchDir();
  // A previous window went out, so this one fails against something saved.
  const earlier = generateDays(device.deviceId, ["2026-12-17", "2026-12-18"], now);
  writeFileSync(join(dir, "sent.json"), JSON.stringify({ derivedOn: "2026-12-24", days: earlier }));
  let calls = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (++calls === 2) return new Response("unavailable", { status: 503 });
    const { days } = JSON.parse(String(init.body)).payload;
    return Response.json({ days: days.map(({ day }: SyncDay) => ({ day, trustLevel: "verified" })) });
  });
  const run = state();
  // A previous window was sent; this one fails partway, so nothing new is marked sent.
  const saved = JSON.parse(readFileSync(join(dir, "sent.json"), "utf8"));
  const result = await tick(run, now, dir);
  expect(calls).toBe(2);
  expect(result.sent).toBe(false);
  expect(result.note).toContain("503");
  expect(run.lastSyncDay).toBeNull();
  expect(run.last).toBeNull();
  expect(run.history).toMatchObject([{ ok: false }]);
  // The failed tick does not overwrite what was already sent.
  expect(JSON.parse(readFileSync(join(dir, "sent.json"), "utf8")).days).toEqual(saved.days);
}, 30_000);

it("replays entire posted rows unchanged when jitter changes", async () => {
  const dir = scratchDir();
  const posts: SyncDay[][] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const page: SyncDay[] = JSON.parse(String(init.body)).payload.days;
    posts.at(-1)!.push(...page);
    return Response.json({ days: page.map(({ day }) => ({ day, trustLevel: "verified" })) });
  });
  const run = state();
  for (const at of ["2026-12-17T00:07:00Z", "2026-12-18T00:07:00Z", "2026-12-19T00:07:00Z"]) {
    run.jitter = posts.length * 0.2;
    posts.push([]);
    expect((await tick(run, at, dir)).sent).toBe(true);
  }
  expect(new Set(posts[0]!.map((row) => row.day))).toEqual(new Set(["2026-12-17"]));
  expect(posts[1]!.filter((row) => row.day === "2026-12-17")).toEqual(posts[0]);
  expect(posts[2]!.filter((row) => row.day < "2026-12-19")).toEqual(posts[1]);
}, 60_000);

it("preserves previously sent figures even when they conflict with the file", async () => {
  const dir = scratchDir();
  const earlier = generateDays(device.deviceId, ["2026-12-17"], now);
  writeFileSync(join(dir, "sent.json"), JSON.stringify({ derivedOn: "2026-12-17", days: earlier }));
  const received: SyncDay[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const page: SyncDay[] = JSON.parse(String(init.body)).payload.days;
    received.push(...page);
    return Response.json({ days: page.map(({ day }) => ({ day, trustLevel: "verified" })) });
  });
  const result = await tick(state(), "2026-12-18T00:07:00Z", dir);
  expect(result.sent).toBe(true);
  expect(received.filter((row) => row.day === "2026-12-17")).toEqual(earlier);
  const next = stagingPlan().find((entry) => entry.day === "2026-12-18")!;
  const fresh = received.filter((row) => row.day === next.day);
  expect(Object.fromEntries(fresh.map((r) => [r.model, Math.round(r.costUsd * 100)]))).toEqual(next.modelCents);
  expect(JSON.parse(readFileSync(join(dir, "sent.json"), "utf8")).days).toEqual(received);
}, 30_000);

it("honors the window, retired dates, and last successful date even with missing history", () => {
  const amounts = Object.fromEntries(KNOWN_MODELS.map((model, i) => [model, i + 1]));
  const schedule = [16, 17, 18, 19, 20, 26].map((d) => ({ day: `2026-12-${d}`, modelCents: amounts }));
  const options = { schedule, now, deviceId: device.deviceId, previous: [] };
  const dates = (rows: SyncDay[]) => [...new Set(rows.map((row) => row.day))];
  expect(dates(generateScheduledDays(options))).toEqual(["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"]);
  expect(dates(generateScheduledDays({ ...options, skipThrough: "2026-12-18" }))).toEqual(["2026-12-19", "2026-12-20"]);
  const rows = generateScheduledDays({ ...options, lastSyncDay: "2026-12-19" });
  expect(dates(rows)).toEqual(["2026-12-20"]);
  expect(Object.fromEntries(rows.map((r) => [r.model, Math.round(r.costUsd * 100)]))).toEqual(amounts);
});
