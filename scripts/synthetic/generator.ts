/*
  The synthetic day generator: what a heavy but honest stretch of agent work
  looks like, decided by (deviceId, day, model) alone.

  Everything a day contains falls out of a hash of its identity, so the same
  Device asking twice for the same day builds the same rows. Each date starts
  from the same baseline, with occasional deep-work and quiet days. `send`
  re-derives today and yesterday on every run, and merges what it finds into
  the rows already sent for those days, so a day uploaded at 06:00 and again at
  12:00 only ever grows, the way a real day does.

  Costs use the per-million prices each vendor publishes on its own pricing
  page, so cost is in the range the Collector would have estimated.
  The Receipt Stream is real evidence in the only sense the server can judge:
  one receipt per simulated assistant message, hashed the way
  `packages/cli/src/receipts.ts` hashes a Claude Code message
  (`sha256(message.id:requestId)`), so the stream fits its tokens.

  Volume options scale the default profile. Scheduled uploads instead use
  the file's per-model costs and replay saved rows for previously sent days.

  What sets a day's cost per token is the token shape, not the prices. A real
  agent turn re-reads its whole session context every message, so input tokens
  outnumber output roughly a hundred to one, and the vast majority of that
  input is a cache read at a tenth to a fifth of the base rate. The board
  prices that shape: every builder on the leaderboard except cleanunicorn —
  the feed's own whale figure — burns at $0.35 to $0.81 per million tokens,
  median $0.46. The mix below is tuned to about $0.47 per million, so a day
  of it costs what the tokens it moves cost on the board, not a whale's.

  A day can also be asked for a fixed cost: `targetCostUsd` scales the day's
  turn sizes until the day costs that much, and its receipts scale with the
  messages so the stream keeps fitting its tokens.

  Jitter changes message sizes by day. Replaying a completed day with the
  same settings produces identical rows, even with a saved upload.
*/
import { createHash } from "node:crypto";
import type { SyncDay } from "@tokenburnmarket/core";
import type { StagingDay } from "@tokenburnmarket/core/staging";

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

  Medians are per assistant message. The input median is the session context a
  turn re-reads — tens of thousands of tokens on a heavy agent day — and the
  output median is the turn itself, which for a tool-calling agent is short.
  That ratio is what puts the mix on the board's $0.35–$0.81 per million:
  the dearest models earn their price by reasoning, not by burning output.

  Gemini's cacheRead is the implicit cache read: the API bills it at the caching
  rate but still counts the tokens, so a message can read 0.7 of its input from
  cache and write nothing. Anthropic and OpenAI write a prefix once and then
  read it back, so their cacheWrite is small and their cacheRead is the rest.
*/
const MIX: readonly Mix[] = [
  { model: "claude-opus-5-5", provider: "claude", share: 0.13, cacheRead: 0.965, cacheWrite: 0.04, medianInput: 110_000, medianOutput: 1_300, reasoning: 0.3 },
  { model: "claude-sonnet-5-5", provider: "claude", share: 0.46, cacheRead: 0.94, cacheWrite: 0.05, medianInput: 100_000, medianOutput: 800, reasoning: 0.15 },
  { model: "claude-fable-5-2", provider: "claude", share: 0.02, cacheRead: 0.95, cacheWrite: 0.05, medianInput: 130_000, medianOutput: 1_400, reasoning: 0.45 },
  { model: "gpt-6.3-astra", provider: "codex", share: 0.04, cacheRead: 0.96, cacheWrite: 0.04, medianInput: 100_000, medianOutput: 700, reasoning: 0.4 },
  { model: "gemini-4-neon", provider: "gemini", share: 0.23, cacheRead: 0.93, cacheWrite: 0, medianInput: 75_000, medianOutput: 800, reasoning: 0.25 },
  { model: "gemini-4-carbon", provider: "gemini", share: 0.12, cacheRead: 0.91, cacheWrite: 0, medianInput: 90_000, medianOutput: 850, reasoning: 0.35 },
];

export function isSyntheticModel(model: string): boolean {
  return MIX.some((entry) => entry.model === model);
}

/** Daily message volume before intensity, noise and spikes. */
const BASE_MESSAGES_PER_DAY = 3_021;

/** Messages per model row: at least this many, so no model vanishes from a day. */
const MIN_MESSAGES_PER_MODEL = 3;

/**
 * Messages per model row: at most this many, so a scaled-up day spreads its
 * tokens over enough receipts to stay inside the server's per-receipt cap.
 */
const MAX_MESSAGES_PER_MODEL = 12_000;

