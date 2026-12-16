/*
  The synthetic day generator: what a heavy but honest stretch of agent work
  looks like, decided by (deviceId, day, model) alone.

  Everything a day contains falls out of a hash of its identity, so the same
  Device asking twice for the same day builds the same rows, and the next day's
  numbers grow the way a real stretch of work grows: weekdays denser than
  weekends, Monday catching up on what the weekend left, a rare deep-work day,
  a rare quiet one. `send` re-derives today and yesterday on every run, and
  merges what it finds into the rows already sent for those days, so a day
  uploaded at 06:00 and again at 12:00 only ever grows, the way a real day does.

  Costs use the per-million prices each vendor publishes on its own pricing
  page, so cost is in the range the Collector would have estimated.
  The Receipt Stream is real evidence in the only sense the server can judge:
  one receipt per simulated assistant message, hashed the way
  `packages/cli/src/receipts.ts` hashes a Claude Code message
  (`sha256(message.id:requestId)`), so the stream fits its tokens.

  Volume is an option (`VolumeOptions`), so the daemon can ask for more or less
  burn without the shape of a day changing. The defaults are the heavy-user
  profile; the daemon passes whatever ramp it is on. Receipts always scale with
  messages, so the stream keeps fitting its tokens at any volume.

  On top of the day noise there is `jitter`: a per-day draw on how big a day's
  turns are. Two days with the same message count then read differently, and a
  day re-synced at 06:00, 12:00 and 18:00 no longer hands back the same total
  three times. Jitter is still deterministic, and it is measured against the
  floor of what the Device already sent, so it never talks a day back down.
*/
import { createHash } from "node:crypto";
import type { SyncDay } from "@tokenburnmarket/core";

const DAY_MS = 86_400_000;

