import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDeviceKeyPair, KNOWN_MODELS, verifySyncBody, type SyncDay } from "@tokenburnmarket/core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { DaemonState } from "./daemon.ts";
import { generateDays } from "./generator.ts";
import { uploadSync } from "./upload.ts";

const dir = mkdtempSync(join(tmpdir(), "synthetic-upload-"));
vi.stubEnv("TBM_STATE_DIR", dir);
const { daemonTick, defaultRamp } = await import("./daemon.ts");
const device = {
  ...(await generateDeviceKeyPair()),
  deviceId: "3f9c1b2e-6a44-4c11-9d2f-8ab12e6f0d3c",
  deviceToken: "fixture",
  handle: "fixture",
  serverUrl: "https://example.invalid",
};
const now = new Date("2026-12-21T00:07:00Z");
const state = (): DaemonState => ({
  ramp: defaultRamp("2026-12-15", 16),
  lastSyncDay: null,
  last: null,
  history: [],
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(join(dir, "sent.json"), { force: true });
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps previously uploaded dates out of the new model mix, even after a restart", async () => {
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
  const tick = (date: string) => daemonTick({ device, state: state(), now: new Date(date) });
  expect((await tick("2026-12-16T12:07:00Z")).sent).toBe(false);
  expect(received).toHaveLength(0);
  expect((await tick("2026-12-17T00:07:00Z")).sent).toBe(true);
  expect(received.map((row) => row.model).sort()).toEqual([...KNOWN_MODELS].sort());
  expect(JSON.parse(readFileSync(path, "utf8")).skipThrough).toBe("2026-12-16");
  expect((await tick("2026-12-18T00:07:00Z")).sent).toBe(true);
  expect(new Set(received.map((row) => row.day))).toEqual(new Set(["2026-12-17", "2026-12-18"]));
});

it("skips a daemon tick at the UTC window cutoff without uploading", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const run = state();
  const result = await daemonTick({ device, state: run, now: new Date("2026-12-21T06:15:00Z") });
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
  const result = await daemonTick({ device, state: run, now });
  expect(sizes.length).toBeGreaterThan(1);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(3_500_000);
  expect(received).toEqual(result.days);
  expect(result.sent).toBe(true);
  expect(run.history).toMatchObject([{ ok: true, rows: received.length, verified: received.length }]);
  expect(JSON.parse(readFileSync(join(dir, "sent.json"), "utf8")).days).toEqual(received);
}, 30_000);

it("does not mark a partial upload as sent when a page fails", async () => {
  let calls = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (++calls === 2) return new Response("unavailable", { status: 503 });
    const { days } = JSON.parse(String(init.body)).payload;
    return Response.json({ days: days.map(({ day }: SyncDay) => ({ day, trustLevel: "verified" })) });
  });
  const run = state();
  const result = await daemonTick({ device, state: run, now });
  expect(calls).toBe(2);
  expect(result.sent).toBe(false);
  expect(result.note).toContain("503");
  expect(run.lastSyncDay).toBeNull();
  expect(run.last).toBeNull();
  expect(run.history).toMatchObject([{ ok: false }]);
  expect(existsSync(join(dir, "sent.json"))).toBe(false);
}, 30_000);
