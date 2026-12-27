# opencode-auto-mode

> **Fork notice:** originally forked from
> [mellena1/opencode-auto-mode](https://github.com/mellena1/opencode-auto-mode)
> and developed separately since.
> It adds an approval panel above the prompt, "allow always" memory, an "allow
> everything this session" option, held prompts (no duplicate built-in
> dialog), desktop notifications and a decision-model backend. It is not
> published to npm; use it by pointing the plugin at a local checkout.

An OpenCode v2 server plugin that mimics
[Claude Code's auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode):
a cheap LLM reviews each permission request and auto-**approves**,
auto-**denies**, or **falls back to the user** when uncertain.

## Setup

1. Add the published package to your global config
   (`~/.config/opencode/opencode.jsonc`):

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [
       {
         "package": "@widowan/opencode-auto-mode",
         "options": {
           "model": { "id": "<cheap-model-id>", "providerID": "<your-provider>" }
         }
       }
     ]
   }
   ```

   Omit `model` to use your location's default model. Pick something cheap —
   it runs on every tier-3 permission evaluation.

2. Restart the OpenCode service so the plugin loads:

   ```sh
   opencode service restart
   ```

3. Verify it's working:

   ```sh
   tail -f /tmp/opencode-auto-mode/events.log
   # look for: "=== plugin loaded (permission.evaluate hook) ==="
   ```

   On Linux logs and decision records live under `/tmp/opencode-auto-mode/`
   (OS temp dir elsewhere). They must stay outside the project — writing
   inside a watched dir causes config-reload loops.

No extra `permissions` rules are required: the `permission.evaluate` hook runs
for allowed decisions too, so the plugin sees requests even without an `ask`
rule. Keep a fallback rule such as
`{ "action": "shell", "resource": "*", "effect": "ask" }` if you want prompts
when the plugin is disabled.

The TUI badge loads automatically from the same package (it exports `./tui`) —
no separate registration needed.

## Options

```jsonc
{
  "package": "@widowan/opencode-auto-mode",
  "options": {
    "model": { "id": "<cheap-model-id>", "providerID": "<your-provider>" },
    "review": "all",
    "allowInProjectEdits": true,
    "trusted": [...],
    "blocks": [...],
    "exceptions": [...]
  }
}
```

- **`model`** — cheap LLM used for tier-3 review. Omit to use your
  location's default model.
- **`decisionModel`** — use a dedicated decision model (for example `jev-latest`) instead of a chat model. It is called through `POST <baseURL>/decisions` with two yes/no questions (harmful, authorized) and judged by probability. When set, `model` is not used for review.
  ```jsonc
  "decisionModel": {
    "model": "jev-latest",
    "baseURL": "https://llmgate.example/v1",
    "apiKeyFile": "~/.secrets/LITELLM_API_KEY",   // or "apiKey"
    "allowBelowHarm": 0.3, "denyAtHarm": 0.85, "minAuthorized": 0.5   // optional
  }
  ```
  Allow: harm below `allowBelowHarm` and authorized. Deny: harm at least `denyAtHarm` and not authorized. Anything else, or any error, asks you.
- **`review`** — `"all"` (default) reviews every evaluation that reaches
  tier 3, including ones OpenCode would silently allow. `"prompts"` reviews
  only evaluations whose computed effect is already `ask`.
- **`allowInProjectEdits`** — `true` (default) auto-allows `edit`/`write`
  when every target is inside the session's project directory. `false`
  sends them to the reviewer. When the project directory is unknown, edits
  go to review.
- **`trusted` / `blocks` / `exceptions`** — override the reviewer's policy
  slots (trust boundary, block rules, narrow carve-outs). Omit for the
  conservative defaults in `src/policy.ts`.

- **`notifyAfterSeconds`** (TUI plugin) — send a desktop notification if an escalated prompt is still unanswered after this many seconds, only while the terminal is not focused. Default `15`; `0` notifies immediately; `false` disables it.
- **`notifyDesktop`** (TUI plugin) — send the reminder with `notify-send` (a real desktop notification). Default `true`.
- **`notifyAttention`** (TUI plugin) — fallback: use OpenCode's `attention.notify` (a terminal notification shown inside the TUI plus the attention sound, which needs `attention.*` in `cli.json`) when `notifyDesktop` is off or `notify-send` fails. Default `true`.

For `keybinds.allow` / `keybinds.deny` (manual allow/deny commands), see
[TUI status indicator](#tui-status-indicator).

## How it works

The plugin registers a `permission.evaluate` hook, which OpenCode runs after
its own permission rules are evaluated but before an action runs or a
permission prompt is published:

```
permission evaluation (after config rules)
          │
          ▼
    classify (tier 1/2/3)
          │
     ┌────┼────────┐
     ▼    ▼        ▼
  auto-  auto-   LLM review
  allow  deny    (tier 3)
     │    │        │
     ▼    ▼        ▼
  effect effect  LLM decides
  allow  deny     │
                  │
             ┌────┼────┐
             ▼    ▼    ▼
           ALLOW DENY  ASK
             │    │    │
             ▼    ▼    ▼
          effect effect effect "ask"
          allow  deny   (+ reason shown
                         in the permission dialog)
