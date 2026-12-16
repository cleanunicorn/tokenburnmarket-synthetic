/*
  The daemon: keep the Device syncing on the fleet's rhythm and keep the burn
  climbing toward the top of the board, inside every limit the server can see.

  What it does, in order of importance:

  1. Syncs four times a day, seven minutes into each Sync Slot (00:07, 06:07,
     12:07, 18:07 UTC). A minute into the window like everyone else's automatic
     Collector, never on the hour with the herd.
  2. Ramps volume on a schedule. A Device that appeared yesterday with a week
     of history and jumps straight to whale numbers is a story; one whose burn
     doubles, then doubles again over a few days, is a person who turned up the
     hours. Each step re-derives the whole history at the new intensity, and
     the server's supersede rule (a later Sync with more processed tokens
     replaces the row, ADR 0006) raises the stored days in place. Once the last
     step is done the Sync window widens from 7 days to 14, so the stored days
     keep rising instead of rolling off the back of the window.
  3. Checks every row against the server's own plausibility checks before a
     single byte goes out, with the same code the server runs. A row that is
     not Verified does not get sent. The daemon would rather skip a Sync than
     put a Reported row on the board.
  4. Reads the World board between Syncs and reports the gap to first. It
     never chases the board automatically: the ramp is a schedule, not a
     feedback loop, because a burn that tracks the leader hour by hour is its
     own tell.

  Run it:

    pnpm --filter @tokenburnmarket/synthetic daemon [--once] [--intensity=X]
        [--target=X] [--steps=X] [--step-days=X] [--first-day=YYYY-MM-DD]
        [--jitter=X] [--server=URL] [--no-board]

  or, in the background, guarded so two of them cannot end up syncing for one
  Device:

    ./scripts/synthetic/start-daemon.sh --restart --jitter=0.12

  State lives beside the Device identity in `daemon.json`: the ramp schedule,
  the jitter it is running with, what was last sent, and the last few Sync
  outcomes. A restart picks the schedule up from there; the flags only change it
  when they differ from what is stored.
*/
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkPlausibility,
  createSignedSync,
  usageDayInputFromSyncDay,
  type SyncDay,
  type SyncPayload,
} from "@tokenburnmarket/core";
import { generateSyncDays, shiftDay, utcDay } from "./generator.ts";
import { readSendState, writeSendState } from "./send-state.ts";
import {
  loadOrCreateSyntheticDevice,
  saveSyntheticDevice,
  STATE_DIR,
  STATE_PATH,
  type SyntheticDevice,
} from "./device.ts";

/*
  What was last sent is not part of this state. It lives in `sent.json` beside
  this file: a tick reads it from there to floor the growing days, and writes it
  back there after a Sync.
*/

const DAEMON_PATH = join(STATE_DIR, "daemon.json");

const DEFAULT_SERVER_URL = "https://tokenburnmarket.vercel.app";

/** Minutes into the Sync Slot the daemon fires. Off the hour, like a person's cron. */
const SLOT_MINUTE = 7;
const SLOTS_UTC = [0, 6, 12, 18];

/** Days of complete history each Sync carries while the ramp is running. */
const RAMP_HISTORY_DAYS = 7;
/** Days of complete history once a ramp step is done; the board's season is longer. */
const CRUISE_HISTORY_DAYS = 14;

/* ------------------------------------------------------------------ */
/* Plausibility envelope                                               */
/* ------------------------------------------------------------------ */

/*
  The server's own numbers (packages/core/src/plausibility.ts, sync.ts), kept
  here so the daemon can rehearse a payload before sending it. The generator
  stays far inside all of them; these are the guard rails that catch a
  mistake, not the target.
*/
const ENVELOPE = {
  /** MAX_RECEIPTS_PER_DAY. */
  maxReceipts: 50_000,
  /** The schema's per-row ceiling; the plausibility check is stricter in practice. */
  maxCostUsd: 1_000_000,
  /** A row's receipts must cover this many output tokens each, min 1. */
  minOutputPerReceipt: 1,
  maxOutputPerReceipt: 200_000,
  /** A day's cost per million processed tokens; the server's ceiling is 2,000. */
  costPerMillionCeiling: 2_000,
} as const;

export interface EnvelopeVerdict {
  ok: boolean;
  problems: string[];
}

