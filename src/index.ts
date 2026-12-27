import { Plugin } from "@opencode/plugin";
import { createLogger } from "./logger.js";
import { askDecisionModel, type DecisionOptions } from "./decisions.js";
import { classify } from "./tiers.js";
import { readDecisions, recordDecision } from "./state.js";
import { AutoMode } from "./rpc.js";
import { addAlwaysWithExternal, isAlwaysAllowed, noteExternal, rememberAsked, takeAsked } from "./approvals.js";
import { allowSession, isSessionAllowed } from "./sessionAllow.js";
import { type Answer, someTuiShows, waitForAnswer, writeAnswer, writeHeartbeat } from "./hold.js";
import { defaultPolicy, type PolicyOptions, type ReviewPolicy } from "./policy.js";
import { extractTranscript } from "./transcript.js";
import { scanResultContent, withInjectionWarning } from "./probe.js";
import {
  buildDecisionInput,
  buildStage1Prompt,
  buildStage2Prompt,
  parseDecision,
  parseStage1,
  withDenySuffix,
  type PermissionRequest,
} from "./reviewer.js";

const REVIEW_TIMEOUT_MS = 30_000;
const CONTEXT_TIMEOUT_MS = 3_000;
const MAX_REVIEW_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
const HOLD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_CONSECUTIVE_DENIALS = 3;
const MAX_TOTAL_DENIALS = 20;
const PENDING_MAX_AGE_MS = 90_000;

type ReviewerModel = { id: string; providerID: string; variant?: string };

let reviewCounter = 0;

const denialCounts = new Map<string, { consecutive: number; total: number }>();
const sessionInfoCache = new Map<string, { dir?: string; parentID?: string }>();

export default Plugin.define({
  id: "opencode-auto-mode",
  setup: async (ctx) => {
    const log = createLogger("events.log");
    log.log("=== plugin loaded (permission.evaluate hook) ===");

    const options = ctx.options as {
      model?: ReviewerModel;
      decisionModel?: DecisionOptions;
      review?: "all" | "prompts";
    } & PolicyOptions & { allowInProjectEdits?: boolean };
    const reviewerModel = options.model;
    const reviewScope = options.review === "prompts" ? "prompts" : "all";
    const policy = defaultPolicy(options);
    const allowInProjectEdits = options.allowInProjectEdits !== false;

    const permissionRegistration = await ctx.permission.hook("evaluate", async (event) => {
      try {
        await evaluate(ctx, event, { reviewerModel, decisionModel: options.decisionModel, reviewScope, policy, allowInProjectEdits }, log);
      } catch (err) {
        log.logJSON("hook error", { error: String(err) });
        throw err;
      }
    });

    const toolRegistration = await ctx.tool.hook("execute.after", (event) => {
      try {
        if (event.status !== "completed") return;
        const result = event.result as { content?: unknown };
        if (result?.content === undefined) return;
        if (scanResultContent(result.content)) {
          result.content = withInjectionWarning(
            result.content as string | ReadonlyArray<{ type: string; text?: string }>,
          ) as typeof result.content;
          log.logJSON("injection warning added", { sessionID: event.sessionID, tool: event.tool });
        }
      } catch (err) {
        log.logJSON("probe error", { error: String(err) });
      }
    });

    const rpcRegistration = await ctx.rpc.register(AutoMode, {
      heartbeat: async (input) => {
        const { clientID, sessions } = input as { clientID: string; sessions: string[] };
        writeHeartbeat(sessions, clientID);
        return {};
      },
      state: async () => ({ items: await pendingItems(ctx, log) }),
      answer: async (input) => {
        const { requestID, answer } = input as { requestID: string; answer: Answer };
        const rec = readDecisions()[requestID];
        if (rec?.decision === "ask" && rec.hold) writeAnswer(requestID, answer);
        return {};
      },
      allowSession: async (input) => {
        allowSession((input as { sessionID: string }).sessionID);
        return {};
      },
    });

    const abort = new AbortController();
    void watchPermissionEvents(ctx, abort.signal, log);

    return () => {
      abort.abort();
      void permissionRegistration.dispose();
      void toolRegistration.dispose();
      void rpcRegistration.dispose();
      log.log("=== plugin unloaded ===");
    };
  },
});