```

Because the hook decides *before* the prompt is published, there is no race
with the host's permission dialog: when the plugin allows or denies, no dialog
appears at all; when it escalates, the dialog opens with the reviewer's
explanation attached.

### Tiered review

Inspired by [Anthropic's Claude Code auto mode](https://www.anthropic.com/engineering/claude-code-auto-mode)
and [pi-auto-reviewer](https://github.com/vinzenzu/pi-auto-reviewer):

- **Tier 1 (auto-allow, instant, no LLM cost)**: safe read-only commands —
  `ls`, `cat`, `grep`, `git status`, `git log`, `git diff`, `echo`,
  `whoami`, `pwd`, `npm list`, plus `read` / `glob` / `grep` / `websearch`
  actions, etc. `edit` / `write` inside the project directory is also
  auto-allowed (reviewable via version control); edits outside it, or when
  the project directory is unknown, go to review.
  `external_directory` requests whose directory resolves inside the project
  (for example `/home/...` when the project is under `/var/home/...`) are
  auto-allowed too. Paths are compared after resolving symlinks.

- **Tier 2 (auto-deny, instant)**: catastrophic commands — `rm -rf /`,
  `sudo`, `chmod 777`, `dd`, `mkfs`, `shutdown`, `reboot`, fork bombs, etc.

- **Tier 3 (LLM review)**: everything else → two-stage review. Stage 1 is
  a cheap BLOCK/ALLOW triage that errs toward blocking (unclear output
  blocks); only flagged actions pay for stage 2 reasoning, which decides
  ALLOW, DENY, or ASK. Chained commands (`&&`, `||`, `;`, pipes, redirects,
  command substitution) are evaluated as one action. The reviewer sees your
  recent user messages plus prior tool calls (assistant prose and tool
  outputs are stripped so injections can't talk it into a bad call) and
  applies conservative intent rules: related to your goal is not the same as
  authorized. Subagent delegations (`task` / `subagent`) are always reviewed,
  since the orchestrator's instruction is not your authorization.

By default tier 3 reviews **every** evaluation that reaches it, including
actions OpenCode's rules would silently allow. Explicit `deny` rules are
respected as-is (the hook leaves them denied). Set `"review": "prompts"` to
only review evaluations whose computed effect is already `ask` — the
lower-cost behavior.

Repeated denials escalate to you as a backstop (3 in a row or 20 total per
session, for both tier-2 and reviewer DENY decisions). Approvals and
escalations reset the consecutive count.

Tool outputs are also screened for prompt-injection patterns (`ignore
previous instructions`, `curl … | bash`, credential exfiltration); matches
get a warning prepended so the agent treats them as untrusted data.

### Failure handling

- Up to 3 review attempts with a 1-second delay between attempts and a 30s
  timeout per attempt (handles startup races where model connections aren't
  ready yet). Session/project context lookups time out after 3s and continue
  without that context.
- On all failures, the hook escalates to `ask` with a failure note → the user
  decides.

## TUI status indicator

The same package ships a TUI plugin (`./tui` entrypoint, `src/tui.tsx`) that
shows what auto-mode is doing while you work. The CLI loads it automatically
from the server plugin — no separate registration needed:

- A small badge in the top-right corner of the screen (above dialogs):
  spinner + `auto-mode reviewing` while the reviewer LLM is thinking,
  spinner + `auto-mode needs your approval` when it escalates to you. The
  badge clears as soon as the permission is answered.
- `allow` / `deny` commands (command palette + keybindings) so you can
  answer an escalated permission yourself at any time. They are only enabled
  once a real permission request exists (not while the reviewer is still
  thinking).

For CLI-only usage against a remote server, register the package in `cli.json`
so the badge stays active locally:

```jsonc
// ~/.config/opencode/cli.json
{
  "plugins": [
    { "package": "@widowan/opencode-auto-mode", "options": {} }
  ]
}
```

For local development, point the package field at the local checkout:

```jsonc
{
  "plugins": [
    { "package": "/path/to/opencode-auto-mode/src/tui.tsx", "options": {} }
  ]
}
```

- **`keybinds.allow` / `keybinds.deny`** — keybindings for the manual
  allow/deny commands (defaults: `ctrl+alt+a` / `ctrl+alt+d`).

### Approval panel

When the reviewer escalates a request, the TUI plugin shows a panel above the prompt (the built-in permission dialog stays too; whichever is answered first wins). The transcript stays visible.

- `ctrl+alt+a` Allow once, `ctrl+alt+r` Allow this always, `ctrl+alt+s` Allow everything this session, `ctrl+alt+d` Deny. Configurable through `keybinds.allow`, `always`, `session`, `deny`.
- The full command is shown in a scrollable box (`ctrl+alt+up` / `ctrl+alt+down`, `keybinds.scrollUp` / `scrollDown`), so long heredocs can be read before approving.
- "Allow this always" is remembered by the server plugin per project directory (in memory, lost on restart) and skips review for matching requests.
- "Allow everything this session" skips review for that session and its subagents, via `/tmp/opencode-auto-mode/session-allow.json` (the TUI and the server must share `/tmp`). Tier-2 auto-deny and configured `deny` rules still apply.

## Desktop (GUI)

The package also ships an OpenCode Desktop plugin (`./gui-experimental`, the `gui/` folder; experimental contract `1.22`). The same `plugins` entry loads it, and Desktop asks for confirmation on first load (and again when the GUI files change). It provides:

- An approval panel above the composer with the full command in a scrollable box and four choices: Allow once, Allow this always, Allow everything this session, Deny.
- A status pill above the composer: `auto-mode reviewing` / `auto-mode needs your approval`.
- Keybinds (defaults `ctrl+shift+a` / `ctrl+shift+r` / `ctrl+shift+s` / `ctrl+shift+d`), set with `keybinds.allow`, `always`, `session`, `deny`. They only act while a request is waiting for the shown session.
- A notification (`OpenCode needs approval`) when an escalated request is still pending after `notifyAfterSeconds` (default `15`, `0` immediately, `false` off). Desktop shows it only when the window is not in front.

The GUI talks to the server plugin through its RPC (`auto-mode`, `src/rpc.ts`, capability `server-rpc`), not through `/tmp` files. While a Desktop window is open it sends a heartbeat, so escalated requests are held for the panel; without one the built-in dialog is used. Desktop and the server are expected to run on the same machine. `notifyDesktop` and `notifyAttention` are TUI-only and ignored by the GUI.

## Files

| File | Purpose |
|------|---------|
| `src/rpc.ts` | Server RPC (`auto-mode`: `heartbeat`, `state`, `answer`, `allowSession`) used by the Desktop GUI |
| `gui/plugin.toml` | Desktop GUI manifest (id, contract `1.22`, capability `server-rpc`) |
| `gui/init.ts` | Desktop GUI plugin: polls the RPC, heartbeat, panel slot, status pill, keybind commands, notifications |
| `gui/panel.ts` | Desktop GUI approval panel (`ui.*` nodes) |
| `gui/state.ts` | Desktop GUI state: pending requests, visible sessions, subagent ancestry |
| `src/index.ts` | Server plugin: registers `permission.evaluate` + `tool.execute.after` (injection screen) hooks, fetches transcript/project context, runs two-stage LLM review with denial backstop |
| `src/tui.tsx` | TUI plugin: shows review-in-progress / needs-approval status in a top-right badge, plus manual allow/deny commands and keybindings |
| `src/panel.tsx` | TUI approval panel above the prompt: full scrollable command and once / always / session / deny choices |
| `src/approvals.ts` | In-memory "allow always" memory (wildcard patterns per project) |
| `src/sessionAllow.ts` | Session allow-all file shared between the TUI and the server plugin |
| `src/tiers.ts` | Command classification: auto-allow, auto-deny, or defer to LLM review (incl. in-project fast path) |
| `src/decisions.ts` | Decision-model backend (`/decisions` API) and probability-to-verdict mapping |
| `src/reviewer.ts` | Two-stage review prompts (triage + reasoning) with intent/block policy, and ALLOW/DENY/ASK parsing |
| `src/policy.ts` | Default trust boundary, block rules, and allow exceptions (overridable via options) |
| `src/transcript.ts` | Minimal transcript builder: recent user messages + tool calls only (assistant prose/outputs stripped) |
| `src/probe.ts` | Heuristic prompt-injection screen for tool outputs |
| `src/state.ts` | Decision records under the OS temp dir (`/tmp/opencode-auto-mode/state.json` on Linux) — the channel that feeds the TUI badge during review |
| `src/logger.ts` | File logger under the OS temp dir (`events.log`) — must stay outside the project to avoid triggering an infinite config reload loop |

## Logs

```sh
tail -f /tmp/opencode-auto-mode/events.log
```

## Limitations

- **Review latency on allowed actions**: by default tier 3 reviews every
  evaluation, including ones OpenCode would have allowed silently — expect a
  reviewer round-trip on those. Use `"review": "prompts"` for the
  lower-cost scope.
- **Log path**: logs and decision records are written under the OS temp dir
  (`/tmp/opencode-auto-mode/` on Linux) to avoid triggering config reload
  loops. Writing inside `.opencode/` or the project root causes the server to
  detect a file change and reload the plugin in an infinite loop.

## Development

```sh
bun install
bun run typecheck
bun test
```

To test local changes, register the checkout directly in your global config:

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "plugins": [
    {
      // Local directory (not a file path — the server resolves <dir>/index.ts
      // and ignores package.json exports). The repo ships that entrypoint.
      "package": "/path/to/opencode-auto-mode",
      "options": { "model": { "id": "...", "providerID": "..." } }
    }
  ]
}
```

The plugin tracks the published docs at
<https://opencode.ai/v2/docs/build/plugins> and
<https://opencode.ai/v2/docs/build/plugins/cli>.