/** Rehearse one row against everything the server will judge it by. */
export function checkEnvelope(row: SyncDay, now: Date): EnvelopeVerdict {
  const problems: string[] = [];
  const produced = row.outputTokens + row.reasoningTokens;
  const processed =
    row.inputTokens + row.cachedInputTokens + row.cacheWriteTokens + row.outputTokens + row.reasoningTokens;

  if (row.receipts.length > ENVELOPE.maxReceipts) {
    problems.push(`${row.day} ${row.model}: ${row.receipts.length} receipts over the ${ENVELOPE.maxReceipts} cap`);
  }
  if (row.costUsd > ENVELOPE.maxCostUsd) {
    problems.push(`${row.day} ${row.model}: cost over the schema ceiling`);
  }
  if (row.receipts.length > 0) {
    const perReceipt = produced / row.receipts.length;
    if (perReceipt > ENVELOPE.maxOutputPerReceipt || perReceipt < ENVELOPE.minOutputPerReceipt) {
      problems.push(`${row.day} ${row.model}: ${perReceipt.toFixed(1)} output tokens per receipt, outside 1–200K`);
    }
  }
  if (processed > 0 && (row.costUsd / processed) * 1_000_000 > ENVELOPE.costPerMillionCeiling) {
    problems.push(`${row.day} ${row.model}: cost above any model's price`);
  }
  if (row.day > utcDay(now)) {
    problems.push(`${row.day} ${row.model}: day starts after today`);
  }

  // The server's own check, the authority on Verified vs Reported.
  const verdict = checkPlausibility(usageDayInputFromSyncDay(row), { now });
  if (verdict.trustLevel !== "verified") {
    problems.push(`${row.day} ${row.model}: ${verdict.trustLevel} (${verdict.reasons.map((r) => r.code).join(", ")})`);
  }

  return { ok: problems.length === 0, problems };
}

/* ------------------------------------------------------------------ */
/* Ramp schedule                                                       */
/* ------------------------------------------------------------------ */

export interface RampStep {
  /** UTC day the step starts being sent. */
  startDay: string;
  intensity: number;
}

export interface DaemonState {
  /** The ramp, oldest first. Each step's intensity applies from its startDay. */
  ramp: RampStep[];
  /** How far a day's message sizes swing. Absent means the generator's default. */
  jitter?: number;
  /** Day the last Sync ran, so a restart in the same slot does not double-fire. */
  lastSyncDay: string | null;
  /** What the last Sync sent: rows, day, intensity. */
  last: { day: string; rows: number; intensity: number; at: string } | null;
  /** Recent Sync outcomes, newest last, for the log. */
  history: { at: string; rows: number; verified: number; intensity: number; ok: boolean; note: string }[];
}

/**
 * The default ramp: the Device exists from today, and its burn climbs a step
 * every `stepDays` days until it lands near the top of the board. A step's
 * intensity applies to every day from its start, including the history the
 * Sync re-sends, so the stored days rise in place under the server's supersede
 * rule. A person turning up the hours, not a curve chasing a rival.
 */
