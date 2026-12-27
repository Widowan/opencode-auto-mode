import ui from "@opencode/ui"
import type { Choice, Item } from "./state"

export type Keys = { allow: string; always: string; session: string; deny: string }

const COMMAND_HEIGHT = 15 * 18

export function approvalPanel(view: View, item: Item, keys: Keys, choose: (choice: Choice) => void) {
  const command = item.resources.join("\n") || item.action
  const button = (text: string, bind: string, choice: Choice, variant: ButtonVariant) =>
    ui.button({ text: `${text} (${bind})`, variant, size: "small", onPress: view.Handler(() => choose(choice)) })

  return ui.frame(
    { direction: "col", w: "full", pad: 12, gap: 8, fill: "surface-1", border: "status-warning", radius: 8 },
    [
      ui.text(`Auto-mode needs your approval: ${item.action}`, { weight: "semibold", color: "status-warning" }),
      item.reason ? ui.text(item.reason, { color: "text-weak" }) : null,
      ui.box({ w: "full", maxH: COMMAND_HEIGHT, scrollY: true, fill: "bg-weak", radius: 4, pad: 8 }, [
        ui.text(command, { mono: true, selectable: true, wrap: true }),
      ]),
      ui.row({ gap: 8, wrap: true }, [
        button("Allow once", keys.allow, "once", "primary"),
        button("Allow this always", keys.always, "always", "neutral"),
        button("Allow everything this session", keys.session, "session", "neutral"),
        button("Deny", keys.deny, "reject", "danger"),
      ]),
    ].filter((node) => node !== null),
  )
}
