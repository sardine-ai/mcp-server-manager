import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatServerEvent,
  getServerEventsPath,
  readLatestAuthEvents,
  readServerEvents,
  recordServerEvent,
} from "../src/shared/server-events.js";

const tempDirs: string[] = [];

function createConfigDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcpsm-server-events-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("server events", () => {
  it("records, filters, and formats server events", () => {
    const configDir = createConfigDir();

    recordServerEvent(configDir, {
      serverId: "remote:notion",
      source: "auth",
      level: "error",
      message: "OAuth refresh failed: invalid_grant (HTTP 400)",
    });
    recordServerEvent(configDir, {
      serverId: "remote:notion",
      source: "gateway",
      level: "info",
      message: "Connected to Notion",
    });
    recordServerEvent(configDir, {
      serverId: "server1",
      source: "test",
      level: "error",
      message: "Exited with code 1",
    });

    const events = readServerEvents(configDir, "remote:notion");

    expect(events).toHaveLength(2);
    expect(events[0].message).toContain("invalid_grant");
    expect(events[1].source).toBe("gateway");
    expect(formatServerEvent(events[0])).toContain("[auth] OAuth refresh failed");
  });

  it("returns the latest auth event for each server", () => {
    const configDir = createConfigDir();

    recordServerEvent(configDir, {
      serverId: "remote:notion",
      source: "auth",
      level: "error",
      message: "OAuth refresh failed: invalid_grant (HTTP 400)",
    });
    recordServerEvent(configDir, {
      serverId: "remote:notion",
      source: "auth",
      level: "info",
      message: "OAuth credentials saved",
    });

    const latest = readLatestAuthEvents(configDir);

    expect(latest.get("remote:notion")?.level).toBe("info");
    expect(latest.get("remote:missing")).toBeUndefined();
  });

  it("ignores malformed log lines", () => {
    const configDir = createConfigDir();

    recordServerEvent(configDir, {
      serverId: "server1",
      source: "test",
      level: "error",
      message: "Exited with code 1",
    });
    fs.appendFileSync(getServerEventsPath(configDir), "not json\n");

    expect(readServerEvents(configDir, "server1")).toHaveLength(1);
  });
});