/** A day's messages swing by this lognormal factor around the baseline. */
const DAY_NOISE_MEDIAN = 0.85;
const DAY_NOISE_SIGMA = 0.28;

/**
 * How far a day's *message sizes* swing, as a fraction. Jitter is separate
 * from `DAY_NOISE_*`: the day noise decides how many turns a day took, jitter
 * decides how big each turn was. Two days with the same message count then
 * still read differently. Each day keeps the same draw across retries.
 */
export const DEFAULT_JITTER = 0.12;

/** Lower bound on a turn's size relative to the day's jitter draw. */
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
  /** Multiplies the daily baseline. Default 1. */
  intensity?: number;
  /** Additional messages per day before noise and spikes. Default 0. */
  messagesPerDay?: number;
  /**
   * How far a day's message sizes swing, as a fraction of the median. Default
   * `DEFAULT_JITTER`; 0 turns it off and every day reproduces exactly.
   */
  jitter?: number;
  /**
   * Ask for this many dollars for the day instead of the profile's volume. The
   * day's turn sizes scale until the day costs this much, receipts and all, so
   * the stream keeps fitting its tokens.
   */
  targetCostUsd?: number;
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

interface DayShape {
  /** Messages the whole day produces. */
  messages: number;
  /** How far message sizes swing this day, the multiplier on the median. */
  size: number;
  /** How far the day had run when it was generated, in (0, 1]. */
  fraction: number;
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
  /** A day asked for a fixed figure is that whole day's figure, at any hour. */
  whole = false,
  spikeMultiplier = 1.9,
): DayShape {
  const today = utcDay(now);
  const intensity = volume.intensity ?? 1;
  const base = BASE_MESSAGES_PER_DAY * intensity + (volume.messagesPerDay ?? 0);
  const seed = seed32(`${deviceId}:${day}`);
  const noise = lognormal(seed, 0, DAY_NOISE_MEDIAN, DAY_NOISE_SIGMA);
  // Deep work and quiet days happen; the noise tail carries both.
  const rare = unitFloat(seed, 1);
  const spike = rare > 0.96 ? spikeMultiplier : rare < 0.04 ? 0.55 : 1;

  const fraction = whole || day < today ? 1 : Math.min(1, Math.max(0.08, now.getUTCHours() / 24 + 0.05));
  return {
    messages: Math.round(base * noise * spike * fraction),
    size: jitterFactor(deviceId, day, volume.jitter ?? DEFAULT_JITTER),
    fraction,
  };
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
 * One model's row for one (device, day) at a size multiplier. Messages are
 * simulated individually: each draws its own input and output around the
 * model's medians, writes its receipts, and the row is the sum. A row of 200
 * messages reads like a day of real transcripts because it is the sum of 200
 * plausible messages.
 */
function buildRowScaled(
  deviceId: string,
  day: string,
  mix: Mix,
  messages: number,
  shape: DayShape,
  multiplier: number,
  includeReceipts = true,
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
    // Apply each turn's own variation on top of the day's draw. The floor scales
    // with the multiplier too, so a scaled day keeps its per-turn shape instead
    // of collapsing every turn onto one floor.
    const size = shape.size * multiplier * lognormal(seed, index * 16, 1, MESSAGE_JITTER_SIGMA);
    const floor = Math.max(1, shape.size * multiplier * FLOOR_RATIO);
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
    if (!includeReceipts) return;
    // One receipt per message, hashed the way the Collector hashes a Claude
    // Code assistant message. A resumed session repeats a message, so the
    // stream dedupes on the hash like the real one does.
    const messageId = `msg_${sha256(`${deviceId}:${day}:${mix.model}:${m}`).slice(0, 24)}`;
    const requestId = `req_${sha256(`req:${deviceId}:${day}:${mix.model}:${m}`).slice(0, 20)}`;
    receipts.add(sha256(`${messageId}:${requestId}`));
  };

  for (let m = 0; m < messages; m += 1) addMessage(m);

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

function modelMessageCounts(shape: DayShape): number[] {
  return MIX.map((mix) => Math.max(MIN_MESSAGES_PER_MODEL, Math.round(shape.messages * mix.share)));
}

/** Relative activity for the writer, which applies jitter to the final daily totals. */
export function stagingDayWeight(day: string, spikeMultiplier: number): number {
  const deviceId = sha256("staging-costs-writer").slice(0, 16);
  const shape = shapeOfDay(deviceId, day, new Date(day), { jitter: 0 }, true, spikeMultiplier);
  const counts = modelMessageCounts(shape);
  if (counts.some((count) => count > MAX_MESSAGES_PER_MODEL)) {
    throw new Error(`--spike exceeds the message limit on ${day}`);
  }
  return MIX.reduce((sum, mix, i) =>
    sum + buildRowScaled(deviceId, day, mix, counts[i]!, shape, 1, false).costUsd, 0);
}

/**
 * Rescale a row's tokens so its cost is exactly `costUsd`, to the cent.
 * Token fields are floored so receipts never claim more tokens than the
 * stream covers; the cent of difference stays in the cost figure.
 */
function scaleRowToCost(row: GeneratedRow, costUsd: number): GeneratedRow {
  const shrink = costUsd / row.costUsd;
  const floor = (n: number) => Math.floor(n * shrink);
  return {
    ...row,
    inputTokens: floor(row.inputTokens),
    cachedInputTokens: floor(row.cachedInputTokens),
    cacheWriteTokens: floor(row.cacheWriteTokens),
    outputTokens: floor(row.outputTokens),
    reasoningTokens: floor(row.reasoningTokens),
    costUsd: round2(costUsd),
  };
}

/** Days before yesterday. The scheduled window also includes yesterday and today. */
export const SCHEDULE_HISTORY_DAYS = 7;

interface ScheduledOptions {
  deviceId: string;
  now: Date;
  schedule: readonly StagingDay[];
  previous: readonly SyncDay[];
  /** Complete days before yesterday, as in generateSyncDays. */
  historyDays?: number;
  skipThrough?: string;
  lastSyncDay?: string | null;
  jitter?: number;
}

/** Reuse posted days verbatim. Only new dates take their costs from the schedule. */
export function generateScheduledDays(options: ScheduledOptions): SyncDay[] {
  const { deviceId, now, schedule, previous, skipThrough, lastSyncDay, jitter } = options;
  const today = utcDay(now);
  const start = shiftDay(today, -(options.historyDays ?? SCHEDULE_HISTORY_DAYS) - 1);
  const rows: SyncDay[] = [];
  for (const { day, modelCents } of schedule) {
    if (day < start || day > today || (skipThrough && day <= skipThrough)) continue;
    const sent = previous.filter((row) => row.day === day);
    if (sent.length) {
      rows.push(...sent);
      continue;
    }
    // Missing local history cannot safely reconstruct a previously posted day.
    if (lastSyncDay && day <= lastSyncDay) continue;

    const shape = shapeOfDay(deviceId, day, now, { jitter }, true);
    const counts = modelMessageCounts(shape);
    for (const [i, mix] of MIX.entries()) {
      const target = modelCents[mix.model]! / 100;
      const baseline = buildRowScaled(deviceId, day, mix, counts[i]!, shape, 1, false);
      const projected = Math.round(counts[i]! * target / baseline.costUsd);
      const messages = Math.max(MIN_MESSAGES_PER_MODEL, Math.min(MAX_MESSAGES_PER_MODEL, projected));
      const row = buildRowScaled(deviceId, day, mix, messages, shape, 1);
      rows.push(scaleRowToCost(row, target));
    }
  }
  return rows.sort(compareRows);
}

function compareRows(a: SyncDay, b: SyncDay): number {
  return a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);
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
  /** Per-day cost figures in USD; a day missing from the map keeps the profile's volume. */
  targetCostPerDay?: ReadonlyMap<string, number>,
): GeneratedRow[] {
  const rows: GeneratedRow[] = [];
  for (const day of days) {
    const targetCostUsd = targetCostPerDay?.get(day) ?? volume.targetCostUsd;
    const fixed = targetCostUsd !== undefined && targetCostUsd > 0;
    // A fixed-cost day is shaped as the whole day whenever it is derived, so
    // its per-model split does not shift as today turns into yesterday. A
    // shifting split would let the merge with an earlier reading take each
    // model's larger share and post the day over its figure.
    const shape = shapeOfDay(deviceId, day, now, volume, fixed);
    const counts = modelMessageCounts(shape);
    // Scale down when rounding the model shares exceeds the day's message count.
    const total = counts.reduce((sum, n) => sum + n, 0);
    const scale = total > shape.messages ? shape.messages / total : 1;
    let messageCountScale = 1;

    // A fixed-cost day splits its cost scale between the number of messages and
    // the size of each turn: cost is linear in both, so multiplying them hits
    // the target. The message count grows first, and receipts grow with it, so
    // the stream keeps covering its tokens at any scale; only the size factor
    // is left to absorb the rest, which keeps it near 1 instead of inflating
    // every turn past the per-receipt cap.
    let sizeMultiplier = 1;
    const baselineRows = MIX.map((mix, i) => buildRowScaled(deviceId, day, mix, counts[i]!, shape, 1));
    const baseline = baselineRows.reduce((sum, row) => sum + row.costUsd, 0);
    if (targetCostUsd !== undefined && targetCostUsd > 0) {
      if (baseline > 0) {
        const factor = Math.max(0.01, Math.min(50_000, targetCostUsd / baseline));
        // The floor keeps a day that shrinks below the profile from vanishing;
        // each row's count is capped at MAX_MESSAGES_PER_MODEL below.
        const messageFactor = Math.max(0.05, factor);
        sizeMultiplier = factor / messageFactor;
        messageCountScale = messageFactor;
      }
    }

    // With a fixed-cost day the target is exact: each model gets its share of
    // the figure, so the day lands at the approved number to the cent instead
    // of within a few percent. The per-model noise would otherwise skew the
    // shares, so the shares are solved from the baseline costs, not assumed.
    const shares = new Map<string, number>();
    if (targetCostUsd !== undefined && targetCostUsd > 0 && baseline > 0) {
      for (let i = 0; i < MIX.length; i += 1) {
        shares.set(MIX[i]!.model, (baselineRows[i]!.costUsd / baseline) * targetCostUsd);
      }
    }

    for (let i = 0; i < MIX.length; i += 1) {
      const mix = MIX[i]!;
      // A row past the cap keeps its share: the exact rescale below grows its
      // turns instead, so its receipts stay under the server's daily cap.
      const messages = Math.max(
        MIN_MESSAGES_PER_MODEL,
        Math.min(MAX_MESSAGES_PER_MODEL, Math.round(counts[i]! * scale * messageCountScale)),
      );
      const row = buildRowScaled(deviceId, day, mix, messages, shape, sizeMultiplier);
      const share = shares.get(mix.model);
      const scaledRow = share !== undefined ? scaleRowToCost(row, share) : row;
      rows.push(scaledRow);
    }
  }
  return rows.sort(compareRows);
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
  /** Previously sent rows set a lower bound for each overlapping day and model. */
  previous?: readonly SyncDay[];
  /** Exclude days already uploaded with an earlier set of model IDs. */
  skipThrough?: string;
  /**
   * Per-day cost figures, in USD. A day listed here is scaled to its figure by
   * the generator; a day left out keeps the profile's own volume. Days outside
   * the map are generated but left for the caller to filter.
   */
  targetCostPerDay?: ReadonlyMap<string, number>;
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
    // A single figure applies to every day; the map overrides it per day.
    targetCostUsd: options.targetCostUsd,
  };

  // Generate independently of saved state. Feeding rounded costs or summed
  // receipt counts back into message generation adds turns on every retry.
  const key = (row: SyncDay) => `${row.day} ${row.provider} ${row.model}`;
  const sent = new Map((options.previous ?? []).map((row) => [key(row), row]));
  const dates: string[] = [];
  const historyStart = shiftDay(yesterday, -count);
  for (let day = historyStart; day <= today; day = shiftDay(day, 1)) {
    if (!options.skipThrough || day > options.skipThrough) dates.push(day);
  }

  // Each day keeps its own figure: the generator scales that day's message
  // count and turn sizes to it, so receipts keep fitting the tokens. The merge
  // with a previous reading can only raise a row, so the figure is applied
  // after it: a day lands at or under its approved cost, never over.
  const targetOf = options.targetCostPerDay ?? undefined;
  const generated = generateDays(options.deviceId, dates, now, volume, targetOf);
  const merged = generated.map((row) => {
    const earlier = sent.get(key(row));
    return earlier ? mergeRow(earlier, row) : row;
  });

  // The figure is the whole day's, so the cap is the day's sum, not one row's.
  const dayCost = new Map<string, number>();
  for (const row of merged) dayCost.set(row.day, (dayCost.get(row.day) ?? 0) + row.costUsd);
  return merged.map((row) => {
    const target = targetOf?.get(row.day) ?? volume.targetCostUsd;
    const total = dayCost.get(row.day)!;
    if (target === undefined || total <= target + 0.005) return row;
    const shrink = target / total;
    const floor = (n: number) => Math.floor(n * shrink);
    return {
      ...row,
      inputTokens: floor(row.inputTokens),
      cachedInputTokens: floor(row.cachedInputTokens),
      cacheWriteTokens: floor(row.cacheWriteTokens),
      outputTokens: floor(row.outputTokens),
      reasoningTokens: floor(row.reasoningTokens),
      // Cents round down so the day's rows never sum past its figure.
      costUsd: Math.floor(row.costUsd * shrink * 100) / 100,
    };
  });
}
