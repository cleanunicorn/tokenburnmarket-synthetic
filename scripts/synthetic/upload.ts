import { createSignedSync, MAX_SYNC_DAYS, SYNC_TRIGGER_HEADER, type SyncDay, type SyncTrigger } from "@tokenburnmarket/core";
import type { SyntheticDevice } from "./device.ts";
import { isSyntheticModel } from "./generator.ts";

// Match the Collector's transport budget (packages/cli/src/sync.ts).
const MAX_PAYLOAD_BYTES = 3_500_000;
const ENVELOPE_BYTES = 512; // UUID, timestamp, version, signature and JSON wrapper

/** Keep rows intact and in order. Catch an oversized row before any page goes out. */
function pagesFor(days: readonly SyncDay[]): SyncDay[][] {
  const pages: SyncDay[][] = [];
  let page: SyncDay[] = [];
  let bytes = ENVELOPE_BYTES;
  for (const row of days) {
    if (!isSyntheticModel(row.model)) throw new Error(`Unknown synthetic model: ${row.model}`);
    const size = Buffer.byteLength(JSON.stringify(row)) + 1; // include the comma
    if (size + ENVELOPE_BYTES > MAX_PAYLOAD_BYTES) {
      throw new Error(`${row.day} ${row.model} exceeds the Sync request budget on its own`);
    }
    if (bytes + size > MAX_PAYLOAD_BYTES || page.length >= MAX_SYNC_DAYS) {
      pages.push(page);
      page = [];
      bytes = ENVELOPE_BYTES;
    }
    page.push(row);
    bytes += size;
  }
  if (page.length) pages.push(page);
  return pages;
}

interface Outcome {
  day: string;
  trustLevel: string;
}

/** Callers only advance the saved window after all pages succeed. */
export async function uploadSync(
  device: SyntheticDevice,
  days: readonly SyncDay[],
  timeoutMs: number,
  trigger: SyncTrigger = "scheduled",
): Promise<Outcome[]> {
  const pages = pagesFor(days);
  const outcomes: Outcome[] = [];
  for (const [index, page] of pages.entries()) {
    const signed = await createSignedSync(device.privateKey, {
      version: 1,
      deviceId: device.deviceId,
      sentAt: new Date().toISOString(),
      days: page,
    });
    const body = JSON.stringify(signed);
    if (Buffer.byteLength(body) > MAX_PAYLOAD_BYTES) throw new Error("Signed Sync exceeds the request budget");

    const response = await fetch(`${device.serverUrl}/api/sync`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${device.deviceToken}`,
        [SYNC_TRIGGER_HEADER]: trigger,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const label = `/api/sync page ${index + 1}/${pages.length}`;
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`${label} answered ${response.status}: ${detail.slice(0, 200)}`);
    }
    const result = await response.json() as { days?: Outcome[] };
    if (!Array.isArray(result.days) || result.days.length !== page.length) {
      throw new Error(`${label} returned incomplete results`);
    }
    outcomes.push(...result.days);
  }
  return outcomes;
}