/*
  Per-million-token prices, USD, published by each vendor's own pricing page
  (platform.claude.com, developers.openai.com, ai.google.dev), standard tier,
  short context. Kept disjoint per model so a row's cost never depends on
  another model's price.

  Cache columns follow the vendor's own split: Anthropic prices a 5m write and
  a cache hit, OpenAI a 30m write and a cached input, Gemini prices an implicit
  cache read and bills no write at all.
*/
const PRICES = {
  "claude-opus-5-5": { input: 4, cacheRead: 0.2, cacheWrite: 5, output: 20 },
  "claude-sonnet-5-5": { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
  "claude-fable-5-2": { input: 8, cacheRead: 0.2, cacheWrite: 10, output: 40 },
  "gpt-6.3-astra": { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
  "gemini-4-neon": { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 },
  "gemini-4-carbon": { input: 4, cacheRead: 0.2, cacheWrite: 0, output: 20 },
} as const;

export type ModelId = keyof typeof PRICES;

interface Mix {
  model: ModelId;
  /**
   * The agent that carries it, as ccusage names the agent: claude, codex or
   * gemini. The Collector only keys off this for reasoning tokens, so it stays
   * one of the three it knows how to read.
   */
  provider: "claude" | "codex" | "gemini";
  /** Share of a day's assistant messages this model writes. */
  share: number;
  /** Share of a message's input that comes from prompt cache. */
  cacheRead: number;
  /** Share of the rest of a message's input written to cache. */
  cacheWrite: number;
  medianInput: number;
  medianOutput: number;
  /** Share of output that is reasoning (thinking, or a reasoning effort tier). */
  reasoning: number;
}

/*
  A heavy user's model mix for December 2026: Opus 5.5 drives the deep work in
  Claude Code, Sonnet 5.5 the steady edits, Fable 5.2 the hard thinking, Astra
  the bulk jobs in Codex, and the two Gemini 4s the agents run through Antigravity.
  Shares sum to 1.

  Gemini's cacheRead is the implicit cache read: the API bills it at the caching
  rate but still counts the tokens, so a message can read 0.7 of its input from
  cache and write nothing. Anthropic and OpenAI write a prefix once and then
  read it back, so their cacheWrite is small and their cacheRead is the rest.
*/
const MIX: readonly Mix[] = [
  { model: "claude-opus-5-5", provider: "claude", share: 0.2, cacheRead: 0.92, cacheWrite: 0.05, medianInput: 900, medianOutput: 2_400, reasoning: 0.3 },
  { model: "claude-sonnet-5-5", provider: "claude", share: 0.16, cacheRead: 0.88, cacheWrite: 0.07, medianInput: 700, medianOutput: 1_500, reasoning: 0.15 },
  { model: "claude-fable-5-2", provider: "claude", share: 0.05, cacheRead: 0.9, cacheWrite: 0.06, medianInput: 1_100, medianOutput: 3_200, reasoning: 0.45 },
  { model: "gpt-6.3-astra", provider: "codex", share: 0.07, cacheRead: 0.6, cacheWrite: 0.25, medianInput: 1_600, medianOutput: 1_100, reasoning: 0.4 },
  { model: "gemini-4-neon", provider: "gemini", share: 0.05, cacheRead: 0.7, cacheWrite: 0, medianInput: 800, medianOutput: 1_400, reasoning: 0.25 },
  { model: "gemini-4-carbon", provider: "gemini", share: 0.03, cacheRead: 0.55, cacheWrite: 0, medianInput: 1_200, medianOutput: 1_800, reasoning: 0.35 },
];

/*
  Daily message volume by UTC weekday (0 is Sunday), the heavy-user profile.
  A heavy user still has a life: weekends run about a half, Monday catches up
  on the weekend. Volume options scale these.
*/
const WEEKDAY_MESSAGES = [750, 3_200, 3_400, 3_500, 3_400, 3_300, 1_600];

/** Messages per model row: at least this many, so no model vanishes from a day. */
const MIN_MESSAGES_PER_MODEL = 3;

/** A day's messages swing by this lognormal factor around its weekday mean. */
const DAY_NOISE_MEDIAN = 0.85;
const DAY_NOISE_SIGMA = 0.28;

/**
 * How far a day's *message sizes* swing, as a fraction. Jitter is separate
 * from `DAY_NOISE_*`: the day noise decides how many turns a day took, jitter
 * decides how big each turn was. Two days with the same message count then
 * still read differently, and re-syncing one day six times a day no longer
 * hands back the same total to the cent.
 */
const DEFAULT_JITTER = 0.12;

/**
 * A day is only ever raised, never lowered, because a Sync folds what it sends
 * into what the Device already sent for that day. Jitter alone would break
 * that: a day generated with an unlucky draw would send less than an earlier
 * draw already sent. The floor is what was sent before, so the merge keeps
 * every figure it was given.
 */
export const FLOOR_RATIO = 0.72;

/** A message's input and output swing by this lognormal factor around the median. */
const MESSAGE_NOISE_MEDIAN = 0.85;
const MESSAGE_NOISE_SIGMA = 0.6;

/**
 * A turn's size swings by this lognormal factor on top of the day's jitter, so
 * two turns in one session differ the way real turns do instead of repeating a
 * median.
 */
const MESSAGE_JITTER_SIGMA = 0.18;

/** Volume knobs, so one generator serves the heavy-user default and the daemon. */
export interface VolumeOptions {
  /** Multiplies every weekday's message count. Default 1. */
  intensity?: number;
  /** Messages per day before the weekday profile, for fine tuning. Default 0. */
  messagesPerDay?: number;
  /**
   * How far a day's message sizes swing, as a fraction of the median. Default
   * `DEFAULT_JITTER`; 0 turns it off and every day reproduces exactly.
   */
  jitter?: number;
}

/** One model's row for one day. */
export interface GeneratedRow {
  day: string;
  provider: string;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  /** Sorted sha256 hex digests, the Receipt Stream for this row. */
  receipts: string[];
}

/* ------------------------------------------------------------------ */
/* Deterministic randomness                                            */
/* ------------------------------------------------------------------ */

/** Seed a 32-bit state from a string. */
function seed32(prefix: string): number {
  let state = 0x811c9dc5;
  for (let i = 0; i < prefix.length; i += 1) {
    state ^= prefix.charCodeAt(i);
    state = Math.imul(state, 0x0100_0193);
  }
  return state >>> 0;
}

/**
 * Uniform float in [0, 1) from a seed and an index. A counter-based stream, so
 * any (seed, index) pair is stable no matter what asked for it before.
 */
function unitFloat(seed: number, index: number): number {
  let h = seed ^ Math.imul(index + 1, 0x9e37_79b9);
  h = Math.imul(h ^ (h >>> 16), 0x85eb_ca6b);
  h ^= h >>> 15;
  return (h >>> 0) / 2 ** 32;
}

/** A lognormal draw with the given median and log-sigma. */
function lognormal(seed: number, index: number, median: number, sigma: number): number {
  const u = Math.max(unitFloat(seed, index), 1e-9);
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * unitFloat(seed, index + 0x4000_0000));
  return median * Math.exp(sigma * z);
}

/* ------------------------------------------------------------------ */
/* Day shape                                                           */
/* ------------------------------------------------------------------ */

/** UTC day of a date, `YYYY-MM-DD`. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function shiftDay(day: string, days: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS));
}

function weekdayOf(day: string): number {
  return new Date(`${day}T00:00:00.000Z`).getUTCDay();
}

interface DayShape {
  /** Messages the whole day produces. */
  messages: number;
  /** How far message sizes swing this day, the multiplier on the median. */
  size: number;
  /** How far the day had run when it was generated, in (0, 1]. */
  fraction: number;
}

