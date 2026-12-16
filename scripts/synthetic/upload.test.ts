import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateDeviceKeyPair, verifySyncBody, type SyncDay } from "@tokenburnmarket/core";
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
