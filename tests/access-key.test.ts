import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import litellm from "../host.ts";
import type { CanvasPluginStorage, PluginActivityContext, StatuslineChip } from "../mirador/api.ts";
import { keyPrintedBy } from "../src/access-key.ts";
import { startFakeGateway, type FakeGateway } from "./fake-gateway.ts";

const today = new Date().toISOString().slice(0, 10);
const folder = mkdtempSync(join(tmpdir(), "litellm-key-"));

/** A command that reads the key from a file, as one would from the keychain, and counts its runs. */
function keyCommand(name: string, key: string) {
  const keyFile = join(folder, `${name}.key`);
  const runsFile = join(folder, `${name}.runs`);
  writeFileSync(keyFile, `${key}\n`);
  writeFileSync(runsFile, "");
  return {
    command: `!echo run >> '${runsFile}'; cat '${keyFile}'`,
    rotate: (next: string) => writeFileSync(keyFile, `${next}\n`),
    runs: () => readFileSync(runsFile, "utf8").split("\n").filter(Boolean).length,
  };
}

/** A child the command starts notes its pid here, so the test can see whether it still runs. */
function childNoted(name: string) {
  const pidFile = join(folder, `${name}.pid`);
  const running = () => {
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), 0);
      return true;
    } catch {
      return false;
    }
  };
  return { pidFile, stopped: async () => !(await until(running, (still) => !still)) };
}

function storageInMemory(): CanvasPluginStorage {
  const kept = new Map<string, unknown>();
  return { get: (key) => structuredClone(kept.get(key)), set: (key, value) => (value === undefined ? kept.delete(key) : kept.set(key, structuredClone(value))) };
}

async function until<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const value = read();
    if (done(value) || Date.now() > deadline) return value;
    await Bun.sleep(10);
  }
}

let gateway: FakeGateway;
const storage = storageInMemory();
const settingsWithKey = (key: string) => (id: string) => ({ gateway: "on", url: gateway.url, key })[id] ?? null;

const statuslineOf = (conversationId: string, key: string): StatuslineChip[] =>
  litellm.statusline!({ conversationId, conversationTitle: conversationId, sessionId: `session-${conversationId}`, agent: "claude", profile: "Work", createdAt: Date.now(), profileSetting: settingsWithKey(key), storage });

/** A turn ended, so the conversation's figures are due again. */
const turnEnded = (conversationId: string, key: string) =>
  litellm.activity!(
    { kind: "turn-ended", ended: "finished", conversationId, conversationTitle: conversationId, sessionId: `session-${conversationId}`, at: Date.now() },
    { profileSetting: settingsWithKey(key), storage } as unknown as PluginActivityContext,
  );

const callsTo = (pathname: string) => gateway.calls.filter((call) => call.pathname === pathname);

beforeAll(async () => {
  gateway = await startFakeGateway({ key: "sk-check-1", keyId: "hash-check-1", dailyPages: [[{ date: today, models: { "claude-sonnet": { spend: 2, requests: 4 } } }]] });
});
afterAll(async () => {
  await gateway.close();
  rmSync(folder, { recursive: true, force: true });
});

describe("the key's command", () => {
  test("is stopped with the children it started once its time is up", async () => {
    const child = childNoted("waited");
    const started = Date.now();
    await expect(keyPrintedBy(`sleep 30 & echo $! > '${child.pidFile}'; wait; echo sk-late`, 300)).rejects.toThrow("The access key's command didn't finish within 0.3 seconds.");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await child.stopped()).toBe(true);
  });

  test("a child it leaves running once it exits gets a moment, then is stopped, and the key counts", async () => {
    const child = childNoted("left");
    const started = Date.now();
    expect(await keyPrintedBy(`(sleep 30 & echo $! > '${child.pidFile}'); echo sk-left-a-child`, 2000)).toBe("sk-left-a-child");
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await child.stopped()).toBe(true);
  });

  test("says why it gave no key, without what it printed", async () => {
    await expect(keyPrintedBy("kill -9 $$")).rejects.toThrow("The access key's command was stopped by SIGKILL.");
    await expect(keyPrintedBy("echo sk-secret; echo 'not in the keychain' >&2; exit 44")).rejects.toThrow("The access key's command failed (exit 44): not in the keychain");
    await expect(keyPrintedBy("true")).rejects.toThrow("The access key's command printed nothing.");
  });
});