interface EvaluateDeps {
  reviewerModel: ReviewerModel | undefined;
  decisionModel: DecisionOptions | undefined;
  reviewScope: "all" | "prompts";
  policy: ReviewPolicy;
  allowInProjectEdits: boolean;
}

async function evaluate(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  const projectDir = await projectDirFor(ctx, event.sessionID, log);
  const classification = classify(event.action, event.resources, {
    projectDir: deps.allowInProjectEdits ? projectDir : undefined,
  });
  log.logJSON("classification", { ...classification, effect: event.effect });
  if (event.action === "external_directory") noteExternal(event.sessionID, event.resources);

  if (classification.tier === "auto-deny") {
    deny(event, classification.reason, log);
    return;
  }

  if (event.effect === "deny") return;

  if (await isSessionAllowed(event.sessionID, (id) => parentIDFor(ctx, id, log))) {
    event.effect = "allow";
    event.message = "auto-approved: session allow-all";
    return;
  }

  if (projectDir && isAlwaysAllowed(projectDir, event.action, event.resources)) {
    event.effect = "allow";
    event.message = "auto-approved: previously allowed always";
    return;
  }

  if (classification.tier === "auto-allow") {
    event.effect = "allow";
    event.message = `auto-approved: ${classification.reason}`;
    return;
  }

  if (deps.reviewScope === "prompts" && event.effect !== "ask") return;

  await reviewWithLLM(ctx, event, deps, projectDir, log);
}

interface Evaluation {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  effect: "allow" | "deny" | "ask";
  message?: string;
}

interface PluginContext {
  generate: {
    text(input: { prompt: string; model?: ReviewerModel | null }): Promise<{ text: string }>;
  };
  session: {
    get(input: { sessionID: string }): Promise<{ parentID?: string; location?: { directory?: string } }>;
    context(input: { sessionID: string }): Promise<unknown[]>;
  };
  event: {
    subscribe(input: { types: string[]; signal: AbortSignal }): AsyncIterable<{
      type: string;
      data: Record<string, unknown>;
    }>;
  };
}

