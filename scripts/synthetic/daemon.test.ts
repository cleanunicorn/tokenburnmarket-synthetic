import { describe, expect, it } from "vitest";
import { inSyncSlot, nextWakeAt, tickDue } from "./schedule.ts";
import type { StagingDay } from "@tokenburnmarket/core/staging";
import type { SyncDay } from "@tokenburnmarket/core";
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
    // Opus burns at about $0.56 per million on this mix, and the envelope's
    // ceiling is $2,000, so a cost a few thousand times the row's own clears it.
    const verdict = checkEnvelope({ ...row, costUsd: row.costUsd * 5_000 }, NOW);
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

  it("is due whenever nothing has been sent yet and a window is open", () => {
    // A restart inside an open window sends at once. The scheduler wakes a
    // second past the offset, so a rule that only fired at the offset itself
    // would never send from a fresh state.
    const atOffset = dueAt(null, "2026-12-17T00:07:00.000Z");
    const afterWake = dueAt(null, "2026-12-17T00:07:01.005Z");
    const laterInWindow = dueAt(null, "2026-12-17T00:14:59.999Z");
    const nextSlot = dueAt(null, "2026-12-17T06:07:00.000Z");
    expect(atOffset).toBe(true);
    expect(afterWake).toBe(true);
    expect(laterInWindow).toBe(true);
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
    { rank: 1, handle: "gabimoncha", costUsd: 3_560 },
    { rank: 9, handle: "cleanunicorn", costUsd: 427 },
  ];
  const now = new Date("2026-12-16T20:00:00.000Z");
  // What the daemon has in hand before its first tick: nothing sent yet.
  const nothing = [] as SyncDay[];
  // The approved feed starts 2026-12-17, so the 16th is a day it does not
  // carry. Both cases below are stated from the 17th.
  const schedule: StagingDay[] = [
    { day: "2026-12-17", modelCents: { "claude-opus-5-5": 200_000 } },
    { day: "2026-12-18", modelCents: { "claude-opus-5-5": 300_000 } },
    { day: "2026-12-19", modelCents: { "claude-opus-5-5": 500_000 } },
  ];

  const from17 = new Date("2026-12-17T08:00:00.000Z");
  /** A feed that covers one day and then stops. */
  const short: StagingDay[] = [{ day: "2026-12-16", modelCents: { "claude-opus-5-5": 100_000 } }];

  it("walks the schedule day by day, one day per Sync", () => {
    // $2,000 on the 17th and $3,000 on the 18th against a gap of $3,133: the
    // 17th is not enough, the 18th is, so the lead is a day after the first post.
    const forecast = forecastLead(board, "cleanunicorn", nothing, from17, schedule)!;
    expect(forecast.daysToLead).toBe(1);
    expect(forecast.leadDay).toBe("2026-12-18");
    expect(forecast.payloadUsd).toBeNull();
  });

  it("says so when nothing has been sent yet, instead of dividing a zero", () => {
    const forecast = forecastLead(board, "cleanunicorn", nothing, from17, schedule)!;
    expect(forecast.payloadUsd).toBeNull();
    expect(forecast.dailyUsd).toBe(5_000);
  });

  it("reports the window the last tick carried when there was one", () => {
    const days = generateSyncDays({ deviceId: DEVICE, now, days: 7, intensity: 1 });
    const forecast = forecastLead(board, "cleanunicorn", days, now, schedule)!;
    expect(forecast.payloadUsd).toBeCloseTo(days.reduce((sum, d) => sum + d.costUsd, 0), 6);
  });

  it("stops where the schedule ends and reports no lead", () => {
    const forecast = forecastLead(board, "cleanunicorn", nothing, now, short)!;
    // The feed starts the 17th, so on the 16th there is nothing to walk.
    expect(forecast.daysToLead).toBeNull();
    expect(forecast.leadDay).toBeNull();
  });

  it("needs no forecast at all once we are ahead", () => {
    const ahead: BoardRow[] = [
      { rank: 1, handle: "cleanunicorn", costUsd: 4_000 },
      { rank: 2, handle: "gabimoncha", costUsd: 3_560 },
    ];
    const forecast = forecastLead(ahead, "cleanunicorn", nothing, now, schedule)!;
    expect(forecast.daysToLead).toBe(0);
    expect(forecast.leadDay).toBe("2026-12-16");
  });

  it("returns null when we are not on the board", () => {
    expect(forecastLead(board, "stranger", nothing, now, schedule)).toBeNull();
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