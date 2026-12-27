/** @jsxImportSource @opentui/solid */
import { Show, type JSX } from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { Context } from "@opencode/plugin/tui/context";
import type { ResolvedTheme } from "@opencode/theme/tui";

export type Choice = "once" | "always" | "session" | "reject";

export interface ApprovalRequest {
  action: string;
  resources: readonly string[];
  message?: string;
}

export interface PanelKeys {
  once: string;
  always: string;
  session: string;
  deny: string;
  scrollUp: string;
  scrollDown: string;
}

// "ctrl+alt+a" -> "C-M-a"
function emacsKey(bind: string): string {
  const names: Record<string, string> = { up: "↑", down: "↓", pageup: "PgUp", pagedown: "PgDn" };
  return bind
    .split("+")
    .map((part) => ({ ctrl: "C", alt: "M", shift: "S", meta: "M" })[part] ?? names[part] ?? part)
    .join("-");
}

const COMMAND_ROWS = 8;
const SCROLL_ROWS = 3;

function Button(props: { label: string; onPress: () => void; theme: ResolvedTheme }): JSX.Element {
  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      borderStyle="single"
      borderColor={props.theme.text.muted}
      onMouseUp={() => props.onPress()}
    >
      <text fg={props.theme.text.base}>{props.label}</text>
    </box>
  );
}

// Rendered above the prompt, so the transcript stays visible. "Allow once" and
// "Deny" are bound by the badge layer; this layer adds "always", "session" and
// scrolling, and only exists while the panel is shown.
export function ApprovalPanel(props: {
  request: ApprovalRequest;
  keys: PanelKeys;
  choose: (choice: Choice) => void;
  keymap: Pick<Context["keymap"], "layer">;
  theme: ResolvedTheme;
}): JSX.Element {
  const { theme } = props;
  const keys = props.keys;
  const show = (bind: string) => emacsKey(bind);
  let box: ScrollBoxRenderable | undefined;

  const scroll = (rows: number) => () => {
    box?.scrollBy(rows);
  };

  props.keymap.layer(() => ({
    mode: "base",
    commands: [
      { id: "auto-mode.panel.always", bind: keys.always, run: () => props.choose("always") },
      { id: "auto-mode.panel.session", bind: keys.session, run: () => props.choose("session") },
      { id: "auto-mode.panel.down", bind: keys.scrollDown, run: scroll(SCROLL_ROWS) },
      { id: "auto-mode.panel.up", bind: keys.scrollUp, run: scroll(-SCROLL_ROWS) },
    ],
  }));

  const command = props.request.resources.join("\n") || props.request.action;

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} borderStyle="single" borderColor={theme.text.feedback.warning.base}>
      <text fg={theme.text.feedback.warning.base}>Auto-mode needs your approval: {props.request.action}</text>
      <Show when={props.request.message}>
        <text fg={theme.text.muted} wrapMode="word">
          {props.request.message}
        </text>
      </Show>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          box = el;
        }}
        maxHeight={COMMAND_ROWS}
        flexShrink={0}
      >
        <text fg={theme.text.base} wrapMode="char">
          {command}
        </text>
      </scrollbox>
      <box flexDirection="row" gap={2}>
        <Button label={`Allow once (${show(keys.once)})`} onPress={() => props.choose("once")} theme={theme} />
        <Button label={`Allow this always (${show(keys.always)})`} onPress={() => props.choose("always")} theme={theme} />
        <Button
          label={`Allow everything this session (${show(keys.session)})`}
          onPress={() => props.choose("session")}
          theme={theme}
        />
        <Button label={`Deny (${show(keys.deny)})`} onPress={() => props.choose("reject")} theme={theme} />
      </box>
      <text fg={theme.text.muted}>
        {show(keys.scrollUp)}/{show(keys.scrollDown)} or the mouse wheel: scroll the command
      </text>
    </box>
  );
}
