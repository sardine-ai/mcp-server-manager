import fs from "fs";
import path from "path";
import {
  ensurePrivateDirectory,
  PRIVATE_FILE_MODE,
  protectExistingPrivateFile,
  writePrivateFile,
} from "./secure-storage.js";

export type ServerEventSource = "auth" | "gateway" | "test";
export type ServerEventLevel = "info" | "error";

export interface ServerEvent {
  timestamp: string;
  serverId: string;
  source: ServerEventSource;
  level: ServerEventLevel;
  message: string;
}

export type ServerEventInput = Omit<ServerEvent, "timestamp">;

const SERVER_EVENTS_FILE = "server-events.jsonl";
const MAX_LOG_BYTES = 256 * 1024;
const PRUNE_LINES = 500;

export function getServerEventsPath(configDir: string): string {
  return path.join(configDir, "logs", SERVER_EVENTS_FILE);
}

function isSource(value: unknown): value is ServerEventSource {
  return value === "auth" || value === "gateway" || value === "test";
}

function isLevel(value: unknown): value is ServerEventLevel {
  return value === "info" || value === "error";
}

function parseServerEvent(line: string): ServerEvent | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (
      typeof value.timestamp !== "string" ||
      typeof value.serverId !== "string" ||
      !isSource(value.source) ||
      !isLevel(value.level) ||
      typeof value.message !== "string"
    ) {
      return null;
    }

    return {
      timestamp: value.timestamp,
      serverId: value.serverId,
      source: value.source,
      level: value.level,
      message: value.message,
    };
  } catch {
    return null;
  }
}

function readAllServerEvents(configDir: string): ServerEvent[] {
  const filePath = getServerEventsPath(configDir);
  if (!fs.existsSync(filePath)) return [];

  try {
    return fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(parseServerEvent)
      .filter((event) => event !== null);
  } catch {
    return [];
  }
}

function pruneServerEvents(filePath: string): void {
  const stats = fs.statSync(filePath);
  if (stats.size <= MAX_LOG_BYTES) return;

  const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean).slice(-PRUNE_LINES);
  writePrivateFile(filePath, `${lines.join("\n")}\n`);
}

export function recordServerEvent(configDir: string, input: ServerEventInput): void {
  try {
    const filePath = getServerEventsPath(configDir);
    ensurePrivateDirectory(path.dirname(filePath));
    protectExistingPrivateFile(filePath);

    const event: ServerEvent = {
      ...input,
      timestamp: new Date().toISOString(),
    };
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, { mode: PRIVATE_FILE_MODE });
    protectExistingPrivateFile(filePath);
    pruneServerEvents(filePath);
  } catch {
    // Event logging must never break the operation it describes.
  }
}

export function readServerEvents(configDir: string, serverId: string, lines = 30): ServerEvent[] {
  return readAllServerEvents(configDir)
    .filter((event) => event.serverId === serverId)
    .slice(-lines);
}

export function readLatestAuthEvents(configDir: string): Map<string, ServerEvent> {
  const events = readAllServerEvents(configDir);
  const latest = new Map<string, ServerEvent>();

  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.source !== "auth" || latest.has(event.serverId)) continue;
    latest.set(event.serverId, event);
  }

  return latest;
}

export function formatServerEvent(event: ServerEvent): string {
  const timestamp = event.timestamp.slice(0, 19).replace("T", " ");
  const message = event.message.replace(/\s*\n\s*/g, " ");
  return `${timestamp} [${event.source}] ${message}`;
}
