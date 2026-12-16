import { describe, expect, it } from "vitest";
import { inSyncSlot, nextWakeAt, tickDue } from "./schedule.ts";
import type { StagingDay } from "@tokenburnmarket/core/staging";
import { generateSyncDays, shiftDay } from "./generator.ts";
import {
  checkEnvelope,
  forecastLead,
  scheduleCostFor,
  scheduleRange,
  type BoardRow,
  type DaemonState,
} from "./daemon.ts";

const DEVICE = "3f9c1b2e-6a44-4c11-9d2f-8ab12e6f0d3c";
const NOW = new Date("2026-12-15T14:32:00.000Z");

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

describe("tickDue", () => {
  /**
   * The daemon acts seven minutes into a slot, so the interesting instants are
   * 00:07, 06:07, 12:07 and 18:07, with the edges of the window around them.
   *
   * A Sync window carries days ending today, so the newest day a post carries is
   * today at every slot: 00:07 posts a stub of today, and the three later slots
   * re-derive the same window to let today grow. `lastSyncDay` is that day.
   * Anything behind it is a day that has not been re-posted.
   */
  const dueAt = (lastSyncDay: string | null, iso: string) => tickDue(lastSyncDay, new Date(iso));

  it("waits for the offset minute and stops at the window's end", () => {
    const before = dueAt(null, "2026-12-17T00:06:59.999Z");
    const atOffset = dueAt(null, "2026-12-17T00:07:00.000Z");
    const late = dueAt(null, "2026-12-17T00:21:59.999Z");
    const past = dueAt(null, "2026-12-17T00:22:00.000Z");
    expect(before).toBe(false);
    expect(atOffset).toBe(true);
    expect(late).toBe(false);
    expect(past).toBe(false);
  });

  it("is due when nothing has been sent yet, at the first slot only", () => {
    // A restart inside an open window sends at once, but a tick that already
    // sent must not look due again before the window closes.
    const atOffset = dueAt(null, "2026-12-17T00:07:00.000Z");
    const laterInWindow = dueAt(null, "2026-12-17T00:21:59.999Z");
    const nextSlot = dueAt(null, "2026-12-17T06:07:00.000Z");
    expect(atOffset).toBe(true);
    expect(laterInWindow).toBe(false);
    expect(nextSlot).toBe(true);
  });

  it("posts once a day and holds every later slot of that day", () => {
    const atMidnight = dueAt("2026-12-15", "2026-12-17T00:07:00.000Z");
    const atSix = dueAt("2026-12-17", "2026-12-17T06:07:00.000Z");
    const atTwelve = dueAt("2026-12-17", "2026-12-17T12:07:00.000Z");
    const atEighteen = dueAt("2026-12-17", "2026-12-17T18:07:00.000Z");
    expect(atMidnight).toBe(true);
    expect(atSix).toBe(false);
    expect(atTwelve).toBe(false);
    expect(atEighteen).toBe(false);
  });

  it("is due again at the next midnight, and not after", () => {
    const nextMidnight = dueAt("2026-12-17", "2026-12-18T00:07:00.000Z");
    const laterThatDay = dueAt("2026-12-18", "2026-12-18T06:07:00.000Z");
    expect(nextMidnight).toBe(true);
    expect(laterThatDay).toBe(false);
  });

  it("is due again at every slot while a post is held back", () => {
    // A tick that fails, or one the schedule holds back before it starts,
    // leaves an older day in state and every later slot tries again.
    const atSix = dueAt("2026-12-15", "2026-12-17T06:07:00.000Z");
    const atTwelve = dueAt("2026-12-15", "2026-12-17T12:07:00.000Z");
    expect(atSix).toBe(true);
    expect(atTwelve).toBe(true);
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

describe("scheduleCostFor and scheduleRange", () => {
  const schedule = [
    { day: "2026-12-17", modelCents: { "claude-opus-5-5": 10_000 } },
    { day: "2026-12-18", modelCents: { "claude-opus-5-5": 20_000 } },
    { day: "2026-12-19", modelCents: { "claude-opus-5-5": 30_000 } },
  ] satisfies StagingDay[];

  it("finds a day's figure", () => {
    expect(scheduleCostFor(schedule, "2026-12-18")).toBe(20_000);
    expect(scheduleCostFor(schedule, "2026-12-16")).toBeNull();
    expect(scheduleCostFor(schedule, "2026-12-20")).toBeNull();
  });

  it("reports the range", () => {
    expect(scheduleRange(schedule)).toEqual({ first: "2026-12-17", last: "2026-12-19" });
    expect(scheduleRange([])).toBeNull();
  });
});

describe("forecastLead", () => {
  const board: BoardRow[] = [
    { rank: 1, handle: "gabimoncha", costUsd: 2705 },
    { rank: 9, handle: "cleanunicorn", costUsd: 372 },
  ];
  const now = new Date("2026-12-15T19:00:00.000Z");
  // What a real tick carries: a 7-day window. The payload depends on the day
  // (today is partial), so the test anchors on the function.
  const days = generateSyncDays({ deviceId: DEVICE, now, days: 7, intensity: 1 });
  const payload = days.reduce((sum, d) => sum + d.costUsd, 0);

  it("projects the lead from the payload the tick actually carries", () => {
    const forecast = forecastLead(board, "cleanunicorn", days, now)!;
    expect(forecast.payloadUsd).toBeCloseTo(payload, 6);
    // Gap $2,333 over payload/7 per day, rounded up.
    const expectedDays = Math.ceil(2333 / (payload / 7));
    expect(forecast.leadDay).toBe(shiftDay("2026-12-15", expectedDays));
    expect(expectedDays).toBeGreaterThanOrEqual(8);
  });

  it("returns null when we are not on the board", () => {
    expect(forecastLead(board, "stranger", days, now)).toBeNull();
  });

  it("projects a later day once the payload grows", () => {
    const later = new Date("2026-12-21T19:00:00.000Z");
    const bigDays = generateSyncDays({ deviceId: DEVICE, now: later, days: 7, intensity: 8 });
    const forecast = forecastLead(board, "cleanunicorn", bigDays, later)!;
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
  it("round-trips through JSON without losing the schedule", () => {
    const state: DaemonState = {
      schedule: true,
      lastSyncDay: "2026-12-15",
      last: { day: "2026-12-15", rows: 36, costUsd: 1805, at: NOW.toISOString() },
      jitter: 0.12,
      history: [{ at: NOW.toISOString(), rows: 36, verified: 36, costUsd: 1805, ok: true, note: "test" }],
    };
    const parsed = JSON.parse(JSON.stringify(state)) as DaemonState;
    expect(parsed.schedule).toBe(true);
    expect(parsed.jitter).toBe(0.12);
    expect(parsed.last?.costUsd).toBe(1805);
  });
});