async function sessionInfoFor(
  ctx: PluginContext,
  sessionID: string,
  log: ReturnType<typeof createLogger>,
): Promise<{ dir?: string; parentID?: string }> {
  const cached = sessionInfoCache.get(sessionID);
  if (cached) return cached;
  try {
    const info = await withTimeout(ctx.session.get({ sessionID }), CONTEXT_TIMEOUT_MS);
    const entry = { dir: info?.location?.directory, parentID: info?.parentID };
    sessionInfoCache.set(sessionID, entry);
    return entry;
  } catch (err) {
    log.log(`session lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

async function projectDirFor(
  ctx: PluginContext,
  sessionID: string,
  log: ReturnType<typeof createLogger>,
): Promise<string | undefined> {
  return (await sessionInfoFor(ctx, sessionID, log)).dir;
}

async function parentIDFor(
  ctx: PluginContext,
  sessionID: string,
  log: ReturnType<typeof createLogger>,
): Promise<string | undefined> {
  return (await sessionInfoFor(ctx, sessionID, log)).parentID;
}

async function pendingItems(ctx: PluginContext, log: ReturnType<typeof createLogger>) {
  const now = Date.now();
  const items = [];
  for (const rec of Object.values(readDecisions())) {
    const pending = rec.decision === "reviewing" || (rec.decision === "ask" && rec.hold);
    const maxAge = rec.hold ? HOLD_TIMEOUT_MS : PENDING_MAX_AGE_MS;
    if (!pending || now - rec.at >= maxAge || !rec.action) continue;
    const parentID = await parentIDFor(ctx, rec.sessionID, log);
    items.push({
      requestID: rec.requestID,
      sessionID: rec.sessionID,
      ...(parentID ? { parentID } : {}),
      decision: rec.decision as "reviewing" | "ask",
      hold: rec.hold === true,
      action: rec.action,
      resources: rec.resources ?? [],
      ...(rec.reason ? { reason: rec.reason } : {}),
      at: rec.at,
    });
  }
  return items;
}

// "Allow always" is saved by OpenCode as an allow rule, but the evaluate hook
// cannot tell that rule from the default allow, so the plugin remembers the
// replies itself and skips review for matching requests.
async function watchPermissionEvents(
  ctx: PluginContext,
  signal: AbortSignal,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const event of ctx.event.subscribe({ types: ["permission.asked", "permission.replied"], signal })) {
        const data = event.data as {
          id?: string;
          requestID?: string;
          sessionID: string;
          action?: string;
          resources?: string[];
          save?: string[];
          reply?: string;
        };
        if (event.type === "permission.asked" && data.id && data.action) {
          rememberAsked({
            id: data.id,
            sessionID: data.sessionID,
            action: data.action,
            resources: data.resources ?? [],
            save: data.save,
          });
        } else if (event.type === "permission.replied" && data.requestID) {
          const req = takeAsked(data.requestID);
          if (!req || data.reply !== "always") continue;
          const dir = await projectDirFor(ctx, req.sessionID, log);
          if (!dir) continue;
          const patterns = req.save?.length ? req.save : req.resources;
          addAlwaysWithExternal(dir, req.sessionID, req.action, patterns);
          log.logJSON("always remembered", { dir, action: req.action, patterns });
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      log.log(`permission event stream failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (signal.aborted) return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function transcriptFor(ctx: PluginContext, sessionID: string): Promise<string | undefined> {
  const messages = await withTimeout(ctx.session.context({ sessionID }), CONTEXT_TIMEOUT_MS);
  return extractTranscript(messages);
}

async function reviewWithLLM(
  ctx: PluginContext,
  event: Evaluation,
  deps: EvaluateDeps,
  projectDir: string | undefined,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  log.log("reviewing...");

  const reviewID = `review-${Date.now()}-${reviewCounter++}`;
  recordDecision({
    requestID: reviewID,
    sessionID: event.sessionID,
    decision: "reviewing",
    reason: "",
    at: Date.now(),
    action: event.action,
    resources: [...event.resources],
  });

  let transcript: string | undefined;
  try {
    transcript = await transcriptFor(ctx, event.sessionID);
  } catch (err) {
    log.log(`transcript lookup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const req: PermissionRequest = {
    action: event.action,
    resources: [...event.resources],
    agent: event.agent,
    projectDir,
    transcript,
    isDelegation: event.action === "task" || event.action === "subagent",
  };

  let decision: "allow" | "deny" | "ask";
  let reason: string;

  if (deps.decisionModel) {
    const verdict = await attemptDecision(buildDecisionInput(req, deps.policy), deps.decisionModel, log);
    if (!verdict) return escalate(ctx, event, reviewID, "auto-mode decision model failed — please decide yourself", projectDir, log);
    log.logJSON("decision model verdict", verdict);
    ({ decision, reason } = verdict);
  } else {
    const stage1 = await attemptReview(ctx, buildStage1Prompt(req, deps.policy), deps.reviewerModel, log);
    if (!stage1) return escalate(ctx, event, reviewID, "auto-mode reviewer failed — please decide yourself", projectDir, log);

    const triage = parseStage1(stage1.text);
    log.logJSON("stage1 triage", { triage, text: stage1.text.slice(0, 80) });
    if (triage === "allow") {
      event.effect = "allow";
      event.message = "auto-approved: fast-path triage passed";
      recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "allow", reason: event.message, at: Date.now() });
      noteApproval(event.sessionID);
      return;
    }

    const result = await attemptReview(ctx, buildStage2Prompt(req, deps.policy), deps.reviewerModel, log);
    if (!result) return escalate(ctx, event, reviewID, "auto-mode reviewer failed — please decide yourself", projectDir, log);

    log.logJSON("reviewer response", result);

    ({ decision, reason } = parseDecision(result.text));
  }
  log.log(`decision: ${decision} — ${reason}`);

  if (decision !== "ask") {
    recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision, reason, at: Date.now() });
  }

  if (decision === "allow") {
    event.effect = "allow";
    event.message = reason;
    noteApproval(event.sessionID);
    return;
  }

  if (decision === "deny") {
    const backstop = denialBackstop(event.sessionID);
    if (backstop) {
      event.effect = "ask";
      event.message = backstop;
      recordDecision({ requestID: reviewID, sessionID: event.sessionID, decision: "ask", reason: backstop, at: Date.now() });
      return;
    }
    deny(event, reason, log);
    return;
  }

  return escalate(ctx, event, reviewID, reason, projectDir, log);
}

function deny(event: Evaluation, reason: string, log: ReturnType<typeof createLogger>): void {
  const counts = denialCounts.get(event.sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(event.sessionID, counts);
  log.logJSON("denial", counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    event.effect = "ask";
    event.message =
      `auto-mode blocked ${counts.total} actions in this session (backstop) — please decide yourself. Last block: ${reason}`;
    return;
  }
  event.effect = "deny";
  event.message = withDenySuffix(reason);
}

function denialBackstop(sessionID: string): string | undefined {
  const counts = denialCounts.get(sessionID) ?? { consecutive: 0, total: 0 };
  counts.consecutive += 1;
  counts.total += 1;
  denialCounts.set(sessionID, counts);
  if (counts.consecutive >= MAX_CONSECUTIVE_DENIALS || counts.total >= MAX_TOTAL_DENIALS) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
    return `auto-mode blocked ${counts.total} actions in this session (backstop) — please decide yourself`;
  }
  return undefined;
}

function noteApproval(sessionID: string): void {
  const counts = denialCounts.get(sessionID);
  if (counts) {
    counts.consecutive = 0;
    denialCounts.set(sessionID, counts);
  }
}

// Ask the user. When a TUI shows the session, keep the request open and let the
// TUI panel answer, so the built-in dialog never appears. Otherwise (no TUI,
// timeout) fall back to a plain `ask`.
async function escalate(
  ctx: PluginContext,
  event: Evaluation,
  reviewID: string,
  reason: string,
  projectDir: string | undefined,
  log: ReturnType<typeof createLogger>,
): Promise<void> {
  log.log(`escalating to user: ${reason}`);
  noteApproval(event.sessionID);

  const base = { requestID: reviewID, sessionID: event.sessionID, reason, at: Date.now() };
  const holdable = await someTuiShows(event.sessionID, (id) => parentIDFor(ctx, id, log));
  if (!holdable) {
    recordDecision({ ...base, decision: "ask" });
    event.effect = "ask";
    event.message = reason;
    return;
  }

  recordDecision({ ...base, decision: "ask", hold: true, action: event.action, resources: [...event.resources] });
  const answer = await waitForAnswer(reviewID, HOLD_TIMEOUT_MS);
  log.log(`user answer: ${answer ?? "none (timed out)"}`);

  if (answer === undefined) {
    recordDecision({ ...base, at: Date.now(), decision: "expired" });
    event.effect = "ask";
    event.message = reason;
    return;
  }
  if (answer === "reject") {
    recordDecision({ ...base, at: Date.now(), decision: "deny", reason: "rejected by you" });
    event.effect = "deny";
    event.message = "rejected by the user";
    return;
  }
  if (answer === "always" && projectDir) addAlwaysWithExternal(projectDir, event.sessionID, event.action, event.resources);
  recordDecision({ ...base, at: Date.now(), decision: "allow", reason: "approved by you" });
  event.effect = "allow";
  event.message = "approved by the user";
}

async function attemptDecision(
  input: string,
  options: DecisionOptions,
  log: ReturnType<typeof createLogger>,
): Promise<{ decision: "allow" | "deny" | "ask"; reason: string } | undefined> {
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt++) {
    try {
      return await askDecisionModel(input, options);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.log(`decision attempt ${attempt}/${MAX_REVIEW_ATTEMPTS} failed: ${msg}`);
      if (attempt < MAX_REVIEW_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }
  return undefined;
}

async function attemptReview(
  ctx: PluginContext,
  prompt: string,
  reviewerModel: ReviewerModel | undefined,
  log: ReturnType<typeof createLogger>,
): Promise<{ text: string } | undefined> {
  for (let attempt = 1; attempt <= MAX_REVIEW_ATTEMPTS; attempt++) {
    try {
      // Upstream generate.text takes only { prompt, model } — no session ID /
      // headers passthrough (verified on @opencode/plugin 2.0.14), so reviews
      // run without session affinity.
      return await withTimeout(ctx.generate.text({ prompt, model: reviewerModel ?? null }), REVIEW_TIMEOUT_MS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.log(`review attempt ${attempt}/${MAX_REVIEW_ATTEMPTS} failed: ${msg}`);
      if (attempt < MAX_REVIEW_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  log.log("all review attempts failed — falling back to user");
  return undefined;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
