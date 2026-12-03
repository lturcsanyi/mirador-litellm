import { GatewayProblem } from "./gateway.ts";

const COMMAND_MS = 10_000;
/** A command whose key the gateway refused, or that failed, runs again at most this often, so a prompt behind it can't come back every refresh. */
const RERUN_AFTER_MS = 60_000;

/** The command an access key written as `!command` names, such as one that reads the key from the keychain; null for a key typed out. */
export const commandOf = (key: string): string | null => {
  const written = key.trim();
  return written.startsWith("!") ? written.slice(1).trim() || null : null;
};

/** One run of a key's command, which every request shares until the gateway refuses the key it printed. */
export interface KeyRun {
  key: Promise<string>;
  startedAt: number;
  /** The gateway took the key: a refusal after that means it was rotated. */
  accepted: boolean;
  /** The gateway refused the key, or the command failed: a new run starts once RERUN_AFTER_MS has passed. */
  spent: boolean;
}

const runsOfCommands = new Map<string, KeyRun>();

/** After the command exits, how long a child it left behind may keep its output open before the group is killed. */
const PIPES_GRACE_MS = 200;

/** A pipe read as it comes, so what it held is there even when the process group is killed before it closes. */
function readAsItComes(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for await (const chunk of stream) chunks.push(chunk);
  })().catch(() => {});
  return { done, text: () => Buffer.concat(chunks).toString("utf8") };
}

function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group has ended already.
  }
}

/**
 * What the command prints, run in a process group of its own, which is killed as a whole after `timeoutMs`: a child of
 * the command that holds its output would keep it waiting otherwise. A child it leaves running once it exits, such as
 * `(sleep 30 &)`, gets PIPES_GRACE_MS, and the exit code judges the run.
 */
export async function keyPrintedBy(command: string, timeoutMs = COMMAND_MS): Promise<string> {
  if (process.platform === "win32") throw new GatewayProblem("An access key written as !command works on macOS and Linux only.");
  const run = Bun.spawn(["/bin/sh", "-c", command], { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  const printed = readAsItComes(run.stdout);
  const complaint = readAsItComes(run.stderr);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(run.pid);
  }, timeoutMs);
  const exitCode = await run.exited;
  clearTimeout(timer);
  const pipesClosed = Promise.all([printed.done, complaint.done]);
  await Promise.race([pipesClosed, Bun.sleep(PIPES_GRACE_MS)]);
  killGroup(run.pid);
  await pipesClosed;
  if (timedOut) throw new GatewayProblem(`The access key's command didn't finish within ${timeoutMs / 1000} seconds.`);
  if (run.signalCode) throw new GatewayProblem(`The access key's command was stopped by ${run.signalCode}.`);
  const firstLine = complaint.text().trim().split("\n")[0]?.slice(0, 200);
  if (exitCode !== 0) throw new GatewayProblem(`The access key's command failed (exit ${exitCode})${firstLine ? `: ${firstLine}` : "."}`);
  const key = printed.text().trim();
  if (!key) throw new GatewayProblem("The access key's command printed nothing.");
  return key;
}

/** The run whose key to send: the command's last one, or a new one when there was none or it is spent and old enough; null for a key typed out. */
export function keyRunOf(key: string, now = Date.now()): KeyRun | null {
  const command = commandOf(key);
  if (command === null) return null;
  const known = runsOfCommands.get(command);
  if (known && (!known.spent || now - known.startedAt < RERUN_AFTER_MS)) return known;
  const run: KeyRun = { key: keyPrintedBy(command), startedAt: now, accepted: false, spent: false };
  run.key.catch(() => (run.spent = true));
  runsOfCommands.set(command, run);
  return run;
}

/** The key to send: the key typed out, or what its command printed. */
export const accessKeyOf = (key: string): Promise<string> => keyRunOf(key)?.key ?? Promise.resolve(key.trim());

/** The gateway refused the run's key itself: the next ask runs the command again, at once when the key had worked before, as after a rotation. */
export function refused(key: string, run: KeyRun) {
  run.spent = true;
  const command = commandOf(key);
  if (run.accepted && command !== null && runsOfCommands.get(command) === run) runsOfCommands.delete(command);
}

/** Test connection, which the user asks for after fixing the command or its keychain item: it runs the command again if its last run was spent. */
export function rerunIfSpent(key: string) {
  const command = commandOf(key);
  if (command !== null && runsOfCommands.get(command)?.spent) runsOfCommands.delete(command);
}
