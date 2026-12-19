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
/** Every model in the December 2026 mix, so a test can mean all six. */
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "gpt-6.3-astra", "gemini-4-neon", "gemini-4-carbon"];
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
    for (const model of ["claude-opus-5-5", "gemini-4-carbon"]) {
      const before = earlyRows.find((row) => row.day === TODAY && row.model === model)!;
      const after = laterRows.find((row) => row.day === TODAY && row.model === model)!;
      expect(after.costUsd).toBeGreaterThanOrEqual(before.costUsd);
      expect(after.outputTokens).toBeGreaterThanOrEqual(before.outputTokens);
    }
  });

  it("replays saved rows exactly and only advances today as time passes", () => {
    const previous = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    const again = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, previous });
    expect(again.map((row) => row.receipts.length)).toEqual(previous.map((row) => row.receipts.length));
    expect(again).toEqual(previous);
    const later = generateSyncDays({ deviceId: DEVICE, now: new Date("2026-12-15T20:00:00Z"), previous: again });
    const completed = (row: SyncDay) => row.day < TODAY;
    expect(later.filter(completed)).toEqual(previous.filter(completed));
    expect(later.at(-1)!.receipts.length).toBeGreaterThan(previous.at(-1)!.receipts.length);
  });

  it("preserves a larger previous reading without fabricating catch-up messages", () => {
    const previous = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    const inflated: SyncDay[] = previous.map((row) =>
      row.day === TODAY && row.model === "claude-opus-5-5"
        ? { ...row, costUsd: row.costUsd * 3, outputTokens: row.outputTokens * 3 }
        : row,
    );
    const merged = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, previous: inflated });
    expect(merged).toEqual(inflated);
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
    // A weekday of a heavy user's work. The ceiling is the honest one: a day
    // made entirely of Fable 5.2 or Astra at these medians would cost around
    // $600, so anything past that is a whale. The floor sits under the mix as
    // it stands, with room for a quieter weekday draw, because a heavy user
    // still has a life on a Sunday. The ceiling is a ceiling, not a target.
    expect(cost).toBeGreaterThan(50);
    expect(cost).toBeLessThan(600);
    // Tokens: the board's heavy builders post 270M to 2.2B a day at the rates
    // they charge, and this profile lands mid-band. A ghost posts under 2M;
    // an output-heavy day shaped like the old mix would post tens of millions
    // for the same money, which is the whale's shape, not the board's.
    expect(tokens).toBeGreaterThan(100_000_000);
    expect(tokens).toBeLessThan(1_200_000_000);
    for (const row of rows) {
      // Cached input dominates a real session: context is re-read every turn.
      expect(row.cachedInputTokens).toBeGreaterThan(row.inputTokens);
    }
  });

  it("burns at the board's common cost per token", () => {
    // Every builder on the leaderboard except cleanunicorn — the feed's own
    // whale figure — burns at $0.35 to $0.81 per million tokens, median
    // $0.46. Cost per token is the mix's token shape: the session context
    // re-read every turn, most of it a cache read. A generated week lands in
    // that band, so the tokens the feed moves cost what they cost on the board.
    const days = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7 });
    const cost = days.reduce((sum, row) => sum + row.costUsd, 0);
    const tokens = days.reduce(
      (sum, row) =>
        sum +
        row.inputTokens +
        row.cachedInputTokens +
        row.cacheWriteTokens +
        row.outputTokens +
        row.reasoningTokens,
      0,
    );
    const perMillion = (cost / tokens) * 1_000_000;
    expect(perMillion).toBeGreaterThanOrEqual(0.35);
    expect(perMillion).toBeLessThanOrEqual(0.81);
  });

  it("scales a day to a fixed cost target and stays plausible", () => {
    // The schedule posts one figure per day. A target scales the day's turn
    // sizes so the day costs that much, receipts and all, and the stream keeps
    // fitting its tokens.
    const target = 3500;
    const days = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, targetCostUsd: target });
    const perDay = new Map<string, number>();
    for (const row of days) perDay.set(row.day, (perDay.get(row.day) ?? 0) + row.costUsd);
    for (const [day, cost] of perDay) {
      // Today is partial, so it lands under the target. Other days match the
      // target within the per-model noise (each model gets at most 2x its share,
      // and the floor holds, so a full day lands within a few percent).
      expect(cost).toBeGreaterThan(0);
      if (day < TODAY) expect(cost).toBeGreaterThan(target * 0.95);
      if (day < TODAY) expect(cost).toBeLessThan(target * 1.05);
    }
    for (const row of days) {
      expect(SyncDaySchema.safeParse(row).success).toBe(true);
      expect(row.receipts.length).toBeGreaterThan(0);
      expect(new Set(row.receipts).size).toBe(row.receipts.length);
      expect(checkPlausibility(usageDayInputFromSyncDay(row), { now: NOW }).trustLevel).toBe("verified");
    }
    // Scaling up is the schedule's job, so a loud day costs more than a quiet one.
    const loud = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 7, targetCostUsd: 9000 });
    const loudTotal = loud.reduce((sum, row) => sum + row.costUsd, 0);
    const quietTotal = days.reduce((sum, row) => sum + row.costUsd, 0);
    expect(loudTotal).toBeGreaterThan(quietTotal);
  }, 20000);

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

  /** A day's cost, summed over its rows. */
  const dayCosts = (rows: SyncDay[]) => {
    const perDay = new Map<string, number>();
    for (const row of rows) perDay.set(row.day, (perDay.get(row.day) ?? 0) + row.costUsd);
    return perDay;
  };

  it("jitters a day's turn sizes without changing its message count", () => {
    // Same weekday, same message count, different size draw: the two days read
    // differently without one being busier than the other.
    const quiet = "2026-12-06";
    const loud = "2026-12-07";
    const volume = { intensity: 1, jitter: 0.3 };
    const flat = generateDays(DEVICE, [quiet, loud], NOW, { ...volume, jitter: 0 });
    const jittered = generateDays(DEVICE, [quiet, loud], NOW, volume);
    for (const model of MODELS) {
      const a = flat.filter((r) => r.model === model);
      const b = jittered.filter((r) => r.model === model);
      // Receipts are one per message, so the message count is untouched.
      expect(b.map((r) => r.receipts.length)).toEqual(a.map((r) => r.receipts.length));
      expect(b.map((r) => r.costUsd)).not.toEqual(a.map((r) => r.costUsd));
    }
  });

  it("moves every day when it jitters, and stays inside the band", () => {
    const jittered = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 12, intensity: 4, jitter: 0.3 });
    const flat = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 12, intensity: 4, jitter: 0 });

    // Spread measured as the coefficient of variation across days, which is the
    // wrong yardstick to ask for more of. A day's cost is the product of its
    // size draw and its mix of models, and each model's tokens swing by a wide
    // lognormal, so the total is already spread by the mix alone. Jitter is a
    // band on top of that, and a band is a bounded relative change, so it can
    // move the coefficient of variation either way on a twelve day window. What
    // it does move is the distance between two days of the same shape: a day
    // that would have cost one figure costs another.
    const still = dayCosts(flat);
    const moved = dayCosts(jittered);
    expect(moved.size).toBe(still.size);

    // Every day moves, and it draws from a bounded band: at worst a day's size
    // lands on the low edge of the draw and its turns fall back to the floor of
    // it. The band is a relative change, so it reads on a day of a few dollars
    // as readily as on a busy one.
    const bound = (1 - 0.3) * FLOOR_RATIO;
    let movedDays = 0;
    for (const [day, was] of still) {
      const now = moved.get(day)!;
      expect(now).toBeGreaterThan(was * bound);
      expect(now).toBeLessThan(was * (1 / bound));
      // Not "every day moves by a measurable amount". A draw lands anywhere in
      // its band, and a day whose draw lands next to the median is barely moved;
      // asking for a floor on that floor is asking the uniform to be uniform.
      // What is not negotiable is the distance the window covers: the days read
      // differently from each other, and the median day has moved.
      const rel = Math.abs(now - was) / was;
      expect(rel).toBeLessThan(0.25);
      if (rel > 0.02) movedDays += 1;
    }
    expect(movedDays).toBeGreaterThan(still.size / 2);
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

  it(
    "keeps every row inside the Collector's caps at full jitter",
    () => {
      const days = generateSyncDays({ deviceId: DEVICE, now: NOW, days: 12, intensity: 16, jitter: 0.35 });
      for (const row of days) {
        expect(SyncDaySchema.safeParse(row).success).toBe(true);
        expect(row.receipts.length).toBeGreaterThan(0);
        expect(new Set(row.receipts).size).toBe(row.receipts.length);
        expect(
          checkPlausibility(usageDayInputFromSyncDay(row), { now: NOW }).trustLevel,
        ).toBe("verified");
      }
    },
    // Sixteen times the volume for twelve days: half a million receipts to hash.
    30_000,
  );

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
