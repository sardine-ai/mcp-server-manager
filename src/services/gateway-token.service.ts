/**
 * Gateway access token - the secret the local gateway requires on every MCP request.
 * It stops any other process on the machine from driving the configured MCP servers,
 * and a session id alone is no longer enough to reach them.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { getConfigService } from "./config.service.js";
import { createLogger } from "../shared/logger.js";
import { protectExistingPrivateFile, writePrivateFile } from "../shared/secure-storage.js";

const log = createLogger("GatewayToken");

/** Header the bridge and URL-only clients send with every request. */
export const GATEWAY_TOKEN_HEADER = "x-mcpsm-gateway-token";

const GATEWAY_TOKEN_FILE = "gateway-token.json";

interface GatewayTokenFile {
  token: string;
  clientsSynced: boolean;
}

function tokenPath(): string {
  return path.join(getConfigService().getPaths().configDir, GATEWAY_TOKEN_FILE);
}

function readFile(): GatewayTokenFile | null {
  const filePath = tokenPath();
  try {
    if (!fs.existsSync(filePath)) return null;
    protectExistingPrivateFile(filePath);
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<GatewayTokenFile>;
    if (typeof parsed.token !== "string" || parsed.token === "") return null;
    return { token: parsed.token, clientsSynced: parsed.clientsSynced === true };
  } catch (error) {
    log.debug(`Could not read ${filePath}:`, error);
    return null;
  }
}

function writeFile(entry: GatewayTokenFile): void {
  const filePath = tokenPath();
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    writePrivateFile(tempPath, JSON.stringify(entry, null, 2));
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/** The stored token, or null when the gateway has never run on this machine. */
export function readGatewayToken(): string | null {
  return readFile()?.token ?? null;
}

/** Create the token on first use. */
export function ensureGatewayToken(): { token: string; created: boolean } {
  const existing = readFile();
  if (existing) return { token: existing.token, created: false };

  const token = crypto.randomBytes(32).toString("hex");
  writeFile({ token, clientsSynced: false });
  log.info("Created the gateway access token");
  return { token, created: true };
}

/** Whether every connected client already carries the current token. */
export function isGatewayTokenSynced(): boolean {
  return readFile()?.clientsSynced === true;
}

/** Record that every connected client now carries this token. */
export function markGatewayTokenSynced(): void {
  const existing = readFile();
  if (!existing) return;
  writeFile({ token: existing.token, clientsSynced: true });
}

/** Constant-time comparison. False when no token is stored. */
export function gatewayTokensMatch(provided: string, expected: string): boolean {
  if (!expected) return false;

  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length) return false;

  return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * Public proof that a listener holds the token, without revealing it. The bridge asks for
 * it before sending the token, so a process squatting the port cannot collect it.
 */
export function gatewayTokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
}
