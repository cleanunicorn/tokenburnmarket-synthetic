import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KNOWN_MODELS } from "@tokenburnmarket/core";
import { saveStagingCosts } from "@/lib/staging-costs";
import { POST } from "./route";

vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@/lib/staging-costs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/staging-costs")>(),
  saveStagingCosts: vi.fn(),
}));

const secret = "s".repeat(32);
const modelCents = Object.fromEntries(KNOWN_MODELS.map((model) => [model, 12345]));
const day = { day: "2026-12-17", modelCents };
function submit(days: unknown[], token = secret) {
  return POST(new Request("https://staging.example/api/staging/costs", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ days }),
  }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T00:07:00Z"));
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("TBM_STAGING_ENABLED", "1");
  vi.stubEnv("TBM_STAGING_SECRET", secret);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("requires opt-in and rejects Vercel production, missing secrets and wrong tokens", async () => {
  expect((await submit([day], "x".repeat(32))).status).toBe(401);
  vi.stubEnv("TBM_STAGING_ENABLED", undefined);
  expect((await submit([day])).status).toBe(404);
  vi.stubEnv("TBM_STAGING_ENABLED", "1");
  vi.stubEnv("VERCEL_ENV", "production");
  expect((await submit([day])).status).toBe(404);
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("TBM_STAGING_SECRET", undefined);
  expect((await submit([day])).status).toBe(404);
  expect(saveStagingCosts).not.toHaveBeenCalled();
});

it("rejects malformed, duplicate, incomplete, obsolete and future data before any write", async () => {
  for (const days of [
    [], [day, day], [{ ...day, day: "2026-12-19" }], [{ ...day, receipts: [] }],
    [{ ...day, modelCents: {} }], [{ ...day, modelCents: { ...modelCents, obsolete: 1 } }],
    [{ ...day, modelCents: { ...modelCents, [KNOWN_MODELS[0]]: 1.5 } }],
  ]) {
    expect((await submit(days)).status).toBe(400);
  }
  expect(saveStagingCosts).not.toHaveBeenCalled();
});

it("writes a complete batch only to the fixture store", async () => {
  const response = await submit([day]);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ accepted: 1 });
  expect(saveStagingCosts).toHaveBeenCalledWith([day]);
});
