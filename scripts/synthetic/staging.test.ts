import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STAGING_BATCH_DAYS, stagingTotalCents } from "@tokenburnmarket/core/staging";
import { shiftDay } from "./generator.ts";
import { commandStaging, stagingPlan } from "./staging.ts";

vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number) => vi.setSystemTime(Date.now() + ms),
}));

const secret = "s".repeat(32);
const post = vi.fn<typeof fetch>();
// The fixture is regenerated, so tests read its dates from the plan.
const plan = stagingPlan();
const lastDay = plan.at(-1)!.day;
const acceptAll = async (_url: unknown, init?: RequestInit) =>
  Response.json({ accepted: JSON.parse(String(init?.body)).days.length });
const postedDays = () => post.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).days.length as number);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T00:07:00.000Z"));
  vi.stubGlobal("fetch", post);
  vi.stubEnv("TBM_STAGING_SERVER", "https://staging.example");
  vi.stubEnv("TBM_STAGING_SECRET", secret);
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  post.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("staging cost daemon", () => {
  it("preserves the approved amounts to the cent, including when dates shift", () => {
    const cents = plan.map(stagingTotalCents);
    expect(plan[0].day).toBe("2026-12-17");
    expect(plan.map((row) => row.day)).toEqual(plan.map((_, i) => shiftDay("2026-12-17", i)));
    const shifted = stagingPlan("2028-02-28");
    expect(shifted[1].day).toBe("2028-02-29");
    expect(shifted.map(stagingTotalCents)).toEqual(cents);
  });

  it("never sends in preview, even if a destination or --run is present", async () => {
    await commandStaging([]);
    await commandStaging(["--once"]);
    await commandStaging(["--dry-run", "--run"]);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([undefined, "http://staging.example", "https://tokenburnmarket.vercel.app",
    "https://tokenburnmarket.vercel.app.", "https://user@staging.example", "https://staging.example/api/sync"])(
    "refuses an unsafe or missing origin %s", async (server) => {
      vi.stubEnv("TBM_SERVER", "https://other.example");
      vi.stubEnv("TBM_STAGING_SERVER", server);
      await expect(commandStaging(["--run", "--once"])).rejects.toThrow();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("refuses a missing staging secret with no fallback", async () => {
    vi.stubEnv("TBM_STAGING_SECRET", undefined);
    await expect(commandStaging(["--run", "--once"])).rejects.toThrow("TBM_STAGING_SECRET");
    expect(post).not.toHaveBeenCalled();
  });

  it("defers overdue fixtures outside UTC windows, including with --once", async () => {
    vi.setSystemTime(new Date(`${lastDay}T06:15:00Z`));
    await commandStaging(["--run", "--once"]);
    expect(post).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(`${lastDay}T11:00:00Z`));
    post.mockImplementation(acceptAll);
    await commandStaging(["--run"]);
    // Every overdue day goes out in the next slot, in batches the route accepts.
    expect(postedDays().reduce((a, b) => a + b, 0)).toBe(plan.length);
    expect(Math.max(...postedDays())).toBeLessThanOrEqual(STAGING_BATCH_DAYS);
    expect(post).toHaveBeenCalledTimes(Math.ceil(plan.length / STAGING_BATCH_DAYS));
    expect(new Date().toISOString()).toBe(`${lastDay}T12:07:00.000Z`);
  });

  it("retries in the next UTC slot, then waits for the final day", async () => {
    const dayBefore = plan.at(-2)!.day;
    vi.setSystemTime(new Date(`${dayBefore}T12:07:00Z`));
    vi.spyOn(console, "error").mockImplementation(() => {});
    let retriedAt: string | undefined;
    post.mockImplementation(acceptAll)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce(async (url, init) => {
        retriedAt = new Date().toISOString();
        return acceptAll(url, init);
      });
    await commandStaging(["--run"]);
    expect(retriedAt).toBe(`${dayBefore}T18:07:00.000Z`);
    expect(post.mock.calls[0][1]?.body).toBe(post.mock.calls[1][1]?.body);
    expect(JSON.parse(String(post.mock.calls.at(-1)![1]?.body))).toEqual({ days: plan.slice(-1) });
    expect(postedDays().slice(1).reduce((a, b) => a + b, 0)).toBe(plan.length);
    expect(new Date().toISOString()).toBe(`${lastDay}T00:07:00.000Z`);
  });

  it("only sends due days to the staging route using a dedicated credential", async () => {
    post.mockResolvedValueOnce(Response.json({ accepted: 2 }));
    await commandStaging(["--run", "--once"]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, options] = post.mock.calls[0];
    expect(String(url)).toBe("https://staging.example/api/staging/costs");
    expect(options).toMatchObject({
      method: "POST", redirect: "error", headers: { authorization: `Bearer ${secret}` },
    });
    expect(JSON.parse(String(options?.body))).toEqual({ days: plan.slice(0, 2) });
  });

  it("waits for the first scheduled time and fails on incomplete acknowledgements", async () => {
    vi.setSystemTime(new Date("2026-12-17T00:06:59Z"));
    await commandStaging(["--run", "--once"]);
    expect(post).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-12-17T00:07:00Z"));
    post.mockResolvedValueOnce(Response.json({ accepted: 0 }));
    await expect(commandStaging(["--run", "--once"])).rejects.toThrow("Incomplete");
  });
});
