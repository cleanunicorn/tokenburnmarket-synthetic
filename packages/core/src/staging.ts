// Cost-only fixtures have a separate contract from signed Device usage.
import { z } from "zod";
import { KNOWN_MODELS } from "./market-templates";
import { UtcDaySchema } from "./sync";

export const STAGING_COST_PATH = "/api/staging/costs";

const stagingDay = z.strictObject({
  day: UtcDaySchema,
  modelCents: z.record(z.enum(KNOWN_MODELS), z.int().positive().max(1_000_000)),
});

export const StagingCostsSchema = z.strictObject({
  days: z.array(stagingDay).min(1).max(60).refine(
    (days) => days.every((row, i) => i === 0 || row.day > days[i - 1]!.day),
    "Expected distinct dates in ascending order",
  ),
});

export type StagingDay = z.infer<typeof stagingDay>;

export function stagingTotalCents(row: StagingDay): number {
  return Object.values(row.modelCents).reduce((sum, cents) => sum + cents, 0);
}
