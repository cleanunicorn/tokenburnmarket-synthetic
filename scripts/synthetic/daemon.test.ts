import { describe, expect, it } from "vitest";
import { inSyncSlot, nextWakeAt } from "./schedule.ts";
import { generateSyncDays, shiftDay } from "./generator.ts";
import {
  checkEnvelope,
  defaultRamp,
  forecastLead,
  intensityFor,
  rampComplete,
  windowDays,
  type BoardRow,
  type DaemonState,
  type RampStep,
} from "./daemon.ts";

const DEVICE = "3f9c1b2e-6a44-4c11-9d2f-8ab12e6f0d3c";
const NOW = new Date("2026-12-15T14:32:00.000Z");

describe("defaultRamp", () => {
  it("doubles every other day until it reaches the target", () => {
    const ramp = defaultRamp("2026-12-15", 16);
    expect(ramp).toEqual([
      { startDay: "2026-12-15", intensity: 1 },
      { startDay: "2026-12-17", intensity: 2 },
      { startDay: "2026-12-19", intensity: 4 },
      { startDay: "2026-12-21", intensity: 8 },
      { startDay: "2026-12-23", intensity: 16 },
    ]);
  });

  it("stops at the first step that reaches the target", () => {
    const ramp = defaultRamp("2026-12-15", 3);
    expect(ramp.at(-1)!.intensity).toBe(4);
    expect(ramp).toHaveLength(3);
  });

  it("spaces the steps by the step-days option", () => {
    const ramp = defaultRamp("2026-12-15", 8, 3);
    expect(ramp.map((s) => s.startDay)).toEqual(["2026-12-15", "2026-12-18", "2026-12-21", "2026-12-24"]);
    expect(ramp.map((s) => s.intensity)).toEqual([1, 2, 4, 8]);
  });
});

describe("intensityFor", () => {
  const ramp: RampStep[] = [
    { startDay: "2026-12-15", intensity: 1 },
    { startDay: "2026-12-17", intensity: 2 },
    { startDay: "2026-12-19", intensity: 4 },
  ];

  it("picks the step in force on a day", () => {
    expect(intensityFor(ramp, "2026-12-14")).toBe(1);
    expect(intensityFor(ramp, "2026-12-15")).toBe(1);
    expect(intensityFor(ramp, "2026-12-16")).toBe(1);
    expect(intensityFor(ramp, "2026-12-17")).toBe(2);
    expect(intensityFor(ramp, "2026-12-18")).toBe(2);
    expect(intensityFor(ramp, "2026-12-30")).toBe(4);
  });
});

describe("checkEnvelope", () => {
  const rows = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, intensity: 8 });

  it("passes every row the daemon would send", () => {
    for (const row of rows) {
      expect(checkEnvelope(row, NOW)).toEqual({ ok: true, problems: [] });
    }
  });

  it("names a row whose receipts do not fit its tokens", () => {
    const broken = rows.map((row) =>
      row.model === "claude-opus-5-5" ? { ...row, receipts: row.receipts.slice(0, 2) } : row,
    );
    const verdict = checkEnvelope(broken.find((r) => r.model === "claude-opus-5-5")!, NOW);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(" ")).toMatch(/receipt|reported/);
  });

  it("names a future day", () => {
    const future = rows.map((row) => (row.day === "2026-12-15" ? { ...row, day: "2026-12-20" } : row));
    const verdict = checkEnvelope(future.find((r) => r.day === "2026-12-20")!, NOW);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(" ")).toMatch(/today or later|future/);
  });

  it("names a cost above any model's price", () => {
    const row = rows.find((r) => r.model === "claude-opus-5-5")!;
    const verdict = checkEnvelope({ ...row, costUsd: row.costUsd * 500 }, NOW);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(" ")).toMatch(/any model's price|quarantined/);
  });
});

describe("inSyncSlot", () => {
  it.each(["00", "06", "12", "18"])("accepts only the daemon's part of the %s:00 UTC slot", (hour) => {
    const start = Date.parse(`2026-12-16T${hour}:00:00Z`);
    const at = (offsetMs: number) => inSyncSlot(new Date(start + offsetMs));
    // The server's window opens on the hour; the daemon waits seven minutes in.
    expect(at(-1)).toBe(false);
    expect(at(0)).toBe(false);
    expect(at(7 * 60_000 - 1)).toBe(false);
    expect(at(7 * 60_000)).toBe(true);
    expect(at(15 * 60_000 - 1)).toBe(true);
    expect(at(15 * 60_000)).toBe(false);
  });

  it("uses UTC even when the local date or hour differs", () => {
    expect(inSyncSlot(new Date("2026-12-15T16:07:00-08:00"))).toBe(true);
    expect(inSyncSlot(new Date("2026-12-16T06:07:00+01:00"))).toBe(false);
  });
});

