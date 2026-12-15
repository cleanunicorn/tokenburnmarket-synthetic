/*
  The synthetic Device's identity file.

  Kept apart from the Collector's config so the two never fight over one
  `~/.config/tokenburnmarket/config.json`. The first run writes a fresh
  keypair here; `connect` approves the public key in the browser and stores
  the Device row beside it. Everything after that is deterministic: the same
  key, the same deviceId, the same days every time.
*/
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { generateDeviceKeyPair } from "@tokenburnmarket/core/signing";

export const STATE_DIR = process.env.TBM_STATE_DIR?.trim() || join(homedir(), ".config", "tokenburnmarket-synthetic");
export const STATE_PATH = join(STATE_DIR, "device.json");

export interface SyntheticDevice {
  deviceId: string;
  deviceToken: string;
  handle: string;
  serverUrl: string;
  publicKey: string;
  privateKey: string;
  connectedAt?: string;
}

export function readSyntheticDevice(): SyntheticDevice | null {
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<SyntheticDevice>;
    if (!parsed.privateKey || !parsed.publicKey) return null;
    return parsed as SyntheticDevice;
  } catch {
    return null;
  }
}

function writeSyntheticDevice(device: SyntheticDevice): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(STATE_PATH, `${JSON.stringify(device, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The stored Device, or a freshly keyed one that has not been connected yet.
 * The keypair is generated once and persists, so the deviceId stays stable
 * and the generated days never change underneath it.
 */
export async function loadOrCreateSyntheticDevice(serverUrl: string): Promise<SyntheticDevice> {
  const stored = readSyntheticDevice();
  if (stored) return { ...stored, serverUrl };
  const keys = await generateDeviceKeyPair();
  const device: SyntheticDevice = {
    deviceId: "",
    deviceToken: "",
    handle: "(not connected)",
    serverUrl,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
  };
  writeSyntheticDevice(device);
  return device;
}

/** Save the Device after a successful connect. */
export function saveSyntheticDevice(device: SyntheticDevice): void {
  writeSyntheticDevice(device);
}