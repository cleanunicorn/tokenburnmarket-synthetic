import { describe, expect, it } from "vitest";
import {
  checkPlausibility,
  SyncDaySchema,
  SyncPayloadSchema,
  usageDayInputFromSyncDay,
  type SyncDay,
} from "@tokenburnmarket/core";
import { FLOOR_RATIO, generateDays, generateSyncDays, shiftDay, utcDay } from "./generator.ts";

const DEVICE = "3f9c1b2e-6a44-4c11-9d2f-8ab12e6f0d3c";
const NOW = new Date("2026-12-15T14:32:00.000Z");
const TODAY = "2026-12-15";
const YESTERDAY = "2026-12-14";

describe("generateSyncDays", () => {
  it("is deterministic for the same device, day and hour", () => {
    const a = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    const b = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    expect(a).toEqual(b);
  });

  it("carries seven complete days plus yesterday and today, oldest first", () => {
    const days = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    const unique = [...new Set(days.map((row) => row.day))];
    expect(unique).toEqual([
      shiftDay(TODAY, -8),
      shiftDay(TODAY, -7),
      shiftDay(TODAY, -6),
      shiftDay(TODAY, -5),
      shiftDay(TODAY, -4),
      shiftDay(TODAY, -3),
      shiftDay(TODAY, -2),
      YESTERDAY,
      TODAY,
    ]);
    const sorted = [...days].sort(
      (a, b) =>
        a.day.localeCompare(b.day) ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );
    expect(days.map((d) => `${d.day} ${d.model}`)).toEqual(sorted.map((d) => `${d.day} ${d.model}`));
  });

  it("produces rows that satisfy the server's schemas and plausibility checks", () => {
    const days = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    for (const row of days) {
      expect(SyncDaySchema.safeParse(row).success).toBe(true);
      const verdict = checkPlausibility(usageDayInputFromSyncDay(row), { now: NOW });
      expect(verdict.trustLevel).toBe("verified");
      expect(verdict.reasons).toEqual([]);
    }
    expect(
      SyncPayloadSchema.safeParse({ version: 1, deviceId: DEVICE, sentAt: NOW.toISOString(), days }).success,
    ).toBe(true);
  });

  it("never lowers a day when a later reading is merged in", () => {
    // The same day generated at an earlier hour must never exceed a later one.
    const early = new Date("2026-12-15T04:00:00.000Z");
    const later = new Date("2026-12-15T20:00:00.000Z");
    const earlyRows = generateSyncDays({ deviceId: DEVICE, now: early, days: 7 });
    const laterRows = generateSyncDays({ deviceId: DEVICE, now: later, days: 7 });
    for (const model of ["claude-opus-5", "gpt-5.6-sol"]) {
      const before = earlyRows.find((row) => row.day === TODAY && row.model === model)!;
      const after = laterRows.find((row) => row.day === TODAY && row.model === model)!;
      expect(after.costUsd).toBeGreaterThanOrEqual(before.costUsd);
      expect(after.outputTokens).toBeGreaterThanOrEqual(before.outputTokens);
    }
  });

  it("merges a previous upload so a re-sync only grows", () => {
    const previous = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    // A later run at the same hour, told about the earlier one: nothing falls.
    const again = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, previous });
    const key = (row: SyncDay) => `${row.day} ${row.model}`;
    const sent = new Map(previous.map((row) => [key(row), row]));
    expect(again.map(key).sort()).toEqual(previous.map(key).sort());
    for (const row of again) {
      const was = sent.get(key(row))!;
      expect(row.costUsd).toBeGreaterThanOrEqual(was.costUsd);
      expect(row.outputTokens).toBeGreaterThanOrEqual(was.outputTokens);
      expect(row.inputTokens).toBeGreaterThanOrEqual(was.inputTokens);
      expect(row.receipts.length).toBeGreaterThanOrEqual(was.receipts.length);
      for (const receipt of was.receipts) expect(row.receipts).toContain(receipt);
    }

    // A bigger previous reading survives the merge instead of being replaced.
    const inflated: SyncDay[] = previous.map((row) =>
      row.day === TODAY && row.model === "claude-opus-5"
        ? { ...row, costUsd: row.costUsd * 3, outputTokens: row.outputTokens * 3 }
        : row,
    );
    const merged = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, previous: inflated });
    const row = merged.find((r) => r.day === TODAY && r.model === "claude-opus-5")!;
    // The catch-up turns land on top of the draw, so the row is at least what
    // was claimed. It is not pinned to the claim: a row that grew on its own
    // keeps its own growth, which is the only way a growing day grows.
    expect(row.costUsd).toBeGreaterThanOrEqual(inflated.find((r) => r.day === TODAY && r.model === "claude-opus-5")!.costUsd);
    expect(row.outputTokens).toBeGreaterThanOrEqual(
      inflated.find((r) => r.day === TODAY && r.model === "claude-opus-5")!.outputTokens,
    );
  });

  it("looks like a heavy user, not a whale or a ghost", () => {
    const rows = generateDays(DEVICE, [YESTERDAY], NOW);
    const cost = rows.reduce((sum, row) => sum + row.costUsd, 0);
    const tokens = rows.reduce(
      (sum, row) =>
        sum +
        row.inputTokens +
        row.cachedInputTokens +
        row.cacheWriteTokens +
        row.outputTokens +
        row.reasoningTokens,
      0,
    );
    expect(cost).toBeGreaterThan(100);
    expect(cost).toBeLessThan(600);
    expect(tokens).toBeGreaterThan(2_500_000);
    expect(tokens).toBeLessThan(200_000_000);
    for (const row of rows) {
      // Cached input dominates a real session: context is re-read every turn.
      expect(row.cachedInputTokens).toBeGreaterThan(row.inputTokens);
    }
  });

  it("scales volume with the intensity option and stays plausible at any of them", () => {
    const base = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    const loud = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, intensity: 8 });

    const baseCost = base.reduce((sum, row) => sum + row.costUsd, 0);
    const loudCost = loud.reduce((sum, row) => sum + row.costUsd, 0);
    expect(loudCost).toBeGreaterThan(baseCost * 6);

    for (const row of loud) {
      expect(SyncDaySchema.safeParse(row).success).toBe(true);
      // Receipts scale with messages, so the stream keeps fitting its tokens.
      expect(row.receipts.length).toBeLessThanOrEqual(50_000);
      const verdict = checkPlausibility(usageDayInputFromSyncDay(row), { now: NOW });
      expect(verdict.trustLevel).toBe("verified");
    }
  });

  it("jitters a day's turn sizes without changing its message count", () => {
    // Same weekday, same message count, different size draw: the two days read
    // differently without one being busier than the other.
    const quiet = "2026-12-06";
    const loud = "2026-12-07";
    const volume = { intensity: 1, jitter: 0.3 };
    const flat = generateDays(DEVICE, [quiet, loud], NOW, { ...volume, jitter: 0 });
    const jittered = generateDays(DEVICE, [quiet, loud], NOW, volume);
    for (const [model] of [["claude-opus-5"], ["claude-sonnet-4-6"], ["claude-haiku-4-5"], ["gpt-5.6-sol"]] as const) {
      const a = flat.filter((r) => r.model === model);
      const b = jittered.filter((r) => r.model === model);
      // Receipts are one per message, so the message count is untouched.
      expect(b.map((r) => r.receipts.length)).toEqual(a.map((r) => r.receipts.length));
      expect(b.map((r) => r.costUsd)).not.toEqual(a.map((r) => r.costUsd));
    }
  });

  it("spreads the days out, the way a week of work does", () => {
    const jittered = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 12, intensity: 4, jitter: 0.3 });
    const flat = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 12, intensity: 4, jitter: 0 });

    // Spread measured as the coefficient of variation across days. Max over min
    // would be the wrong yardstick: the weekday profile already spans a factor
    // of ten, and a light day can land on the quietest weekend.
    const spread = (rows: SyncDay[]) => {
      const perDay = new Map<string, number>();
      for (const row of rows) perDay.set(row.day, (perDay.get(row.day) ?? 0) + row.costUsd);
      const figures = [...perDay.values()];
      const mean = figures.reduce((sum, n) => sum + n, 0) / figures.length;
      const variance = figures.reduce((sum, n) => sum + (n - mean) ** 2, 0) / figures.length;
      return Math.sqrt(variance) / mean;
    };
    // Jitter spreads the days wider...
    expect(spread(jittered)).toBeGreaterThan(spread(flat));
    // ...and it draws from a bounded band: at worst a day's size lands on the
    // low edge of the draw and its turns fall back to the floor of it.
    const bound = (1 - 0.3) * FLOOR_RATIO;
    for (const day of new Set(flat.map((row) => row.day))) {
      const was = flat.filter((row) => row.day === day).reduce((sum, row) => sum + row.costUsd, 0);
      const now = jittered.filter((row) => row.day === day).reduce((sum, row) => sum + row.costUsd, 0);
      expect(now).toBeGreaterThan(was * bound);
      expect(now).toBeLessThan(was * (1 / bound));
    }
  });

  it(
    "never lowers a day that was already sent, whatever the jitter draw",
    () => {
    // The daemon re-derives today and yesterday at every Sync. Across the hours
    // of one day, at jitters that swing hard, a figure already sent must stand.
    const hours = [3, 8, 13, 18, 22];
    const jitters = [0, 0.12, 0.3];
    const key = (row: { day: string; model: string }) => `${row.day} ${row.model}`;
    let previous: SyncDay[] | undefined;
    let compared = 0;

    for (const hour of hours) {
      for (const jitter of jitters) {
        const now = new Date(`2026-12-15T${String(hour).padStart(2, "0")}:00:00.000Z`);
        const days = generateSyncDays({ deviceId: DEVICE, now, days: 7, intensity: 4, jitter, previous });
        const sent = new Map((previous ?? []).map((row) => [key(row), row]));
        for (const row of days) {
          const was = sent.get(key(row));
          if (!was) continue;
          compared += 1;
          expect(row.costUsd).toBeGreaterThanOrEqual(was.costUsd);
          expect(row.outputTokens).toBeGreaterThanOrEqual(was.outputTokens);
          expect(row.inputTokens).toBeGreaterThanOrEqual(was.inputTokens);
          expect(row.cachedInputTokens).toBeGreaterThanOrEqual(was.cachedInputTokens);
          expect(row.reasoningTokens).toBeGreaterThanOrEqual(was.reasoningTokens);
        }
        previous = days;
      }
    }
      expect(compared).toBeGreaterThan(100);
    },
    // Fifteen Syncs over a day, each rebuilding the whole window.
    60_000,
  );

  it("keeps every row inside the Collector's caps at full jitter", () => {
    const days = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 12, intensity: 16, jitter: 0.35 });
    for (const row of days) {
      expect(SyncDaySchema.safeParse(row).success).toBe(true);
      expect(row.receipts.length).toBeGreaterThan(0);
      expect(new Set(row.receipts).size).toBe(row.receipts.length);
      expect(
        checkPlausibility(usageDayInputFromSyncDay(row), { now: NOW }).trustLevel,
      ).toBe("verified");
    }
  });

  it("differs between devices, the way two people differ", () => {
    const other = generateSyncDays({
      deviceId: "9c02f7d1-11bb-4f0e-8c3a-77d0e2b9a4f1",
      now: NOW,
      days: 7,
    });
    const mine = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    expect(other.map((r) => `${r.day} ${r.costUsd}`)).not.toEqual(mine.map((r) => `${r.day} ${r.costUsd}`));
  });
});

describe("shiftDay", () => {
  it("crosses month and year boundaries", () => {
    expect(shiftDay("2026-01-01", -1)).toBe("2025-12-31");
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
    expect(shiftDay("2028-02-29", 1)).toBe("2028-03-01");
  });

  it("formats a day like the Collector does", () => {
    expect(utcDay(new Date("2026-12-15T23:59:59.000Z"))).toBe("2026-12-15");
  });
});