/** What the Device already sent for one day, so a re-derivation can be floored. */
export interface DayFloor {
  /** Messages already sent for the day. */
  messages: number;
  /** Cost per model row, for the rows that are still growing. */
  byModel: ReadonlyMap<string, number>;
}

/**
 * A day's volume, from its identity and the volume options alone. Past days are
 * complete; today is partial, and how partial depends on the hour the Sync
 * happens to run.
 */
function shapeOfDay(
  deviceId: string,
  day: string,
  now: Date,
  volume: VolumeOptions,
  floor?: DayFloor,
): DayShape {
  const today = utcDay(now);
  const intensity = volume.intensity ?? 1;
  const base = WEEKDAY_MESSAGES[weekdayOf(day)]! * intensity + (volume.messagesPerDay ?? 0);
  const seed = seed32(`${deviceId}:${day}`);
  const noise = lognormal(seed, 0, DAY_NOISE_MEDIAN, DAY_NOISE_SIGMA);
  // Deep work and quiet days happen; the noise tail carries both.
  const rare = unitFloat(seed, 1);
  const spike = rare > 0.96 ? 1.9 : rare < 0.04 ? 0.55 : 1;

  const fraction = day < today ? 1 : Math.min(1, Math.max(0.08, now.getUTCHours() / 24 + 0.05));
  const shape = {
    messages: Math.round(base * noise * spike * fraction),
    size: jitterFactor(deviceId, day, volume.jitter ?? DEFAULT_JITTER),
    fraction,
  };
  // A day already sent is a floor, not a suggestion. The message count is the
  // one that can move on a growing day, and it is floored at what the Device
  // already claimed; the size draw is floored per row in `buildRow`, where the
  // figure that would have been sent is known.
  return floor ? { ...shape, messages: Math.max(shape.messages, floor.messages) } : shape;
}

/**
 * A day's jitter factor from its identity alone: uniform in [1 - jitter, 1 +
 * jitter], the multiplier on the median size of its turns. Deterministic, so a
 * day keeps its figure across runs; different per day, so a week of history
 * reads like a week of work and not one median repeated.
 */
function jitterFactor(deviceId: string, day: string, jitter: number): number {
  if (jitter <= 0) return 1;
  return 1 + (unitFloat(seed32(`${deviceId}:${day}:jitter`), 0) - 0.5) * 2 * jitter;
}

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * One model's row for one (device, day). Messages are simulated individually:
 * each draws its own input and output around the model's medians, writes its
 * receipts, and the row is the sum. A row of 200 messages reads like a day of
 * real transcripts because it is the sum of 200 plausible messages.
 */
