#!/usr/bin/env node
/*
  A synthetic Usage feed for tokenburnmarket.

  Commands:

    daemon --staging  Preview the cost fixture. Only --run enables the staging daemon.
    connect   Generate a Device keypair, ask the server for a connect code,
              wait for the short code to be approved in a browser, store the
              Device token.
    generate  Print the days this Device would upload, with the Trust Level
              the server's plausibility check will give each one. No network.
    send      Build the days and upload them, signed, to /api/sync.

  The days come from `generator.ts`: deterministic per (Device, day), plausible
  per ADR 0003 and 0006 (real days, per-message receipt streams that fit the
  tokens, prices inside ccusage's own range), and re-derived daily so the feed
  keeps growing on its own.

  `send` is one Sync, the shape a cron entry would take next to the real
  Collectors. `daemon` is the same Syncs on a loop with a volume ramp and a
  plausibility check in front of every payload, which is what actually runs:

    ./scripts/synthetic/start-daemon.sh --restart

  A minute into each Sync Slot, like a daemon that started a little after the
  slot opened. The minute keeps it from lining up exactly with real Collectors
  on the hour; the data never repeats, because every day is hashed into its
  own shape.
*/
import { createHash } from "node:crypto";
import {
  checkPlausibility,
  usageDayInputFromSyncDay,
} from "@tokenburnmarket/core";
import { generateSyncDays, utcDay, type VolumeOptions } from "./generator.ts";
import { commandDaemon } from "./daemon.ts";
import { uploadSync } from "./upload.ts";
import { readSendState, writeSendState } from "./send-state.ts";
import {
  loadOrCreateSyntheticDevice,
  saveSyntheticDevice,
  STATE_PATH,
  type SyntheticDevice,
} from "./device.ts";

const DEFAULT_SERVER_URL = "https://tokenburnmarket.vercel.app";

/** Days of complete history each Sync carries, ending yesterday. */
const HISTORY_DAYS = 7;

function usage(flag: string | undefined, env: string | undefined, fallback: string): string {
  return (flag?.trim() || env?.trim() || fallback).replace(/\/+$/, "");
}

