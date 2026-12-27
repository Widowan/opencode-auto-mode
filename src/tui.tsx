/** @jsxImportSource @opentui/solid */
import { execFile } from "node:child_process";
import { createMemo, createSignal, Show, type JSX } from "solid-js";
import { Plugin } from "@opencode/plugin/tui";
import type { Context } from "@opencode/plugin/tui/context";
import type { ResolvedTheme } from "@opencode/theme/tui";
import { readDecisions } from "./state.js";
import { removeHeartbeat, writeAnswer, writeHeartbeat } from "./hold.js";
import { allowSession } from "./sessionAllow.js";
import { ApprovalPanel, type Choice } from "./panel.js";
import { createLogger } from "./logger.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_RESOURCE = 48;
const POLL_MS = 400;
// Reviews with the decision model finish in well under a second; keep the
// "reviewing" badge up this long so it is actually noticeable.
const MIN_SHOW_MS = 1_500;
const STALE_MS = 90_000;
const DEFAULT_NOTIFY_AFTER_SECONDS = 15;

type Reply = "once" | "reject";

type Pending = {
  requestID: string;
  sessionID: string;
  action: string;
  resource: string;
  at: number;
  escalated: boolean;
  resources: string[];
  message?: string;
  hold?: boolean;
};

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function notifyDelay(value: unknown): number | undefined {
  if (value === false) return undefined;
  if (typeof value === "number" && value >= 0) return value;
  return DEFAULT_NOTIFY_AFTER_SECONDS;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

// `ctx.data.session.list()` is unreliable across betas: on 0.0.0-beta-17823
// the host's session store memo never invalidates, so iterating sessions to
// find pending permissions sees an empty list forever. Instead the badge is
// fed by permission events plus the server plugin's decision file: tier-3
// reviews run inside the evaluate hook BEFORE a permission request exists,
// so "reviewing" records (synthetic IDs) create spinner entries, and the
// permission.asked event that follows an escalation adopts the matching
// entry so its spinner time carries over.
function Badge(props: {
  pending: () => Pending | undefined;
  answer: (reply: "once" | "reject") => Promise<void>;
  allowKey: string;
  denyKey: string;
  keymap: Pick<Context["keymap"], "layer">;
  theme: () => ResolvedTheme;
}): JSX.Element {
  const theme = props.theme();

  props.keymap.layer(() => ({
    mode: "base",
    commands: [
      {
        id: "auto-mode.allow",
        title: "Allow pending permission",
        group: "Auto-mode",
        palette: true,
        bind: props.allowKey,
        // Only real, escalated requests can be answered — during review no
        // server-side permission request exists yet.
        enabled: () => props.pending()?.escalated === true,
        run: () => {
          void props.answer("once");
        },
      },
      {
        id: "auto-mode.deny",
        title: "Deny pending permission",
        group: "Auto-mode",
        palette: true,
        bind: props.denyKey,
        enabled: () => props.pending()?.escalated === true,
        run: () => {
          void props.answer("reject");
        },
      },
    ],
  }));

  const thinking = createMemo(() => {
    const p = props.pending();
    return p !== undefined && !p.escalated;
  });
  const label = createMemo(() => (thinking() ? "reviewing" : "needs your approval"));

  // The glyph comes from opentui's intrinsic <spinner>, not our own timer:
  // npm installs can split solid-js into two instances (the plugin's exact
  // pin vs @opentui/solid's peer pin), which freezes timer-driven signal
  // renders. The spinner element animates on its own renderable, so the
  // badge works regardless of how dependencies resolve.
  return (
    <box flexDirection="row" gap={1}>
      <spinner frames={SPINNER_FRAMES} interval={120} color={theme.text.feedback.warning.base} />
      <text fg={theme.text.feedback.warning.base}>auto-mode {label()}</text>
    </box>
  );
}

export default Plugin.define({
  id: "opencode-auto-mode",
  setup: async (ctx) => {
    const options = ctx.options as Record<string, any>;
    const keybinds = (options.keybinds ?? {}) as Record<string, unknown>;
    const allowKey = str(keybinds.allow, "ctrl+alt+a");
    const denyKey = str(keybinds.deny, "ctrl+alt+d");
    const alwaysKey = str(keybinds.always, "ctrl+alt+r");
    const sessionKey = str(keybinds.session, "ctrl+alt+s");
    const scrollUpKey = str(keybinds.scrollUp, "ctrl+alt+up");
    const scrollDownKey = str(keybinds.scrollDown, "ctrl+alt+down");
    const notifyAfter = notifyDelay(options.notifyAfterSeconds);
    const notifyDesktop = options.notifyDesktop !== false;
    const notifyAttention = options.notifyAttention !== false;
    const log = createLogger("tui.log");

    // Set below, once the dialog helpers exist; called for real (replyable)
    // permission requests only.
    let onEscalated: (p: Pending) => void = () => {};
    let onResolved: (requestID: string) => void = () => {};

    // Own pending list, fed by events. Keeping it locally (instead of reading
    // the host's session store) makes the badge independent of host store
    // behavior across betas.
    const [pending, setPending] = createSignal<Pending[]>([]);
    const firstSeen = new Map<string, number>();
    // Request ID -> when the poll first showed it (so a finished review is not shown twice).
    const shown = new Map<string, number>();

    const addPending = (data: {
      id: string;
      sessionID: string;
      action: string;
      resources: readonly string[];
      message?: string;
    }) => {
      if (pending().some((p) => p.requestID === data.id)) return;
      // An asked event means the server plugin's review already finished with
      // ASK. Adopt a matching in-review entry so its spinner duration carries
      // over instead of restarting the badge from scratch.
      const inReview = pending().find(
        (p) => !p.escalated && p.sessionID === data.sessionID && p.action === data.action,
      );
      if (inReview) {
        firstSeen.delete(inReview.requestID);
        setPending((prev) =>
          prev.map((p) =>
            p === inReview
              ? { ...p, requestID: data.id, escalated: true, resources: [...data.resources], message: data.message }
              : p,
          ),
        );
        firstSeen.set(data.id, inReview.at);
        onEscalated({
          ...inReview,
          requestID: data.id,
          escalated: true,
          resources: [...data.resources],
          message: data.message,
        });
        return;
      }
      const at = firstSeen.get(data.id) ?? Date.now();
      firstSeen.set(data.id, at);
      const entry: Pending = {
        requestID: data.id,
        sessionID: data.sessionID,
        action: data.action,
        resource: truncate(data.resources.join(" ") || data.action, MAX_RESOURCE),
        at,
        escalated: true,
        resources: [...data.resources],
        message: data.message,
      };
      setPending((prev) => [...prev, entry]);
      onEscalated(entry);
    };

    const removePending = (requestID: string) => {
      firstSeen.delete(requestID);
      setPending((prev) => prev.filter((p) => p.requestID !== requestID));
      onResolved(requestID);
    };

    // Primary channel: the host data bus. Some host versions forward only a
    // subset of event types, so the raw server stream below is the fallback;
    // handlers dedupe by request ID.
    const unsubs = [
      ctx.data.on("permission.asked", (event) => addPending(event.data)),
      ctx.data.on("permission.replied", (event) => removePending(event.data.requestID)),
    ];

    // Fallback channel: the raw server event stream, with reconnection.
    const abort = new AbortController();
    const runStream = async () => {
      while (!abort.signal.aborted) {
        try {
          for await (const event of ctx.client.event.subscribe({ signal: abort.signal })) {
            if (event.type === "permission.asked") addPending(event.data);
            else if (event.type === "permission.replied") removePending(event.data.requestID);
          }
        } catch {
          // fall through to reconnect
        }
        if (abort.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    };
    void runStream();

    // Reconcile with the server plugin's decision file:
    // - "reviewing" records create spinner entries (they precede any event,
    //   since the evaluate hook runs before the request is published)
    // - "ask" escalates the entry, "allow"/"deny" resolves it
    // - entries that outlived every record and the review window are pruned
    const poll = setInterval(() => {
      snapshotView();
      writeHeartbeat([...visibleIDs()]);
      const decisions = readDecisions();
      const now = Date.now();
      let next = pending();
      let dirty = false;
      const newlyEscalated: Pending[] = [];

      for (const [reviewID, rec] of Object.entries(decisions)) {
        const held = rec.decision === "ask" && rec.hold === true;
        const recentlyDone = (rec.decision === "allow" || rec.decision === "deny") && now - rec.at < MIN_SHOW_MS;
        if (rec.decision !== "reviewing" && !held && !recentlyDone) continue;
        if (shown.has(reviewID)) continue;
        if (now - rec.at >= STALE_MS) continue;
        shown.set(reviewID, now);
        firstSeen.set(reviewID, rec.at);
        const entry: Pending = {
            requestID: reviewID,
            sessionID: rec.sessionID,
            action: rec.action ?? "",
            resource: truncate(
              (rec.resources ?? []).join(" ") || rec.action || "",
              MAX_RESOURCE,
            ),
            at: rec.at,
            escalated: held,
            hold: held || undefined,
            resources: [...(rec.resources ?? [])],
        };
        next = [...next, entry];
        if (held) newlyEscalated.push(entry);
        dirty = true;
      }

      const reconciled: Pending[] = [];
      for (const p of next) {
        const record = decisions[p.requestID];
        if (record?.decision === "allow" || record?.decision === "deny" || record?.decision === "expired") {
          if (now - (shown.get(p.requestID) ?? 0) < MIN_SHOW_MS) {
            reconciled.push(p);
            continue;
          }
          firstSeen.delete(p.requestID);
          shown.delete(p.requestID);
          dirty = true;
          continue;
        }
        if (record?.decision === "ask" && (!p.escalated || p.hold !== record.hold)) {
          const escalated = { ...p, escalated: true, hold: record.hold };
          reconciled.push(escalated);
          if (!p.escalated) newlyEscalated.push(escalated);
          dirty = true;
          continue;
        }
        if (!record && now - p.at >= STALE_MS) {
          firstSeen.delete(p.requestID);
          dirty = true;
          continue;
        }
        reconciled.push(p);
      }
      if (dirty) setPending(reconciled);
      for (const p of newlyEscalated) onEscalated(p);
    }, POLL_MS);

    // View scoping: decision records live in a machine-global file (and on
    // shared servers permission events are global too), so without filtering
    // every open TUI would badge other TUIs' reviews. Router + tabs state is
    // client-local — a foreign session is never the current route nor an open
    // tab here — which discriminates both separate-server and shared-server
    // setups. Snapshotted on the existing poll tick (1s granularity is fine
    // for a status badge) instead of relying on host reactivity.
    const [visibleIDs, setVisibleIDs] = createSignal<ReadonlySet<string>>(new Set());
    const snapshotView = () => {
      const ids = new Set<string>();
      try {
        if (ctx.ui.tabs.enabled()) {
          for (const tab of ctx.ui.tabs.list()) ids.add(tab.sessionID);
        }
      } catch {
        // tabs unavailable — route only
      }
      try {
        const route = ctx.ui.router.current();
        if (route.type === "session") ids.add(route.sessionID);
      } catch {
        // router unavailable — tabs only
      }
      const key = [...ids].sort().join(",");
      const prev = [...visibleIDs()].sort().join(",");
      if (key !== prev) setVisibleIDs(ids);
    };
    snapshotView();

    const mostRecent = createMemo(() => {
      const visible = visibleIDs();
      const requests = pending().filter((p) => visible.has(p.sessionID));
      return requests.length > 0 ? requests[requests.length - 1] : undefined;
    });

    const replyTo = async (target: Pending, decision: "once" | "always" | "reject") => {
      if (target.hold) {
        writeAnswer(target.requestID, decision);
        return;
      }
      try {
        await ctx.client.permission.reply({
          sessionID: target.sessionID,
          requestID: target.requestID,
          decision,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.ui.toast.show({
          variant: "error",
          title: "Auto-mode",
          message: `Failed to reply: ${message}`,
          duration: 4000,
        });
      }
    };

    const answer = async (reply: "once" | "reject") => {
      const pendingRequest = mostRecent();
      if (!pendingRequest) return;
      await replyTo(pendingRequest, reply);
    };

    const isInSession = (sessionID: string, rootID: string): boolean => {
      let current: string | undefined = sessionID;
      for (let depth = 0; current && depth < 10; depth++) {
        if (current === rootID) return true;
        try {
          current = ctx.data.session.get(current)?.parentID;
        } catch {
          return false;
        }
      }
      return false;
    };

    const choose = async (target: Pending, choice: Choice) => {
      if (choice === "session") {
        allowSession(target.sessionID);
        const others = pending().filter(
          (p) => p.escalated && p.requestID !== target.requestID && isInSession(p.sessionID, target.sessionID),
        );
        await Promise.all([target, ...others].map((p) => replyTo(p, "once")));
        return;
      }
      await replyTo(target, choice);
    };

    const notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const panelTarget = (sessionID: string): Pending | undefined =>
      pending().find((p) => p.escalated && isInSession(p.sessionID, sessionID));

    onEscalated = (p) => {
      snapshotView();
      if (!visibleIDs().has(p.sessionID)) return;
      if (notifyAfter === undefined) return;
      const firstLine = (p.resources[0] ?? p.action).split("\n")[0] ?? p.action;
      notifyTimers.set(
        p.requestID,
        setTimeout(() => {
          notifyTimers.delete(p.requestID);
          if (!pending().some((x) => x.requestID === p.requestID)) return;
          const title = "OpenCode needs approval";
          const message = `${p.action}: ${truncate(firstLine, 120)}`;
          // OpenCode's own notification is a terminal escape sequence (shown
          // in the TUI, plus the attention sound). It is the fallback when
          // notify-send is disabled or fails.
          const native = () => {
            if (!notifyAttention) return;
            ctx.attention
              .notify({ title, message, notification: { when: "blurred" }, sound: { name: "permission", when: "always" } })
              .then((result) => log.logJSON("notify result", result))
              .catch((err) => log.log(`notify failed: ${err instanceof Error ? err.message : String(err)}`));
          };
          if (!notifyDesktop) {
            native();
            return;
          }
          execFile("notify-send", ["-a", "OpenCode", "-t", "10000", title, message], (error) => {
            if (!error) {
              log.log("notify-send ok");
              return;
            }
            log.log(`notify-send failed: ${error.message}`);
            native();
          });
        }, notifyAfter * 1000),
      );
    };

    onResolved = (requestID) => {
      const timer = notifyTimers.get(requestID);
      if (timer) clearTimeout(timer);
      notifyTimers.delete(requestID);
    };

    const disposePanel = ctx.ui.slot({
      append: "session.composer.top",
      render: (input) => (
        <Show when={panelTarget(input.sessionID)}>
          {(() => {
            const target = () => panelTarget(input.sessionID)!;
            return (
            <ApprovalPanel
              request={{ action: target().action, resources: target().resources, message: target().message }}
              keys={{
                once: allowKey,
                always: alwaysKey,
                session: sessionKey,
                deny: denyKey,
                scrollUp: scrollUpKey,
                scrollDown: scrollDownKey,
              }}
              choose={(choice: Choice) => void choose(target(), choice)}
              keymap={ctx.keymap}
              theme={ctx.theme}
            />
            );
          })()}
        </Show>
      ),
    });

    // Top-right overlay, above the permission dialog (which covers the bottom
    // bar). Only visible while this TUI has a session with a pending review:
    // spinner while reviewing, ⚠ when it needs the user.
    const disposeBadge = ctx.ui.slot({
      append: "app",
      render: () => (
        <Show when={mostRecent() !== undefined}>
          <box position="absolute" top={0} right={0} zIndex={10_000}>
            <Badge
              pending={mostRecent}
              answer={answer}
              allowKey={allowKey}
              denyKey={denyKey}
              keymap={ctx.keymap}
              theme={() => ctx.theme}
            />
          </box>
        </Show>
      ),
    });

    return () => {
      for (const unsub of unsubs) unsub();
      abort.abort();
      clearInterval(poll);
      removeHeartbeat();
      for (const timer of notifyTimers.values()) clearTimeout(timer);
      disposeBadge();
      disposePanel();
    };
  },
});