describe("Test connection with a key written as !command", () => {
  const keychain = keyCommand("check", "sk-check-1");

  test("reaches the gateway with what the command prints, running it once for all the requests", async () => {
    expect(await litellm.checkProfile!(settingsWithKey(keychain.command))).toBe(`Reached LiteLLM 1.99.0 at ${gateway.url} with the key laptop of user-1: $2.00 spent today.`);
    expect(await litellm.checkProfile!(settingsWithKey(keychain.command))).toContain("$2.00 spent today");
    expect(keychain.runs()).toBe(1);
  });

  test("runs the command again once the gateway refuses the key that worked, as after a rotation", async () => {
    keychain.rotate("sk-check-2");
    gateway.change({ key: "sk-check-2" });
    expect(await litellm.checkProfile!(settingsWithKey(keychain.command))).toContain("$2.00 spent today");
    expect(keychain.runs()).toBe(2);
  });

  test("a key that never worked is refused after one run, and each Test connection runs the command once more", async () => {
    const wrong = keyCommand("wrong", "sk-wrong");
    await expect(Promise.resolve().then(() => litellm.checkProfile!(settingsWithKey(wrong.command)))).rejects.toThrow("The gateway refused the access key (HTTP 401).");
    expect(wrong.runs()).toBe(1);
    await expect(Promise.resolve().then(() => litellm.checkProfile!(settingsWithKey(wrong.command)))).rejects.toThrow("The gateway refused the access key (HTTP 401).");
    expect(wrong.runs()).toBe(2);
  });
});

describe("the statusline with a key written as !command", () => {
  test("keeps a key the gateway refuses only a route of, runs the command again after a rotation, and asks with the new key's id", async () => {
    gateway.change({ key: "sk-line-1", keyId: "hash-line-1", userId: null, refusesRoutes: ["/spend/logs/v2"] });
    const keychain = keyCommand("line", "sk-line-1");
    const chips = await until(
      () => statuslineOf("line", keychain.command),
      (shown) => shown[0]?.text === "Today $2.00",
    );
    expect(chips.map(({ text }) => text)).toEqual(["Today $2.00", "Week $2.00", "Month $2.00"]);
    const refusedBefore = callsTo("/spend/logs/v2").length;
    await turnEnded("line", keychain.command);
    await until(
      () => (statuslineOf("line", keychain.command), callsTo("/spend/logs/v2").length),
      (count) => count > refusedBefore,
    );
    expect(keychain.runs()).toBe(1);

    keychain.rotate("sk-line-2");
    gateway.change({ key: "sk-line-2", keyId: "hash-line-2" });
    await turnEnded("line", keychain.command);
    const askedWithNewId = await until(
      () => (statuslineOf("line", keychain.command), callsTo("/user/daily/activity").some((call) => call.searchParams.get("api_key") === "hash-line-2")),
      Boolean,
    );
    expect(askedWithNewId).toBe(true);
    expect(keychain.runs()).toBe(2);
    gateway.change({ userId: undefined, refusesRoutes: [] });
  });

  test("a key refused by a route while /key/info can't be reached is kept but not taken as working, so its refusal later runs nothing at once", async () => {
    gateway.change({ key: "sk-probe-1", hangsUpOn: ["/key/info"], refusesRoutes: ["/spend/logs/v2"] });
    const keychain = keyCommand("probe", "sk-probe-1");
    const probedBefore = callsTo("/key/info").length;
    await until(
      () => (statuslineOf("probe", keychain.command), callsTo("/spend/logs/v2").length > 0 && callsTo("/key/info").length - probedBefore >= 2),
      Boolean,
    );
    expect(keychain.runs()).toBe(1);

    keychain.rotate("sk-probe-2");
    gateway.change({ key: "sk-probe-2", hangsUpOn: [], refusesRoutes: [] });
    const askedBefore = callsTo("/key/info").length;
    await turnEnded("probe", keychain.command);
    await until(
      () => (statuslineOf("probe", keychain.command), callsTo("/key/info").length),
      (count) => count > askedBefore,
    );
    expect(keychain.runs()).toBe(1);
  });

  test("a key that never worked isn't run again on the next refresh", async () => {
    const wrong = keyCommand("line-wrong", "sk-wrong");
    const [warning] = await until(
      () => statuslineOf("line-wrong", wrong.command),
      (shown) => shown[0]?.text === "⚠",
    );
    expect(warning!.hint).toContain("The gateway refused the access key (HTTP 401).");
    const askedBefore = callsTo("/key/info").length;
    await turnEnded("line-wrong", wrong.command);
    await until(
      () => (statuslineOf("line-wrong", wrong.command), callsTo("/key/info").length),
      (count) => count > askedBefore,
    );
    expect(wrong.runs()).toBe(1);
  });
});