function flag(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const money = (usd: number) =>
  `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/* ------------------------------------------------------------------ */
/* generate                                                            */
/* ------------------------------------------------------------------ */

function commandGenerate(): void {
  const now = new Date();
  const deviceId = flag("device-id") ?? "00000000-0000-4000-8000-000000000001";
  const volume: VolumeOptions = {
    intensity: flag("intensity") ? Number(flag("intensity")) : undefined,
    messagesPerDay: flag("messages-per-day") ? Number(flag("messages-per-day")) : undefined,
    jitter: flag("jitter") ? Number(flag("jitter")) : undefined,
  };
  const days = generateSyncDays({ deviceId, now, days: HISTORY_DAYS, ...volume });

  const header = ["day", "provider", "model", "cost", "receipts", "trust"];
  const rows = days.map((day) => {
    const verdict = checkPlausibility(usageDayInputFromSyncDay(day), { now });
    return [
      day.day,
      day.provider,
      day.model,
      money(day.costUsd),
      String(day.receipts.length),
      verdict.trustLevel,
    ];
  });
  const widths = header.map((_, column) =>
    Math.max(header[column]!.length, ...rows.map((cells) => cells[column]!.length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, column) => (column === 3 ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!)))
      .join("  ");

  console.log(line(header));
  for (const row of rows) console.log(line(row));
  const total = days.reduce((sum, day) => sum + day.costUsd, 0);
  console.log(
    `\n${days.length} rows across ${new Set(days.map((d) => d.day)).size} days, ${money(total)} total.`,
  );
  // What each day's jitter draw did, so a dry run shows the spread and not just
  // the sum. A day re-derived later only grows, so this is the shape, not a cap.
  const perDay = new Map<string, number>();
  for (const day of days) perDay.set(day.day, (perDay.get(day.day) ?? 0) + day.costUsd);
  const figures = [...perDay.values()];
  const low = Math.min(...figures);
  const high = Math.max(...figures);
  if (high > 0) {
    console.log(
      `Days from ${money(low)} to ${money(high)}, ${(high / low).toFixed(1)}x between the quietest and the busiest.`,
    );
  }
}

/* ------------------------------------------------------------------ */
/* send                                                                */
/* ------------------------------------------------------------------ */

async function commandSend(): Promise<void> {
  const serverUrl = usage(flag("server"), process.env.TBM_SERVER, DEFAULT_SERVER_URL);
  const stored = await loadOrCreateSyntheticDevice(serverUrl);
  if (!stored.deviceToken) {
    console.log(`This synthetic Device has no token yet. Run connect first. State: ${STATE_PATH}`);
    process.exitCode = 1;
    return;
  }
  const device: SyntheticDevice = { ...stored, serverUrl };

  const now = new Date();
  const saved = readSendState();
  const days = generateSyncDays({
    deviceId: device.deviceId,
    now,
    days: HISTORY_DAYS,
    previous: saved.days,
    skipThrough: saved.skipThrough,
    intensity: flag("intensity") ? Number(flag("intensity")) : undefined,
    messagesPerDay: flag("messages-per-day") ? Number(flag("messages-per-day")) : undefined,
    jitter: flag("jitter") ? Number(flag("jitter")) : undefined,
  });

  if (days.length === 0) {
    console.log(`Previous model mix already uploaded through ${saved.skipThrough}. No new days to send.`);
    return;
  }
  if (hasFlag("dry-run")) {
    console.log(
      `Would upload ${days.length} rows (${days[0]?.day} to ${days.at(-1)?.day}) as Device ${device.deviceId}.`,
    );
    return;
  }

  console.log(`Uploading ${days.length} rows, ${days[0]!.day} to ${days.at(-1)!.day}, as @${device.handle}.`);
  const outcomes = await uploadSync(device, days, 60_000);
  writeSendState(utcDay(now), days, saved.skipThrough);

  const counts = new Map<string, number>();
  for (const day of outcomes) {
    counts.set(day.trustLevel, (counts.get(day.trustLevel) ?? 0) + 1);
  }
  const trust = [...counts].map(([level, n]) => `${n} ${level}`).join(", ") || "no rows";
  console.log(`sync accepted: ${outcomes.length} rows, ${trust}`);
}

/* ------------------------------------------------------------------ */
/* connect                                                             */
/* ------------------------------------------------------------------ */

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`${url} answered ${response.status}. ${detail.slice(0, 300)}`);
  }
  return (await response.json()) as T;
}

/** The key as a human comparison string, matching the CLI's format. */
function fingerprint(publicKeyBase64: string): string {
  const digest = createHash("sha256").update(publicKeyBase64).digest("hex");
  return (digest.slice(0, 16).toUpperCase().match(/.{4}/g) ?? []).join(" ");
}

async function commandConnect(): Promise<void> {
  const serverUrl = usage(flag("server"), process.env.TBM_SERVER, DEFAULT_SERVER_URL);
  const deviceName = flag("device-name") ?? "synthetic-feed";
  const device = await loadOrCreateSyntheticDevice(serverUrl);

  const started = await postJson<{ code: string; url: string; expiresAt: string }>(
    `${serverUrl}/api/connect/start`,
    { publicKey: device.publicKey, deviceName },
  );

  console.log(`Device      ${deviceName}`);
  console.log(`Fingerprint ${fingerprint(device.publicKey)}`);
  console.log(`Code        ${started.code}`);
  console.log("");
  console.log("Approve it here:");
  console.log(`  ${started.url}`);
  console.log("");
  console.log("Waiting for approval. The code lasts ten minutes.");

  const deadline = Date.parse(started.expiresAt);
  const pollUrl = `${serverUrl}/api/connect/${started.code}`;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  while (Date.now() < deadline) {
    await sleep(2_000);
    const response = await fetch(pollUrl, { headers: { accept: "application/json" } }).catch(() => null);
    if (!response?.ok) continue;
    // Mirrors `PollResponse` in packages/cli/src/connect.ts, the other end of
    // the same poll.
    const result = (await response.json()) as
      | { status: "pending" }
      | { status: "expired" }
      | { status: "approved"; deviceId: string; deviceToken: string; handle: string };
    if (result.status === "pending") continue;
    if (result.status === "expired") throw new Error("That code ran out. Run connect again.");
    if (result.status !== "approved") continue;

    saveSyntheticDevice({
      ...device,
      serverUrl,
      deviceId: result.deviceId,
      deviceToken: result.deviceToken,
      handle: result.handle,
      connectedAt: new Date().toISOString(),
    });
    console.log(`\nconnected as @${result.handle}`);
    console.log(`Device ${result.deviceId}`);
    console.log(`State saved to ${STATE_PATH}`);
    return;
  }
  throw new Error("The code expired while waiting.");
}

/* ------------------------------------------------------------------ */

const [command, ...args] = process.argv.slice(2);
const staging = command === "staging" || hasFlag("staging");
const stagingConfigured = process.env.TBM_STAGING_ENABLED === "1" ||
  process.env.TBM_STAGING_SERVER || process.env.TBM_STAGING_SECRET;
if (args.some((arg) => arg.startsWith("--staging="))) {
  throw new Error("Use the staging command and set TBM_STAGING_SERVER in the environment.");
}
if (staging && command !== "daemon" && command !== "staging") throw new Error("Use daemon --staging for the staging cost fixture.");
if (!staging && ["connect", "send", "daemon"].includes(command) && (stagingConfigured || hasFlag("run"))) {
  throw new Error("Staging options require daemon --staging. Refusing to use the regular Device.");
}
switch (command) {
  case "generate":
    commandGenerate();
    break;
  case "send":
    await commandSend();
    break;
  case "connect":
    await commandConnect();
    break;
  case "staging":
  case "daemon":
    if (staging) {
      const { commandStaging } = await import("./staging.ts");
      await commandStaging(args);
    } else {
      if (hasFlag("dry-run")) throw new Error("Use generate or daemon --staging for an offline preview.");
      await commandDaemon();
    }
    break;
  default:
    console.log(
      `usage: node scripts/synthetic/synthetic.ts <connect|generate|send|daemon|staging> [flags]
       or: pnpm --filter @tokenburnmarket/synthetic <connect|generate|send|daemon|staging>

  connect    approve a Device in the browser, store its token
  generate   print the days this Device would upload, no network
  send       upload the days, signed
  daemon     loop: sync at the slots, ramp volume, check every row first
  staging    preview test costs, --run to enable staging only

  flags      --server=URL --device-name=NAME --dry-run --no-board --once
             --intensity=X --messages-per-day=X --target=X --steps=X
             --first-day=YYYY-MM-DD --history=X --jitter=X`,
    );
    process.exitCode = command === undefined ? 0 : 1;
}