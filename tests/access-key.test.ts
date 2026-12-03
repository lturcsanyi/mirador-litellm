import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import litellm from "../host.ts";
import { startFakeGateway, type FakeGateway } from "./fake-gateway.ts";

const today = new Date().toISOString().slice(0, 10);
const folder = mkdtempSync(join(tmpdir(), "litellm-key-"));
const keyFile = join(folder, "key");
const runsFile = join(folder, "runs");
/** Reads the key as a keychain would, and notes each run. */
const keyCommand = `!echo run >> '${runsFile}'; cat '${keyFile}'`;
const runs = () => readFileSync(runsFile, "utf8").split("\n").filter(Boolean).length;

let gateway: FakeGateway;
const settingsWithKey = (key: string) => (id: string) => ({ gateway: "on", url: gateway.url, key })[id] ?? null;

beforeAll(async () => {
  writeFileSync(keyFile, "sk-from-keychain-1\n");
  writeFileSync(runsFile, "");
  gateway = await startFakeGateway({ key: "sk-from-keychain-1", dailyPages: [[{ date: today, models: { "claude-sonnet": { spend: 2, requests: 4 } } }]] });
});
afterAll(async () => {
  await gateway.close();
  rmSync(folder, { recursive: true, force: true });
});

describe("an access key written as !command", () => {
  test("reaches the gateway with what the command prints, running it once for all the requests", async () => {
    expect(await litellm.checkProfile!(settingsWithKey(keyCommand))).toBe(`Reached LiteLLM 1.99.0 at ${gateway.url} with the key laptop of user-1: $2.00 spent today.`);
    expect(await litellm.checkProfile!(settingsWithKey(keyCommand))).toContain("$2.00 spent today");
    expect(runs()).toBe(1);
  });

  test("runs the command again once the gateway refuses the key it printed, as after a rotation", async () => {
    writeFileSync(keyFile, "sk-from-keychain-2\n");
    gateway.change({ key: "sk-from-keychain-2" });
    expect(await litellm.checkProfile!(settingsWithKey(keyCommand))).toContain("$2.00 spent today");
    expect(runs()).toBe(2);
  });

  test("says why a command gave no key, without what it printed", async () => {
    await expect(Promise.resolve().then(() => litellm.checkProfile!(settingsWithKey("!echo sk-secret; echo 'not in the keychain' >&2; exit 44")))).rejects.toThrow(
      "The access key's command failed (exit 44): not in the keychain",
    );
    await expect(Promise.resolve().then(() => litellm.checkProfile!(settingsWithKey("!true")))).rejects.toThrow("The access key's command printed nothing.");
  });

  test("a key the gateway refuses after a fresh run says so", async () => {
    await expect(Promise.resolve().then(() => litellm.checkProfile!(settingsWithKey("!echo sk-never-valid")))).rejects.toThrow("The gateway refused the access key (HTTP 401).");
  });
});
