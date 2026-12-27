import * as fs from "node:fs";
import * as path from "node:path";

export const SESSION_ALLOW_FILE = "/tmp/opencode-auto-mode/session-allow.json";

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_DEPTH = 10;

export function readAllowedSessions(now = Date.now()): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(SESSION_ALLOW_FILE, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return {};
    const result: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === "number" && now - at < MAX_AGE_MS) result[id] = at;
    }
    return result;
  } catch {
    return {};
  }
}

export function allowSession(sessionID: string): void {
  const all = readAllowedSessions();
  all[sessionID] = Date.now();
  try {
    fs.mkdirSync(path.dirname(SESSION_ALLOW_FILE), { recursive: true });
    fs.writeFileSync(SESSION_ALLOW_FILE, JSON.stringify(all, null, 2));
  } catch {
    // best effort — without the file the reviewer simply keeps running
  }
}

// True when the session, or any ancestor reached through `parentOf`, is allowed.
export async function isSessionAllowed(
  sessionID: string,
  parentOf: (id: string) => Promise<string | undefined>,
): Promise<boolean> {
  const allowed = readAllowedSessions();
  if (Object.keys(allowed).length === 0) return false;
  let current: string | undefined = sessionID;
  for (let depth = 0; current && depth < MAX_DEPTH; depth++) {
    if (current in allowed) return true;
    current = await parentOf(current);
  }
  return false;
}