describe("nextWakeAt", () => {
  it.each([
    ["2026-12-16T06:06:59.999Z", "2026-12-16T06:07:00.000Z"],
    ["2026-12-16T06:07:00.000Z", "2026-12-16T12:07:00.000Z"],
    ["2026-12-31T23:59:59.999Z", "2027-01-01T00:07:00.000Z"],
  ])("wakes seven minutes into the next available slot after %s", (now, expected) => {
    const wake = new Date(nextWakeAt(new Date(now)));
    expect(wake.toISOString()).toBe(expected);
    expect(inSyncSlot(wake)).toBe(true);
  });
});

describe("rampComplete and windowDays", () => {
  const ramp = defaultRamp("2026-12-15", 16);

  it("is not complete on the last step's start day", () => {
    expect(rampComplete(ramp, new Date("2026-12-23T09:00:00.000Z"))).toBe(false);
    expect(windowDays(ramp, new Date("2026-12-23T09:00:00.000Z"))).toBe(7);
  });

  it("is complete the day after the last step starts, and widens the window", () => {
    expect(rampComplete(ramp, new Date("2026-12-24T09:00:00.000Z"))).toBe(true);
    expect(windowDays(ramp, new Date("2026-12-24T09:00:00.000Z"))).toBe(14);
  });

  it("stays complete long after", () => {
    expect(windowDays(ramp, new Date("2027-03-01T00:00:00.000Z"))).toBe(14);
  });
});

describe("forecastLead", () => {
  const board: BoardRow[] = [
    { rank: 1, handle: "gabimoncha", costUsd: 2705 },
    { rank: 9, handle: "cleanunicorn", costUsd: 372 },
  ];
  const ramp = defaultRamp("2026-12-15", 16);
  const now = new Date("2026-12-15T19:00:00.000Z");
  // What a real tick carries: a 7-day window at intensity 1. The payload
  // depends on the day (today is partial), so the test anchors on the function.
  const days = generateSyncDays({ deviceId: DEVICE, now, days: 7, intensity: 1 });
  const payload = days.reduce((sum, d) => sum + d.costUsd, 0);

  it("projects the lead from the payload the tick actually carries", () => {
    const forecast = forecastLead(board, "cleanunicorn", ramp, days, now)!;
    expect(forecast.intensity).toBe(1);
    expect(forecast.payloadUsd).toBeCloseTo(payload, 6);
    // Gap $2,333 over payload/7 per day, rounded up.
    const expectedDays = Math.ceil(2333 / (payload / 7));
    expect(forecast.leadDay).toBe(shiftDay("2026-12-15", expectedDays));
    expect(expectedDays).toBeGreaterThanOrEqual(8);
  });

  it("returns null when we are not on the board", () => {
    expect(forecastLead(board, "stranger", ramp, days, now)).toBeNull();
  });

  it("projects a later day once the ramp has stepped up", () => {
    const later = new Date("2026-12-21T19:00:00.000Z");
    const bigDays = generateSyncDays({ deviceId: DEVICE, now: later, days: 7, intensity: 8 });
    const forecast = forecastLead(board, "cleanunicorn", ramp, bigDays, later)!;
    expect(forecast.intensity).toBe(8);
    const bigPayload = bigDays.reduce((sum, d) => sum + d.costUsd, 0);
    // The x8 window carries about eight times the x1 window, against the
    // same gap: a sooner projection than at x1.
    expect(bigPayload).toBeGreaterThan(payload * 6);
    const x1Days = Math.ceil(2333 / (payload / 7));
    const x8Days = Math.ceil(2333 / (bigPayload / 7));
    expect(x8Days).toBeLessThan(x1Days);
    expect(forecast.leadDay).toBe(shiftDay("2026-12-21", x8Days));
  });
});

describe("daemon state shape", () => {
  it("round-trips through JSON without losing the ramp", () => {
    const state: DaemonState = {
      ramp: defaultRamp("2026-12-15", 8),
      lastSyncDay: "2026-12-15",
      last: { day: "2026-12-15", rows: 36, intensity: 1, at: NOW.toISOString() },
      jitter: 0.12,
      history: [{ at: NOW.toISOString(), rows: 36, verified: 36, intensity: 1, ok: true, note: "test" }],
    };
    const parsed = JSON.parse(JSON.stringify(state)) as DaemonState;
    expect(parsed.ramp).toEqual(state.ramp);
    expect(parsed.jitter).toBe(0.12);
    expect(intensityFor(parsed.ramp, "2026-12-21")).toBe(8);
  });
});