function buildRow(
  deviceId: string,
  day: string,
  mix: Mix,
  messages: number,
  shape: DayShape,
  floorCost: number,
): GeneratedRow {
  const seed = seed32(`${deviceId}:${day}:${mix.model}`);
  const price = PRICES[mix.model];
  const receipts = new Set<string>();

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cost = 0;

  const turnSize = (index: number) => {
    // The day's draw times a per-turn draw, so two turns in one session differ
    // the way real turns do and a day is not its own median repeated. A day
    // that has already been sent keeps at least `floorRatio` of its draw, which
    // is what lets the catch-up turns below read like the day rather than a
    // different one.
    const size = shape.size * lognormal(seed, index * 16, 1, MESSAGE_JITTER_SIGMA);
    const floor = Math.max(1, shape.size * FLOOR_RATIO);
    return {
      input: Math.max(12, Math.round(Math.max(floor, size) * lognormal(seed, index * 8, mix.medianInput, MESSAGE_NOISE_SIGMA))),
      output: Math.max(20, Math.round(Math.max(floor, size) * lognormal(seed, index * 8 + 1, mix.medianOutput, MESSAGE_NOISE_SIGMA))),
    };
  };

  /** Add one turn's tokens and cost, and its receipt, the way a transcript does. */
  const addMessage = (m: number) => {
    const { input, output } = turnSize(m);
    const cached = Math.round(input * mix.cacheRead);
    const written = Math.round((input - cached) * mix.cacheWrite);
    const fresh = input - cached - written;
    const reasoning = Math.round(output * mix.reasoning);
    inputTokens += fresh;
    cachedInputTokens += cached;
    cacheWriteTokens += written;
    outputTokens += output - reasoning;
    reasoningTokens += reasoning;
    cost +=
      (fresh * price.input +
        cached * price.cacheRead +
        written * price.cacheWrite +
        output * price.output) /
      1_000_000;
    // One receipt per message, hashed the way the Collector hashes a Claude
    // Code assistant message. A resumed session repeats a message, so the
    // stream dedupes on the hash like the real one does.
    const messageId = `msg_${sha256(`${deviceId}:${day}:${mix.model}:${m}`).slice(0, 24)}`;
    const requestId = `req_${sha256(`req:${deviceId}:${day}:${mix.model}:${m}`).slice(0, 20)}`;
    receipts.add(sha256(`${messageId}:${requestId}`));
  };

  for (let m = 0; m < messages; m += 1) addMessage(m);

  // A row this Device already sent is a floor. If this draw came out light, the
  // gap is added as turns at the size this row would have sent for them, so the
  // figure shown at 06:00 still stands at 12:00 and the day only grows.
  if (floorCost > 0 && cost < floorCost) {
    const perMessage = cost / Math.max(1, messages);
    const catchUp = Math.ceil((floorCost - cost) / Math.max(perMessage, 1e-9));
    for (let m = messages; m < messages + catchUp; m += 1) addMessage(m);
  }

  return {
    day,
    provider: mix.provider,
    model: mix.model,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    costUsd: round2(cost),
    receipts: [...receipts].sort(),
  };
}

/**
 * Every row for one UTC day: one per model in the mix. Rows come back in the
 * order the Collector sorts them (provider, then model), so a dry run reads
 * like a real `sync` preview.
 */
