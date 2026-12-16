import { timingSafeEqual } from "node:crypto";
import { StagingCostsSchema } from "@tokenburnmarket/core/staging";
import { revalidateTag } from "next/cache";
import { saveStagingCosts, stagingEnabled } from "@/lib/staging-costs";

export async function POST(request: Request) {
  const secret = process.env.TBM_STAGING_SECRET?.trim();
  if (!stagingEnabled() || !secret || secret.length < 32) {
    return Response.json({ error: "disabled" }, { status: 404 });
  }

  const expected = Buffer.from(`Bearer ${secret}`);
  const offered = Buffer.from(request.headers.get("authorization") ?? "");
  if (expected.length !== offered.length || !timingSafeEqual(expected, offered)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = StagingCostsSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success || parsed.data.days.at(-1)!.day > new Date().toISOString().slice(0, 10)) {
    return Response.json({ error: "invalid_staging_costs" }, { status: 400 });
  }

  await saveStagingCosts(parsed.data.days);
  revalidateTag("leaderboard", { expire: 0 });
  return Response.json({ accepted: parsed.data.days.length });
}
