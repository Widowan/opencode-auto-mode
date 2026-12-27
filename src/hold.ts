import * as fs from "node:fs";
import * as path from "node:path";

// The server plugin can keep a permission request open while the user decides
// in the TUI panel, so OpenCode's built-in dialog never appears. The two sides
// talk through small files in /tmp, like state.json.
const DIR = "/tmp/opencode-auto-mode";
const ANSWERS_FILE = `${DIR}/answers.json`;
const HEARTBEAT_PREFIX = "tui-";
const HEARTBEAT_MAX_AGE_MS = 5_000;
const GUI_HEARTBEAT_PRUNE_MS = 60_000;
const POLL_MS = 300;
const MAX_DEPTH = 10;

export type Answer = "once" | "always" | "session" | "reject";

function readJSON(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function write(file: string, value: unknown): void {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch {
    // best effort — without the file the request falls back to the built-in dialog
  }
}

// GUI clients beat through the server RPC, so their files get a client ID
// instead of the PID (and still match the "tui-" prefix).
export function heartbeatFile(clientID?: string): string {
  const name = clientID === undefined ? String(process.pid) : `gui-${clientID.replace(/[^\w-]/g, "_").slice(0, 64)}`;
  return path.join(DIR, `${HEARTBEAT_PREFIX}${name}.json`);
}

// Announce a TUI (or a GUI client) and the sessions it shows.
export function writeHeartbeat(sessionIDs: readonly string[], clientID?: string): void {
  write(heartbeatFile(clientID), { at: Date.now(), sessions: sessionIDs });
}

export function removeHeartbeat(clientID?: string): void {
  fs.rmSync(heartbeatFile(clientID), { force: true });
}

export function writeAnswer(requestID: string, answer: Answer): void {
  const all = readJSON(ANSWERS_FILE);
  all[requestID] = answer;
  write(ANSWERS_FILE, all);
}

function liveSessions(now = Date.now()): Set<string> {
  const ids = new Set<string>();
  let files: string[] = [];
  try {
    files = fs.readdirSync(DIR).filter((f) => f.startsWith(HEARTBEAT_PREFIX));
  } catch {
    return ids;
  }
  for (const file of files) {
    const beat = readJSON(path.join(DIR, file)) as { at?: number; sessions?: string[] };
    const age = typeof beat.at === "number" ? now - beat.at : Infinity;
    // GUI windows never remove their own beat (it is written by the server), so drop old ones here.
    if (file.startsWith(`${HEARTBEAT_PREFIX}gui-`) && age > GUI_HEARTBEAT_PRUNE_MS) fs.rmSync(path.join(DIR, file), { force: true });
    if (age > HEARTBEAT_MAX_AGE_MS) continue;
    for (const id of beat.sessions ?? []) ids.add(id);
  }
  return ids;
}

// Server side: true when a live TUI shows the session or one of its ancestors.
export async function someTuiShows(
  sessionID: string,
  parentOf: (id: string) => Promise<string | undefined>,
): Promise<boolean> {
  const live = liveSessions();
  if (live.size === 0) return false;
  let current: string | undefined = sessionID;
  for (let depth = 0; current && depth < MAX_DEPTH; depth++) {
    if (live.has(current)) return true;
    current = await parentOf(current);
  }
  return false;
}

export async function waitForAnswer(requestID: string, timeoutMs: number): Promise<Answer | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const all = readJSON(ANSWERS_FILE);
    const answer = all[requestID];
    if (typeof answer === "string") {
      delete all[requestID];
      write(ANSWERS_FILE, all);
      return answer as Answer;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return undefined;
}