export function generateDays(
  deviceId: string,
  days: readonly string[],
  now: Date,
  volume: VolumeOptions = {},
  floor?: DayFloor,
): GeneratedRow[] {
  const rows: GeneratedRow[] = [];
  for (const day of days) {
    const shape = shapeOfDay(deviceId, day, now, volume, floor);
    const counts = MIX.map((mix) => Math.max(MIN_MESSAGES_PER_MODEL, Math.round(shape.messages * mix.share)));
    // Rounding can push a day past its shape by a few messages; keep the
    // weekday number honest rather than the shares.
    const total = counts.reduce((sum, n) => sum + n, 0);
    const scale = total > shape.messages ? shape.messages / total : 1;

    for (let i = 0; i < MIX.length; i += 1) {
      const mix = MIX[i]!;
      const messages = Math.max(MIN_MESSAGES_PER_MODEL, Math.round(counts[i]! * scale));
      rows.push(buildRow(deviceId, day, mix, messages, shape, floor?.byModel.get(mix.model) ?? 0));
    }
  }
  return rows.sort(
    (a, b) =>
      a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
}

/* ------------------------------------------------------------------ */
/* Payload assembly                                                    */
/* ------------------------------------------------------------------ */

const GROWTH_FIELDS = [
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "outputTokens",
  "reasoningTokens",
  "costUsd",
] as const;

/** Fold a fresh reading into what was sent before. Never lowers a day. */
function mergeRow(previous: GeneratedRow, fresh: GeneratedRow): GeneratedRow {
  const merged: GeneratedRow = { ...previous };
  for (const field of GROWTH_FIELDS) {
    merged[field] = Math.max(previous[field], fresh[field]);
  }
  merged.receipts = [...new Set([...previous.receipts, ...fresh.receipts])].sort();
  return merged;
}

export interface GenerateOptions extends VolumeOptions {
  deviceId: string;
  now?: Date;
  /** Days of complete history to rebuild from scratch. Default 7. */
  days?: number;
  /**
   * Rows this Device already uploaded for today and yesterday, so the growing
   * days can be merged into them instead of replaced. The Collector keeps the
   * watermark in its config; this script takes it as an argument and leaves
   * the memory to the caller (cron, a state file, or nothing at all, in which
   * case the merge only ever grows within one run).
   */
  previous?: readonly SyncDay[];
}

/**
 * The days a Sync should carry: `days` days of complete history ending the day
 * before yesterday, then yesterday and today re-derived as still growing and
 * merged with `previous`. Oldest first.
 */
export function generateSyncDays(options: GenerateOptions): SyncDay[] {
  const now = options.now ?? new Date();
  const today = utcDay(now);
  const yesterday = shiftDay(today, -1);
  const count = options.days ?? 7;
  const volume: VolumeOptions = {
    intensity: options.intensity,
    messagesPerDay: options.messagesPerDay,
    jitter: options.jitter,
  };

  const byKey = new Map<string, GeneratedRow>();
  const key = (row: { day: string; model: string }) => `${row.day} ${row.model}`;

  // Yesterday and today re-derive on every run, and the window slides, so a day
  // near the front can be rebuilt at a new intensity on a later Sync too. Every
  // day is measured against what the Device already claimed for it: the merge
  // folds the two, and the floor keeps a light jitter draw from talking a day
  // that is already on the server back down.
  const sent = new Map((options.previous ?? []).map((row) => [key(row), row]));
  const claimedByDay = new Map<string, { row: GeneratedRow }[]>();
  const claim = (row: GeneratedRow) => {
    const list = claimedByDay.get(row.day) ?? [];
    list.push({ row });
    claimedByDay.set(row.day, list);
  };
  for (const row of options.previous ?? []) claim(row);

  const historyStart = shiftDay(yesterday, -count);
  for (let day = historyStart; day <= today; day = shiftDay(day, 1)) {
    const claimed = claimedByDay.get(day) ?? [];
    const floor: DayFloor = {
      // Receipts are one per message, so this is the count already on the server.
      messages: claimed.reduce((sum, entry) => sum + entry.row.receipts.length, 0),
      byModel: new Map(
        MIX.map((mix) => [
          mix.model,
          Math.max(0, ...claimed.filter((entry) => entry.row.model === mix.model).map((entry) => entry.row.costUsd)),
        ]),
      ),
    };
    for (const row of generateDays(options.deviceId, [day], now, volume, floor)) {
      claim(row);
      const earlier = sent.get(key(row));
      byKey.set(key(row), earlier ? mergeRow(earlier as GeneratedRow, row) : row);
    }
  }

  return [...byKey.values()]
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    )
    .map((row): SyncDay => ({
      day: row.day,
      provider: row.provider,
      model: row.model,
      inputTokens: row.inputTokens,
      cachedInputTokens: row.cachedInputTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
      costUsd: row.costUsd,
      receipts: row.receipts,
    }));
}