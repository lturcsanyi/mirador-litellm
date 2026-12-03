import { GatewayProblem } from "./gateway.ts";

const COMMAND_MS = 10_000;

/** The command an access key written as `!command` names, such as one that reads the key from the keychain; null for a key typed out. */
export const commandOf = (key: string): string | null => {
  const written = key.trim();
  return written.startsWith("!") ? written.slice(1).trim() || null : null;
};

/** Each command's key, kept until the gateway refuses it: a keychain item stays the same until it is rotated. */
const keysOfCommands = new Map<string, Promise<string>>();

async function keyPrintedBy(command: string): Promise<string> {
  const run = Bun.spawn(["/bin/sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: COMMAND_MS });
  const [printed, complaint, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (run.signalCode) throw new GatewayProblem(`The access key's command didn't finish within ${COMMAND_MS / 1000} seconds.`);
  const firstLine = complaint.trim().split("\n")[0]?.slice(0, 200);
  if (exitCode !== 0) throw new GatewayProblem(`The access key's command failed (exit ${exitCode})${firstLine ? `: ${firstLine}` : "."}`);
  const key = printed.trim();
  if (!key) throw new GatewayProblem("The access key's command printed nothing.");
  return key;
}

/** The key to send: the key typed out, or what its command prints, run once for every caller until it is forgotten. */
export function accessKeyOf(key: string): Promise<string> {
  const command = commandOf(key);
  if (command === null) return Promise.resolve(key.trim());
  const known = keysOfCommands.get(command);
  if (known) return known;
  const running = keyPrintedBy(command);
  keysOfCommands.set(command, running);
  running.catch(() => forgetAccessKey(key, running));
  return running;
}

/** The gateway refused the key a command printed, or the command failed: the next ask runs it again, for a key that was rotated. */
export function forgetAccessKey(key: string, used: Promise<string>) {
  const command = commandOf(key);
  if (command !== null && keysOfCommands.get(command) === used) keysOfCommands.delete(command);
}
