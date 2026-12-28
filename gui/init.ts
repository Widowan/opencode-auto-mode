import plugin from "@opencode/plugin"
import { approvalPanel, type Keys } from "./panel"
import { createState, type Choice, type Item } from "./state"

const RPC_ID = "auto-mode"
const POLL_SECONDS = 1
const HEARTBEAT_SECONDS = 2
const FAILURE_GRACE_SECONDS = 3
const DEFAULT_NOTIFY_AFTER_SECONDS = 15

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback
}

function notifyDelay(value: unknown): number | undefined {
  if (value === false) return undefined
  if (typeof value === "number" && value >= 0) return value
  return DEFAULT_NOTIFY_AFTER_SECONDS
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + "…" : value
}

export default plugin.defineWindow((ctx) => {
  const { Server, Sessions, Tabs, Toast, Notifications } = ctx.services
  const options = ctx.options as Record<string, any>
  const configured = (options.keybinds ?? {}) as Record<string, unknown>
  const keys: Keys = {
    allow: str(configured.allow, "ctrl+shift+a"),
    always: str(configured.always, "ctrl+shift+r"),
    session: str(configured.session, "ctrl+shift+s"),
    deny: str(configured.deny, "ctrl+shift+d"),
  }
  const notifyAfter = notifyDelay(options.notifyAfterSeconds)

  const clientID = Math.random().toString(36).slice(2) + Date.now().toString(36)
  const state = createState(Sessions, Tabs)
  const changed = ctx.CreateSignal()
  const timers = new Map<string, TaskHandle>()
  let lastItems = ""
  let failing = false
  let failingSince: number | undefined
  let disposed = false

  async function rpc(method: string, input: object = {}) {
    let res: ServerResponse
    try {
      res = await Server.RpcAsync(RPC_ID, method, input)
    } catch (err) {
      res = { ok: false, status: 0, text: "", error: err instanceof Error ? err.message : String(err) }
    }
    if (res.ok) {
      failing = false
      failingSince = undefined
      return res
    }
    failingSince ??= Date.now()
    if (!failing && Date.now() - failingSince >= FAILURE_GRACE_SECONDS * 1000) {
      failing = true
      Toast.Show({
        title: "Auto-mode",
        description: `RPC ${method} failed: ${res.error ?? res.status}`,
        variant: "error",
        duration: 8,
      })
    }
    return undefined
  }

  function syncNotifications() {
    const held = state.heldItems()
    for (const [requestID, timer] of timers) {
      if (held.some((item) => item.requestID === requestID)) continue
      timer.cancel()
      timers.delete(requestID)
    }
    if (notifyAfter === undefined) return
    const visible = state.visibleIDs()
    for (const item of held) {
      if (timers.has(item.requestID) || !state.isShown(item, visible)) continue
      const firstLine = (item.resources[0] ?? item.action).split("\n")[0] ?? item.action
      timers.set(
        item.requestID,
        task.delay(notifyAfter, () =>
          Notifications.Notify({
            title: "OpenCode needs approval",
            body: `${item.action}: ${truncate(firstLine, 120)}`,
            sessionId: item.sessionID,
            sound: true,
          }),
        ),
      )
    }
  }

  async function refresh() {
    const res = await rpc("state")
    if (!res) return
    const items: Item[] = res.json?.output?.items ?? []
    state.setItems(items)
    syncNotifications()
    const key = JSON.stringify(items)
    if (key === lastItems) return
    lastItems = key
    changed.Fire()
  }

  async function choose(target: Item, choice: Choice) {
    if (choice === "session") {
      const others = state.heldUnder(target.sessionID).filter((item) => item.requestID !== target.requestID)
      await rpc("allowSession", { sessionID: target.sessionID })
      await Promise.all([target, ...others].map((item) => rpc("answer", { requestID: item.requestID, answer: "once" })))
    } else {
      await rpc("answer", { requestID: target.requestID, answer: choice })
    }
    await refresh()
  }

  const routedTarget = (): Item | undefined => {
    const routed = state.routedID()
    return routed ? state.heldFor(routed) : undefined
  }

  const commands: { id: string; title: string; bind: string; choice: Choice }[] = [
    { id: "allow", title: "Allow pending permission", bind: keys.allow, choice: "once" },
    { id: "always", title: "Allow pending permission always", bind: keys.always, choice: "always" },
    { id: "session", title: "Allow everything this session", bind: keys.session, choice: "session" },
    { id: "deny", title: "Deny pending permission", bind: keys.deny, choice: "reject" },
  ]
  for (const command of commands) {
    ctx.AddCommand({
      id: command.id,
      title: command.title,
      group: "Auto-mode",
      bind: command.bind,
      enabled: () => {
        changed.Version()
        return routedTarget() !== undefined
      },
      run: () => {
        const target = routedTarget()
        if (!target) return false
        return choose(target, command.choice)
      },
    })
  }

  ctx.AddSlot({
    id: "panel",
    at: "composer.before",
    render: (view, props) => {
      const sessionID = props.sessionId
      if (!sessionID) return null
      return view.Memo("panel", `${sessionID}:${changed.Version()}`, () => {
        const target = state.heldFor(sessionID)
        return target ? approvalPanel(view, target, keys, (choice) => choose(target, choice)) : null
      })
    },
  })

  ctx.AddComposerPill({
    id: "status",
    show: () => {
      changed.Version()
      const item = state.badgeItem(state.visibleIDs())
      if (!item) return null
      if (item.decision === "ask") return { label: "auto-mode needs your approval", tone: "warning" }
      return { label: "auto-mode reviewing", tone: "accent" }
    },
  })

  Sessions.RoutedChanged.Connect(() => changed.Fire())
  Tabs.Changed.Connect(() => changed.Fire())

  const every = (seconds: number, run: () => Promise<unknown>) =>
    task.spawn(async () => {
      while (!disposed) {
        await run()
        await task.wait(seconds)
      }
    })

  every(POLL_SECONDS, refresh)
  every(HEARTBEAT_SECONDS, () => rpc("heartbeat", { clientID, sessions: state.visibleIDs() }))

  ctx.Disposing.Connect(() => {
    disposed = true
    for (const timer of timers.values()) timer.cancel()
    timers.clear()
  })
})
