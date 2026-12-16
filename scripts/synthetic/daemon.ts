/*
  The daemon: keep the Device syncing on the fleet's rhythm and post the
  approved schedule, inside every limit the server can see.

  What it does, in order of importance:

  1. Checks at 00:07, 06:07, 12:07 and 18:07 UTC until one Sync succeeds
     for the UTC day. A restart inside an open Sync window sends at once.
  2. Posts the approved cost schedule, one figure per day, from
     `staging-costs.json`. Each day is scaled to its approved figure and
     re-derived at every Sync so today grows as the day goes; yesterday is
     already complete. A day the server has not reached yet is held back,
     because plausibility refuses a future day and the watermark must not
     move over it.
  3. Checks every row against the server's own plausibility checks before a
     single byte goes out, with the same code the server runs. A row that is
     not Verified does not get sent. The daemon would rather skip a Sync than
     put a Reported row on the board.
  4. Reads the World board between Syncs and reports the gap to first. It
     never chases the board automatically: the schedule is a plan, not a
     feedback loop.

  Run it:

    pnpm --filter @tokenburnmarket/synthetic daemon [--once] [--server=URL] [--no-board]

  or, in the background, guarded so two of them cannot end up syncing for one
  Device:

    ./scripts/synthetic/start-daemon.sh --restart

  State lives beside the Device identity in `daemon.json`: whether the
  schedule feed is on, the jitter it is running with, what was last sent, and
  the last few Sync outcomes. A restart picks the schedule up from there.
*/
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkPlausibility,
  usageDayInputFromSyncDay,
  type SyncDay,
} from "@tokenburnmarket/core";
import { stagingTotalCents, type StagingDay } from "@tokenburnmarket/core/staging";
import { generateSyncDays, shiftDay, utcDay } from "./generator.ts";
import { inSyncSlot, nextWakeAt, tickDue } from "./schedule.ts";
import { uploadSync } from "./upload.ts";
import { readSendState, writeSendState } from "./send-state.ts";
import { stagingPlan } from "./staging.ts";
import {
  loadOrCreateSyntheticDevice,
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

/**
 * Days of history each Sync carries. The window is the seven days ending with
 * today: the schedule feed re-derives all of them, and a day the clock has
 * just turned over is posted with whatever the feed holds for it.
 */
const HISTORY_DAYS = 7;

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
/* The schedule                                                         */
/* ------------------------------------------------------------------ */

/** The approved figure for a day, in cents, or null when the schedule has no such day. */
export function scheduleCostFor(days: readonly StagingDay[], day: string): number | null {
  const row = days.find((entry) => entry.day === day);
  return row ? stagingTotalCents(row) : null;
}

/** The first and last day the schedule covers, or null when it is empty. */
export function scheduleRange(days: readonly StagingDay[]): { first: string; last: string } | null {
  if (days.length === 0) return null;
  return { first: days[0]!.day, last: days.at(-1)!.day };
}

export interface DaemonState {
  /** When the approved schedule feed is on, `true`. Absent means off. */
  schedule?: boolean;
  /** How far a day's message sizes swing. Absent means the generator's default. */
  jitter?: number;
  /** Last successful UTC day, retained across restarts. */
  lastSyncDay: string | null;
  /** What the last Sync sent: rows, day, cost, at. */
  last: { day: string; rows: number; costUsd: number; at: string } | null;
  /** Recent Sync outcomes, newest last, for the log. */
  history: { at: string; rows: number; verified: number; costUsd: number; ok: boolean; note: string }[];
}

function readDaemonState(): DaemonState | null {
  try {
    const parsed = JSON.parse(readFileSync(DAEMON_PATH, "utf8")) as DaemonState;
    if (typeof parsed.schedule !== "boolean") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeDaemonState(state: DaemonState, dir = STATE_DIR): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "daemon.json"), `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
}

/** Fresh state for the schedule feed. */
function freshScheduleState(): DaemonState {
  return { schedule: true, lastSyncDay: null, last: null, history: [] };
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
  /** Days of complete history to carry. Default: the schedule window. */
  historyDays?: number;
  /** Skip the board read. */
  noBoard?: boolean;
  /**
   * Where the tick writes: `sent.json`, `daemon.json`, and the Device identity.
   * Default is the state directory. A test or a probe passes a scratch copy
   * rather than the daemon's own state.
   */
  stateDir?: string;
}

export interface TickResult {
  sent: boolean;
  note: string;
  /** The days this tick built, for the board forecast. */
  days: SyncDay[];
  /** The newest UTC day the tick posted, or null when it posted nothing. */
  latestDay: string | null;
}

/**
 * One daemon tick: build the days the schedule asks for, rehearse every row,
 * upload, record. Safe to call from the scheduler or with `--once`.
 */
export async function daemonTick(options: TickOptions): Promise<TickResult> {
  const { device, state, now } = options;
  if (!inSyncSlot(now)) {
    const note = "Outside the automatic UTC sync window.";
    console.log(`[skip] ${now.toISOString()}: ${note}`);
    return { sent: false, note, days: [], latestDay: null };
  }
  const today = utcDay(now);

  // A tick before the schedule's first day has nothing to send: every posted
  // day is a schedule day, and a day the schedule has not reached yet is held
  // back. This also keeps a restart from re-deriving old days under new model
  // IDs before the schedule has begun.
  const range = scheduleRange(stagingPlan());
  if (range && today < range.first) {
    const note = `The schedule starts ${range.first}; today is ${today}.`;
    console.log(`[skip] ${today}: ${note}`);
    return { sent: false, note, days: [], latestDay: null };
  }

  // The growing days are floored by what this Device already uploaded, which
  // the last tick left in `sent.json`.
  const stateDir = options.stateDir;
  const saved = readSendState(stateDir);
  const historyDays = options.historyDays ?? HISTORY_DAYS;

  // The schedule is the plan. Only days the server has reached get sent: a
  // future day is refused by plausibility, and the watermark must not move
  // over a day that has not begun. Each posted day is scaled to its approved
  // figure; today is re-derived so it grows as the day goes.
  const target = new Map<string, number>();
  for (const entry of stagingPlan()) {
    // The schedule stores cents; the generator works in dollars.
    const costUsd = stagingTotalCents(entry) / 100;
    if (entry.day <= today) target.set(entry.day, costUsd);
  }

  // The generator scales each day's message count and turn sizes to its
  // approved figure, receipts included, so a scaled day's stream keeps fitting
  // its tokens. Only the days the schedule asks for are sent; days outside it
  // are not part of this feed.
  const scaled = generateSyncDays({
    deviceId: device.deviceId,
    now,
    days: historyDays,
    jitter: state.jitter,
    previous: saved.days,
    skipThrough: saved.skipThrough,
    targetCostPerDay: target,
  }).filter((row) => target.has(row.day));

  if (scaled.length === 0) {
    const note = saved.skipThrough
      ? `Previous model mix already uploaded through ${saved.skipThrough}. No new days to send.`
      : `No schedule day in the window ending ${today}.`;
    console.log(`[skip] ${today}: ${note}`);
    return { sent: false, note, days: scaled, latestDay: null };
  }

  // Rehearse against the server's own checks. A row that is not Verified, or
  // that brushes a cap, holds the whole Sync back.
  const bad = scaled.flatMap((row) => checkEnvelope(row, now).problems);
  if (bad.length > 0) {
    const note = `envelope check failed on ${bad.length} row(s): ${bad[0]}${bad.length > 1 ? " (+more)" : ""}`;
    console.log(`[skip] ${today}: ${note}`);
    state.history.push({ at: now.toISOString(), rows: scaled.length, verified: 0, costUsd: 0, ok: false, note });
    writeDaemonState(state, stateDir);
    return { sent: false, note, days: scaled, latestDay: null };
  }

  let outcomes;
  try {
    outcomes = await uploadSync(device, scaled, 120_000, "scheduled");
  } catch (error) {
    const note = error instanceof Error ? error.message : String(error);
    console.log(`[fail] ${today}: ${note}`);
    state.history.push({ at: now.toISOString(), rows: scaled.length, verified: 0, costUsd: 0, ok: false, note });
    writeDaemonState(state, stateDir);
    return { sent: false, note, days: scaled, latestDay: null };
  }

  const verified = outcomes.filter((d) => d.trustLevel === "verified").length;
  const totalCost = scaled.reduce((sum, d) => sum + d.costUsd, 0);
  const note = `${outcomes.length} rows, ${verified} verified, $${totalCost.toFixed(0)} in payload`;
  console.log(`[sent] ${today}: ${note}`);

  const latestDay = scaled.reduce((max, row) => (row.day > max ? row.day : max), scaled[0]!.day);
  writeSendState(today, scaled, saved.skipThrough, stateDir);
  state.lastSyncDay = latestDay;
  state.last = { day: today, rows: outcomes.length, costUsd: totalCost, at: now.toISOString() };
  state.history.push({ at: now.toISOString(), rows: outcomes.length, verified, costUsd: totalCost, ok: true, note });
  state.history = state.history.slice(-40);
  writeDaemonState(state, stateDir);

  return { sent: true, note, days: scaled, latestDay };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Log where the board stands, and when the schedule will likely take the lead.
 * The forecast is arithmetic, not a control loop: the daemon reads the board to
 * report on it, never to steer.
 */
async function logBoard(
  serverUrl: string,
  handle: string,
  days: readonly SyncDay[],
  now: Date,
  schedule: readonly StagingDay[],
): Promise<void> {
  const board = await fetchWorldBoard(serverUrl);
  fetchCache.board = board;
  const forecast = forecastLead(board ?? [], handle, days, now, schedule);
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
      const window = forecast.payloadUsd === null ? "nothing sent yet" : `$${forecast.payloadUsd.toFixed(0)} this window`;
      const climb =
        forecast.daysToLead === null
          ? "the schedule never reaches the leader"
          : gap <= 0
            ? "already ahead"
            : forecast.daysToLead === 0
              ? "the lead arrives today"
              : `the lead arrives in ${forecast.daysToLead} day${forecast.daysToLead === 1 ? "" : "s"}, ~${forecast.leadDay}`;
      console.log(`[forecast] ${window}; if the leader stands still, ${climb}`);
    }
  } else {
    console.log("[board] the leaderboard would not answer");
  }
}

export interface RampForecast {
  board: BoardRow[];
  /** The window the figure below comes from, or null when nothing was sent. */
  payloadUsd: number | null;
  /** Cost of the days ahead, one per Sync until the schedule ends, then the tail. */
  dailyUsd: number | null;
  /** Days until the stored total passes the leader's, null when we lead already. */
  daysToLead: number | null;
  /** `daysToLead` from today, or null. */
  leadDay: string | null;
}

/** The board's last read, so the scheduler loop can forecast without re-fetching. */
const fetchCache: { board: BoardRow[] | null } = { board: null };

/**
 * Project the schedule against the board. Each day the clock turns over is
 * stored at whatever the schedule holds for it, so the climb is known day by
 * day; the leader's own burn is unknown, so this assumes the worst case for us
 * and the best case for them: the leader frozen. A lead earlier in reality
 * means they are climbing too.
 *
 * A window the daemon has not sent yet carries no payload, so the forecast says
 * so rather than dividing a zero by the seven days and reporting the year 2029.
 */
export function forecastLead(
  board: BoardRow[],
  handle: string,
  days: readonly SyncDay[],
  now: Date,
  schedule: readonly StagingDay[] = [],
): RampForecast | null {
  const me = board.find((row) => row.handle === handle);
  const first = board[0];
  if (!me || !first) return null;

  const payloadUsd = days.length > 0 ? days.reduce((sum, day) => sum + day.costUsd, 0) : null;
  const gap = first.costUsd - me.costUsd;
  if (gap <= 0) return { board, payloadUsd, dailyUsd: null, daysToLead: 0, leadDay: utcDay(now) };

  // Walk the schedule from today, one day per Sync. A day the schedule does not
  // carry contributes nothing, and once the schedule has ended the walk ends:
  // past it the only honest number is the board's.
  let stored = 0;
  let day = utcDay(now);
  let daysToLead: number | null = null;
  for (let step = 0; daysToLead === null; step++) {
    const cents = scheduleCostFor(schedule, day);
    if (cents === null) break;
    stored += cents / 100;
    if (stored >= gap) daysToLead = step;
    day = shiftDay(day, 1);
  }
  const tail = schedule.at(-1);
  const tailUsd = tail ? scheduleCostFor(schedule, tail.day)! / 100 : 0;

  return {
    board,
    payloadUsd,
    dailyUsd: tailUsd || null,
    daysToLead,
    leadDay: daysToLead === null ? null : shiftDay(utcDay(now), daysToLead),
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

export async function commandDaemon(): Promise<void> {
  const serverUrl = (flag("server")?.trim() || process.env.TBM_SERVER?.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const device = await loadOrCreateSyntheticDevice(serverUrl);
  if (!device.deviceToken) {
    console.log(`No token yet. Run connect first. State: ${STATE_PATH}`);
    process.exitCode = 1;
    return;
  }
  const connected: SyntheticDevice = { ...device, serverUrl };

  let state = readDaemonState();
  if (!state) {
    state = freshScheduleState();
    writeDaemonState(state);
    console.log("Schedule feed from staging-costs.json: one figure per day, no ramp.");
  }

  // A jitter flag on an existing state file rides along, so a restart can
  // retune the noise without erasing the schedule.
  if (flag("jitter") !== undefined && Number(flag("jitter")) !== state.jitter) {
    state = { ...state, jitter: Number(flag("jitter")) };
    writeDaemonState(state);
  }

  const schedule = stagingPlan();
  const range = scheduleRange(schedule);
  console.log(`Daemon for @${connected.handle}, Device ${connected.deviceId}. Slots at :07 UTC, state in ${DAEMON_PATH}`);
  console.log(`Schedule: ${range ? `${range.first} to ${range.last}, ${schedule.length} days` : "empty"}, posted to ${serverUrl}`);
  console.log(`Jitter: ${state.jitter === undefined ? "generator default" : `x${1 - state.jitter} to x${1 + state.jitter} by day`}`);

  if (hasFlag("once")) {
    const now = new Date();
    const result = await daemonTick({ device: connected, state, now });
    if (!result.sent && result.days.length > 0) process.exitCode = 1;
    if (!hasFlag("no-board")) await logBoard(connected.serverUrl, connected.handle, result.sent ? result.days : [], now, schedule);
    return;
  }

  console.log(`Window: ${HISTORY_DAYS} days of history, ending today.`);

  // Fire when the wall clock crosses a slot minute, or immediately when the
  // daemon starts inside one and has not sent yet.
  let lastBoardAt = 0;
  // The forecast reads the window the last tick actually sent; before the first
  // tick there is none, and the log says so rather than reporting $0.
  let lastSent: SyncDay[] | null = null;
  for (;;) {
    const now = new Date();
    // `state.lastSyncDay` is the newest day the last Sync posted, which is today
    // at every slot. A day behind today is one that has not been re-posted.
    const due = tickDue(state.lastSyncDay, now);

    if (due) {
      try {
        const result = await daemonTick({ device: connected, state, now, noBoard: hasFlag("no-board") });
        if (result.sent && result.latestDay !== null) state.lastSyncDay = result.latestDay;
        if (result.sent) lastSent = result.days;
      } catch (error) {
        console.log(`[fail] ${utcDay(now)}: ${(error as Error).message}`);
        state.history.push({ at: new Date().toISOString(), rows: 0, verified: 0, costUsd: 0, ok: false, note: (error as Error).message });
        writeDaemonState(state);
      }
    }

    if (!hasFlag("no-board") && Date.now() - lastBoardAt >= 6 * 3_600_000) {
      lastBoardAt = Date.now();
      await logBoard(connected.serverUrl, connected.handle, lastSent ?? [], new Date(), schedule).catch(() => {});
    }

    const afterTick = new Date();
    const wait = nextWakeAt(afterTick) - afterTick.getTime();
    // An hourly wake-up could land inside the next window before its target.
    await sleep(wait + 1_000);
  }
}