export type Choice = "once" | "always" | "session" | "reject"

export type Item = {
  requestID: string
  sessionID: string
  parentID?: string
  decision: "reviewing" | "ask"
  hold: boolean
  action: string
  resources: string[]
  reason?: string
  at: number
}

export function createState(Sessions: SessionsService, Tabs: TabsService) {
  let items: Item[] = []

  const parentOf = (sessionID: string): string | undefined =>
    Sessions.Get(sessionID)?.parentId ?? items.find((i) => i.sessionID === sessionID)?.parentID

  const isUnder = (sessionID: string, rootID: string): boolean => {
    let current: string | undefined = sessionID
    for (let depth = 0; current && depth < 10; depth++) {
      if (current === rootID) return true
      current = parentOf(current)
    }
    return false
  }

  const isHeld = (item: Item) => item.decision === "ask" && item.hold

  return {
    items: () => items,
    setItems: (next: Item[]) => {
      items = next
    },
    routedID: (): string | undefined => Sessions.Routed()?.id,
    visibleIDs: (): string[] => {
      const ids = new Set<string>()
      const routed = Sessions.Routed()
      if (routed) ids.add(routed.id)
      for (const tab of Tabs.List()) if (tab.sessionId) ids.add(tab.sessionId)
      return [...ids]
    },
    heldFor: (sessionID: string): Item | undefined =>
      items.find((i) => isHeld(i) && isUnder(i.sessionID, sessionID)),
    heldUnder: (sessionID: string): Item[] => items.filter((i) => isHeld(i) && isUnder(i.sessionID, sessionID)),
    heldItems: (): Item[] => items.filter(isHeld),
    isShown: (item: Item, visible: string[]): boolean => visible.some((id) => isUnder(item.sessionID, id)),
    badgeItem: (visible: string[]): Item | undefined => {
      const shown = items.filter((i) => visible.some((id) => isUnder(i.sessionID, id)))
      return shown.find(isHeld) ?? shown[0]
    },
  }
}
