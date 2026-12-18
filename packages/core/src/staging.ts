// Cost-only fixtures have a separate contract from signed Device usage.
import { z } from "zod";
import { KNOWN_MODELS } from "./market-templates";
import { UtcDaySchema } from "./sync";

export const STAGING_COST_PATH = "/api/staging/costs";

const stagingDay = z.strictObject({
  day: UtcDaySchema,
  modelCents: z.record(z.enum(KNOWN_MODELS), z.int().positive().max(1_000_000)),
});

// One POST carries at most this many days; a schedule may be longer and is
// sent in batches.
export const STAGING_BATCH_DAYS = 60;

const ascendingDays = (max?: number) => {
  const days = z.array(stagingDay).min(1);
  return (max === undefined ? days : days.max(max)).refine(
    (rows) => rows.every((row, i) => i === 0 || row.day > rows[i - 1]!.day),
    "Expected distinct dates in ascending order",
  );
};

// The approved schedule file: any length, distinct ascending days.
export const StagingScheduleSchema = ascendingDays();

// One upload to the staging endpoint.
export const StagingCostsSchema = z.strictObject({ days: ascendingDays(STAGING_BATCH_DAYS) });

export type StagingDay = z.infer<typeof stagingDay>;

export function stagingTotalCents(row: StagingDay): number {
  return Object.values(row.modelCents).reduce((sum, cents) => sum + cents, 0);
}
