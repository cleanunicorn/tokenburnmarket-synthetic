import { and, gte, lte, sql } from "drizzle-orm";
import { stagingTotalCents, type StagingDay } from "@tokenburnmarket/core/staging";
import { db } from "@/db";
import { stagingCosts } from "@/db/schema";
import type { BoardEntry, DayRange } from "./leaderboard";

export function stagingEnabled(): boolean {
  return process.env.TBM_STAGING_ENABLED === "1" && process.env.VERCEL_ENV !== "production";
}

// One atomic statement, including when a restarted daemon replays a batch.
export async function saveStagingCosts(days: StagingDay[]) {
  await db.insert(stagingCosts)
    .values(days.map((day) => ({ ...day, totalCents: stagingTotalCents(day) })))
    .onConflictDoUpdate({
      target: stagingCosts.day,
      set: {
        modelCents: sql`excluded.model_cents`,
        totalCents: sql`excluded.total_cents`,
      },
    });
}

export async function stagingEntry(range: DayRange): Promise<BoardEntry | null> {
  const [row] = await db.select({ cents: sql<number>`sum(${stagingCosts.totalCents})` })
    .from(stagingCosts)
    .where(and(
      range.start ? gte(stagingCosts.day, range.start) : undefined,
      lte(stagingCosts.day, range.end),
    ));
  if (!row?.cents) return null;
  return {
    builderId: "staging:synthetic",
    handle: "Synthetic test",
    synthetic: true,
    avatarUrl: null,
    costUsd: Number(row.cents) / 100,
    creditsWon: 0,
    totalTokens: 0,
    verifiedCostUsd: 0,
    reported: false,
  };
}
