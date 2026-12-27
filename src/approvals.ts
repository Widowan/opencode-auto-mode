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