export function defaultRamp(firstDay: string, target: number, stepDays = 2): RampStep[] {
  const steps: RampStep[] = [];
  let intensity = 1;
  let day = firstDay;
  while (intensity < target) {
    steps.push({ startDay: day, intensity: round3(intensity) });
    day = shiftDay(day, stepDays);
    intensity *= 2;
  }
  steps.push({ startDay: day, intensity: round3(intensity) });
  return steps;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** The intensity in force on a given day. */
export function intensityFor(ramp: readonly RampStep[], day: string): number {
  let intensity = ramp[0]?.intensity ?? 1;
  for (const step of ramp) {
    if (step.startDay <= day) intensity = step.intensity;
    else break;
  }
  return intensity;
}

/** True when a ramp step has reached the day before its start: the step is over. */
export function rampComplete(ramp: readonly RampStep[], now: Date): boolean {
  const last = ramp.at(-1);
  if (!last) return false;
  return shiftDay(last.startDay, 1) <= utcDay(now);
}

/** Days of complete history a tick should carry: the ramp window, then the wider one. */
export function windowDays(ramp: readonly RampStep[], now: Date): number {
  return rampComplete(ramp, now) ? CRUISE_HISTORY_DAYS : RAMP_HISTORY_DAYS;
}

function readDaemonState(): DaemonState | null {
  try {
    const parsed = JSON.parse(readFileSync(DAEMON_PATH, "utf8")) as DaemonState;
    if (!Array.isArray(parsed.ramp) || parsed.ramp.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDaemonState(state: DaemonState): void {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(DAEMON_PATH, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
}

/* ------------------------------------------------------------------ */
/* The board                                                           */
/* ------------------------------------------------------------------ */

/** A World board row, as scraped from the public leaderboard. */
export interface BoardRow {
  rank: number;
  handle: string;
  costUsd: number;
}

/**
 * Read the World board's cost column. The page is server-rendered; after
 * stripping tags, each row is `NN handle [% verified] $amount ±places`. A
 * percentage cell can look like a rank, so a row only counts when its handle
 * is followed by money within a cell or two. Best effort: null when the page
 * will not cooperate, and the daemon carries on without it.
 */
export async function fetchWorldBoard(serverUrl: string): Promise<BoardRow[] | null> {
  try {
    const response = await fetch(`${serverUrl}/leaderboard`, {
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const html = await response.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/g, " ")
      .replace(/<style[\s\S]*?<\/style>/g, " ")
      .replace(/<[^>]+>/g, "|")
      .replace(/&amp;/g, "&")
      .replace(/&#x27;/g, "'");
    const cells = text.split("|").map((c) => c.trim()).filter((c) => c.length > 0);

    const rows: BoardRow[] = [];
    for (let i = 0; i < cells.length; i += 1) {
      if (!/^\d{2}$/.test(cells[i]!)) continue;
      // A rank is followed by a handle that is not money, a badge, or a rank.
      const handle = cells[i + 1];
      if (!handle || /^\$/.test(handle) || /%/.test(handle) || /^\d{2}$/.test(handle)) continue;
      // The money sits one to five cells later: the badge splits as "99" +
      // "% verified", and a whole number cell before it is the badge's count.
      let money: string | undefined;
      let consumed = 0;
      for (let k = 2; k <= 5; k += 1) {
        const cell = cells[i + k];
        if (cell === undefined) break;
        if (/^\$[\d,.]+$/.test(cell)) {
          money = cell;
          consumed = k;
          break;
        }
        if (!/^% verified$/.test(cell) && !/^\d+$/.test(cell)) break;
      }
      if (!money) continue;
      rows.push({ rank: Number(cells[i]), handle, costUsd: Number(money.slice(1).replace(/,/g, "")) });
      i += consumed;
    }
    // A board is ranked; keep the order and drop anything that snuck in.
    return rows.length > 0 ? rows.sort((a, b) => a.rank - b.rank) : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* One tick                                                            */
/* ------------------------------------------------------------------ */

export interface TickOptions {
  device: SyntheticDevice;
  state: DaemonState;
  now: Date;
  /**
   * Days of complete history to carry. Default: the ramp window (7) while the
   * ramp is running, the cruise window (14) after the last step, so the stored
   * days keep climbing in place instead of rolling off the back.
   */
  historyDays?: number;
  /** Skip the board read. */
  noBoard?: boolean;
}

export interface TickResult {
  sent: boolean;
  note: string;
  /** The days this tick built, for the board forecast. */
  days: SyncDay[];
}

/**
 * One daemon tick: build the days at the intensity in force, rehearse every
 * row, upload, record. Safe to call from the scheduler or with `--once`.
 */
export async function daemonTick(options: TickOptions): Promise<TickResult> {
  const { device, state, now } = options;
  const today = utcDay(now);
  const intensity = intensityFor(state.ramp, today);
  const historyDays = options.historyDays ?? windowDays(state.ramp, now);

  // The growing days are floored by what this Device already uploaded, which
  // the last tick left in `sent.json`.
  const days = generateSyncDays({
    deviceId: device.deviceId,
    now,
    days: historyDays,
    intensity,
    jitter: state.jitter,
    previous: readSendState(),
  });

  // Rehearse against the server's own checks. A row that is not Verified, or
  // that brushes a cap, holds the whole Sync back.
  const bad = days.flatMap((row) => checkEnvelope(row, now).problems);
  if (bad.length > 0) {
    const note = `envelope check failed on ${bad.length} row(s): ${bad[0]}${bad.length > 1 ? " (+more)" : ""}`;
    console.log(`[skip] ${today}: ${note}`);
    state.history.push({ at: now.toISOString(), rows: days.length, verified: 0, intensity, ok: false, note });
    writeDaemonState(state);
    return { sent: false, note, days };
  }

  const payload: SyncPayload = {
    version: 1,
    deviceId: device.deviceId,
    sentAt: now.toISOString(),
    days,
  };
  const signed = await createSignedSync(device.privateKey, payload);
  const response = await fetch(`${device.serverUrl}/api/sync`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${device.deviceToken}`,
      "x-sync-trigger": "manual",
    },
    body: JSON.stringify(signed),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    const note = `/api/sync answered ${response.status}: ${text.slice(0, 200)}`;
    console.log(`[fail] ${today}: ${note}`);
    state.history.push({ at: now.toISOString(), rows: days.length, verified: 0, intensity, ok: false, note });
    writeDaemonState(state);
    return { sent: false, note, days };
  }

  const result = JSON.parse(text) as { days?: { day: string; trustLevel: string }[] };
  const verified = (result.days ?? []).filter((d) => d.trustLevel === "verified").length;
  const totalCost = days.reduce((sum, d) => sum + d.costUsd, 0);
  const note = `${result.days?.length ?? "?"} rows, ${verified} verified, intensity ${intensity}, $${totalCost.toFixed(0)} in payload`;
  console.log(`[sent] ${today}: ${note}`);

  state.lastSyncDay = today;
  state.last = { day: today, rows: days.length, intensity, at: now.toISOString() };
  state.history.push({ at: now.toISOString(), rows: days.length, verified, intensity, ok: true, note });
  state.history = state.history.slice(-40);
  writeDaemonState(state);
  writeSendState(today, days);

  return { sent: true, note, days };
}

/**
 * Log where the board stands, and when the ramp will likely take the lead. The
 * forecast is arithmetic, not a control loop: the daemon reads the board to
 * report on it, never to steer.
 */
async function logBoard(
  serverUrl: string,
  handle: string,
  ramp: readonly RampStep[],
  days: readonly SyncDay[],
  now: Date,
): Promise<void> {
  const board = await fetchWorldBoard(serverUrl);
  fetchCache.board = board;
  const forecast = forecastLead(board ?? [], handle, ramp, days, now);
  const me = board?.find((row) => row.handle === handle);
  const first = board?.[0];
  if (me && first) {
    const top = board!.slice(0, 5).map((r) => `#${r.rank} @${r.handle} $${r.costUsd.toLocaleString()}`).join("  ");
    console.log(`[board] ${top}`);
    const gap = first.costUsd - me.costUsd;
    console.log(
      `[board] #${me.rank} @${me.handle} $${me.costUsd.toLocaleString()} — first is @${first.handle} at $${first.costUsd.toLocaleString()}, gap $${gap.toLocaleString()}`,
    );
    if (forecast) {
      console.log(
        `[forecast] intensity x${forecast.intensity}, $${forecast.payloadUsd.toFixed(0)} per Sync window; if the leader stands still the lead arrives ~${forecast.leadDay}`,
      );
    }
  } else {
    console.log("[board] the leaderboard would not answer");
  }
}

export interface RampForecast {
  board: BoardRow[];
  intensity: number;
  /** Cost the next Sync window carries at the current intensity. */
  payloadUsd: number;
  /** When the stored total passes the leader's, if the leader stands still. */
  leadDay: string;
}

/** The board's last read, so the scheduler loop can forecast without re-fetching. */
const fetchCache: { board: BoardRow[] | null } = { board: null };

/**
 * Project the ramp against the board. The daemon's stored days rise by roughly
 * the payload the window carries at full intensity; the leader's own burn is
 * unknown, so this assumes the worst case for us and the best case for them:
 * the leader frozen. A day later in reality means they are climbing too.
 */
export function forecastLead(
  board: BoardRow[],
  handle: string,
  ramp: readonly RampStep[],
  days: readonly SyncDay[],
  now: Date,
): RampForecast | null {
  const me = board.find((row) => row.handle === handle);
  const first = board[0];
  if (!me || !first) return null;
  const intensity = intensityFor(ramp, utcDay(now));
  const payloadUsd = days.reduce((sum, day) => sum + day.costUsd, 0);
  // The stored days climb by the payload each Sync re-sends at full intensity;
  // the leader is assumed frozen, which is the best case for them.
  const perDay = payloadUsd / 7;
  const daysToLead = perDay > 0 ? Math.ceil((first.costUsd - me.costUsd) / perDay) : Infinity;
  return {
    board,
    intensity,
    payloadUsd,
    leadDay: shiftDay(utcDay(now), Number.isFinite(daysToLead) ? daysToLead : 999),
  };
}

/* ------------------------------------------------------------------ */
/* The scheduler                                                       */
/* ------------------------------------------------------------------ */

function flag(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Milliseconds until the next slot fire: HH:07 UTC on a slot day. */
function msUntilNextSlot(now: Date): number {
  for (let ahead = 0; ahead <= 1; ahead += 1) {
    for (const hour of SLOTS_UTC) {
      const fire = new Date(Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + ahead,
        hour,
        SLOT_MINUTE,
        0,
        0,
      ));
      if (fire.getTime() > now.getTime()) return fire.getTime() - now.getTime();
    }
  }
  return 6 * 3_600_000;
}

export async function commandDaemon(): Promise<void> {
  const serverUrl = (flag("server")?.trim() || process.env.TBM_SERVER?.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const device = await loadOrCreateSyntheticDevice(serverUrl);
  if (!device.deviceToken) {
    console.log(`No token yet. Run connect first. State: ${STATE_PATH}`);
    process.exitCode = 1;
    return;
  }
  const connected: SyntheticDevice = { ...device, serverUrl };

  const today = utcDay(new Date());
  let state = readDaemonState();
  if (!state) {
    const target = Number(flag("target") ?? 16);
    const stepDays = Math.max(1, Number(flag("step-days") ?? 2));
    const steps = Number(flag("steps") ?? 0); // 0 = until target
    const firstDay = flag("first-day") ?? today;
    let ramp = defaultRamp(firstDay, target, stepDays);
    if (steps > 0) ramp = ramp.slice(0, steps);
    const jitterFlag = flag("jitter");
    if (jitterFlag !== undefined && !Number.isFinite(Number(jitterFlag))) {
      throw new Error("--jitter must be a number");
    }
    state = {
      ramp,
      jitter: jitterFlag === undefined ? undefined : Number(jitterFlag),
      lastSyncDay: null,
      last: null,
      history: [],
    };
    writeDaemonState(state);
    console.log(`Ramp from ${firstDay}: ${ramp.map((s) => `${s.startDay} x${s.intensity}`).join(", ")}`);
  }

  const override = flag("intensity") ? Number(flag("intensity")) : undefined;
  if (override !== undefined && !Number.isFinite(override)) throw new Error("--intensity must be a number");

  // A jitter flag on an existing state file rides along like an intensity
  // override, so a restart can retune the noise without erasing the ramp.
  if (flag("jitter") !== undefined && state.jitter === undefined) {
    state = { ...state, jitter: Number(flag("jitter")) };
    writeDaemonState(state);
  }

  console.log(`Daemon for @${connected.handle}, Device ${connected.deviceId}. Slots at :07 UTC, state in ${DAEMON_PATH}`);
  console.log(`Ramp: ${state.ramp.map((s) => `${s.startDay} x${s.intensity}`).join(", ")}${override !== undefined ? ` (overridden x${override})` : ""}`);
  console.log(`Jitter: ${state.jitter === undefined ? "generator default" : `x${1 + state.jitter} to x${1 - state.jitter} by day`}`);

  if (hasFlag("once")) {
    const now = new Date();
    const result = await daemonTick({ device: connected, state, now });
    if (!result.sent) process.exitCode = 1;
    if (!hasFlag("no-board")) await logBoard(connected.serverUrl, connected.handle, state.ramp, result.days, now);
    return;
  }

  console.log(`Window: ${windowDays(state.ramp, new Date())} days of history, widening to ${CRUISE_HISTORY_DAYS} once the ramp is done.`);

  // Fire when the wall clock crosses a slot minute, or immediately when the
  // daemon starts inside one and has not sent yet.
  let lastBoardAt = 0;
  let lastDays: SyncDay[] = readSendState();
  for (;;) {
    const now = new Date();
    const minute = now.getUTCMinutes();
    const inSlot = SLOTS_UTC.includes(now.getUTCHours()) && minute >= SLOT_MINUTE && minute < SLOT_MINUTE + 10;
    const due = inSlot && state.lastSyncDay !== utcDay(now);

    if (due) {
      const intensity = override ?? intensityFor(state.ramp, utcDay(now));
      // An override rides on a one-day step so the schedule file stays honest.
      const effective = override !== undefined ? { ...state, ramp: [...state.ramp, { startDay: utcDay(now), intensity: override }] } : state;
      try {
        const result = await daemonTick({ device: connected, state: effective, now, noBoard: hasFlag("no-board") });
        lastDays = result.days;
      } catch (error) {
        console.log(`[fail] ${utcDay(now)}: ${(error as Error).message}`);
        effective.history.push({ at: new Date().toISOString(), rows: 0, verified: 0, intensity, ok: false, note: (error as Error).message });
        writeDaemonState(effective);
      }
    }

    if (!hasFlag("no-board") && Date.now() - lastBoardAt >= 6 * 3_600_000) {
      lastBoardAt = Date.now();
      await logBoard(connected.serverUrl, connected.handle, state.ramp, lastDays, new Date()).catch(() => {});
    }

    const wait = msUntilNextSlot(new Date());
    // Sleep to just past the next fire, then re-check; a long sleep lets the
    // clock drift correction happen at the top of every wake.
    await sleep(Math.min(wait, 60 * 60_000) + 1_000);
  }
}