export interface AskedRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: readonly string[];
  save?: readonly string[];
}

const asked = new Map<string, AskedRequest>();
const always = new Map<string, Map<string, string[]>>();

const MAX_ASKED = 200;

export function wildcardMatch(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  // A trailing " *" also matches the bare command, as OpenCode does.
  const body = escaped.endsWith(" .*") ? `${escaped.slice(0, -3)}( .*)?` : escaped;
  return new RegExp(`^${body}$`, "s").test(value);
}

export function rememberAsked(req: AskedRequest): void {
  asked.set(req.id, req);
  if (asked.size > MAX_ASKED) {
    const oldest = asked.keys().next().value;
    if (oldest !== undefined) asked.delete(oldest);
  }
}

export function takeAsked(id: string): AskedRequest | undefined {
  const req = asked.get(id);
  asked.delete(id);
  return req;
}

export function addAlways(projectKey: string, action: string, patterns: readonly string[]): void {
  const byAction = always.get(projectKey) ?? new Map<string, string[]>();
  const existing = byAction.get(action) ?? [];
  for (const pattern of patterns) if (!existing.includes(pattern)) existing.push(pattern);
  byAction.set(action, existing);
  always.set(projectKey, byAction);
}

export function isAlwaysAllowed(
  projectKey: string,
  action: string,
  resources: readonly string[],
): boolean {
  const patterns = always.get(projectKey)?.get(action);
  if (!patterns || resources.length === 0) return false;
  return resources.every((resource) => patterns.some((pattern) => wildcardMatch(pattern, resource)));
}

// A shell command touching a directory outside the project raises an
// external_directory request just before the shell one. Remembering "always"
// for the command should cover that directory too.
const EXTERNAL_WINDOW_MS = 2 * 60 * 1000;
const recentExternal = new Map<string, { at: number; resources: string[] }>();

export function noteExternal(sessionID: string, resources: readonly string[]): void {
  recentExternal.set(sessionID, { at: Date.now(), resources: [...resources] });
}

export function addAlwaysWithExternal(
  projectKey: string,
  sessionID: string,
  action: string,
  patterns: readonly string[],
): void {
  addAlways(projectKey, action, patterns);
  const external = recentExternal.get(sessionID);
  if (action === "external_directory" || !external || Date.now() - external.at > EXTERNAL_WINDOW_MS) return;
  addAlways(projectKey, "external_directory", external.resources);
}
