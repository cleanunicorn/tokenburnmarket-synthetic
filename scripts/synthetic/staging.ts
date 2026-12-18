import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { nextSyncSlot, UtcDaySchema } from "@tokenburnmarket/core";
import {
  STAGING_BATCH_DAYS,
  STAGING_COST_PATH,
  StagingScheduleSchema,
  stagingTotalCents,
  type StagingDay,
} from "@tokenburnmarket/core/staging";
import { shiftDay } from "./generator.ts";
import { inSyncSlot, nextWakeAt, SLOT_OFFSET_MS } from "./schedule.ts";

// The approved cost simulation is independent of live device keys, usage and receipts.
export function stagingPlan(startDay?: string): StagingDay[] {
  const file = new URL("./staging-costs.json", import.meta.url);
  const days = StagingScheduleSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  if (startDay === undefined) return days;
  UtcDaySchema.parse(startDay);
  return days.map((row, i) => ({ ...row, day: shiftDay(startDay, i) }));
}

function destination() {
  const server = process.env.TBM_STAGING_SERVER?.trim();
  const secret = process.env.TBM_STAGING_SECRET?.trim();
  if (!server || !secret || secret.length < 32) {
    throw new Error("Set TBM_STAGING_SERVER and a dedicated TBM_STAGING_SECRET of at least 32 characters.");
  }
  const url = new URL(server);
  const host = url.hostname.replace(/\.$/, "");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(host);
  if (
    host === "tokenburnmarket.vercel.app" ||
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username || url.password || url.search || url.hash || url.pathname !== "/"
  ) {
    throw new Error("Expected an isolated HTTPS staging origin or local development server.");
  }
  return { url: new URL(STAGING_COST_PATH, url), secret };
}

async function postCosts(target: ReturnType<typeof destination>, days: StagingDay[]) {
  const response = await fetch(target.url, {
    method: "POST",
    headers: { authorization: `Bearer ${target.secret}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ days }),
  });
  if (!response.ok) throw new Error(`Staging server returned HTTP ${response.status}`);
  const result = await response.json() as { accepted?: number };
  if (result.accepted !== days.length) throw new Error("Incomplete staging acknowledgement");
}

const scheduledAt = (row: StagingDay) => Date.parse(`${row.day}T00:00:00Z`) + SLOT_OFFSET_MS;

export async function commandStaging(args: string[]): Promise<void> {
  const start = args.find((arg) => arg.startsWith("--start-day="));
  for (const arg of args) {
    if (!["--run", "--dry-run", "--once", "--staging"].includes(arg) && arg !== start) {
      throw new Error(`Unsupported staging option: ${arg.split("=")[0]}`);
    }
  }
  const days = stagingPlan(start?.slice("--start-day=".length));
  const once = args.includes("--once");
  if (args.includes("--dry-run") || !args.includes("--run")) {
    const total = days.reduce((sum, day) => sum + stagingTotalCents(day), 0);
    for (const day of days) console.log(`${day.day}  $${(stagingTotalCents(day) / 100).toFixed(2)}`);
    console.log(`Preview only. ${days.length} days, average $${(total / days.length / 100).toFixed(2)} per day.`);
    return;
  }

  // Replaying due dates on restart is safe because the staging store keys by day.
  const target = destination();
  let next = 0;
  while (next < days.length) {
    const now = Date.now();
    const due = scheduledAt(days[next]!);
    if (now < due || !inSyncSlot(new Date(now))) {
      const wake = now < due ? due : nextWakeAt(new Date(now));
      if (once) {
        console.log(`Next staging wake-up: ${new Date(wake).toISOString()}`);
        return;
      }
      // Limit long waits for fixtures with a start date far in the future.
      await sleep(Math.min(wake - now, 24 * 3_600_000));
      continue;
    }
    let end = next + 1;
    while (end < days.length && end - next < STAGING_BATCH_DAYS && scheduledAt(days[end]!) <= now) end++;
    try {
      await postCosts(target, days.slice(next, end));
      console.log(`Staging accepted ${end - next} day(s) through ${days[end - 1]!.day}.`);
      next = end;
    } catch (error) {
      if (once) throw error;
      console.error("Staging upload failed. Retrying in the next UTC slot.", (error as Error).message);
      await sleep(nextSyncSlot(new Date(now)).getTime() + SLOT_OFFSET_MS - Date.now());
    }
    if (once) return;
  }
}
