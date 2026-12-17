import { measure, type Message, type Snapshot } from "./measurement.js"
import { present } from "./presentation.js"

declare function require(name: string): any
declare function setInterval(cb: () => void, ms: number): number
declare function clearInterval(id: number): void

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

function normalizeMessages(json: unknown, session?: any): Message[] {
  const raw = Array.isArray(json)
    ? json
    : json && typeof json === "object" && Array.isArray((json as { data?: unknown }).data)
      ? (json as { data: unknown[] }).data
      : []
  if (raw.length === 0) return []
  const items = raw as Message[]
  const ordered =
    items.length >= 2 && (items[0]?.time?.created ?? 0) > (items[items.length - 1]?.time?.created ?? 0)
      ? [...items].reverse()
      : [...items]

  if (session?.usage && session?.usageMessageId) {
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      const m = ordered[i]
      if (m && m.id === session.usageMessageId && !m.tokens) {
        ordered[i] = {
          ...m,
          tokens: {
            output: session.usage.output ?? 0,
            reasoning: session.usage.reasoning ?? 0,
          },
        }
        break
      }
    }
  }
  return ordered
}

module.exports = plugin.defineWindow((ctx: any) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")

  let connected = Boolean(Server.IsLive())
  let timer: number | null = null
  let tickCount = 0

  const messagesCache = new Map<string, Message[]>()
  const versionCache = new Map<string, string>()
  const inFlight = new Set<string>()
  const pendingFetch = new Set<string>()

  async function fetchMessages(sessionId: string) {
    if (!sessionId) return
    if (inFlight.has(sessionId)) {
      pendingFetch.add(sessionId)
      return
    }
    inFlight.add(sessionId)
    try {
      const res = await Server.RequestAsync(
        "GET",
        `/api/session/${Server.EncodeUri(sessionId)}/message?limit=20&order=desc`,
      )
      if (res?.ok && res.json !== undefined) {
        const session = Sessions.Get(sessionId)
        messagesCache.set(sessionId, normalizeMessages(res.json, session))
        pill.Refresh()
      }
    } catch {
      // Keep last known messages on transient errors so the pill never flickers.
    } finally {
      inFlight.delete(sessionId)
      if (pendingFetch.delete(sessionId)) {
        void fetchMessages(sessionId)
      }
    }
  }

  const syncTimer = (sessionId: string | undefined, busy: boolean) => {
    if (busy && timer === null) {
      tickCount = 0
      timer = setInterval(() => {
        tickCount += 1
        const routed = Sessions.Routed()
        if (routed?.id && tickCount % 2 === 0) {
          void fetchMessages(routed.id)
        }
        pill.Refresh()
      }, 250)
    } else if (!busy && timer !== null) {
      clearInterval(timer)
      timer = null
      if (sessionId) void fetchMessages(sessionId)
    }
  }

  function computeView(sessionId: string) {
    const session = Sessions.Get(sessionId)
    const busy = Boolean(session?.busy)
    const routed = Sessions.Routed()
    if (routed && routed.id === sessionId) {
      syncTimer(sessionId, busy)
    }

    const ver = session ? `${session.version}:${session.messagesVersion}` : "0"
    if (versionCache.get(sessionId) !== ver) {
      versionCache.set(sessionId, ver)
      void fetchMessages(sessionId)
    }

    const messages = messagesCache.get(sessionId) ?? []
    const snapshot: Snapshot = {
      server: session?.serverId ?? "local",
      session: sessionId,
      connected,
      running: busy,
      messages,
    }
    const measurement = measure(snapshot, Date.now())
    const locale = I18n.Locale()?.tag ?? "en-US"
    return present(measurement, locale, true, (n) => I18n.Number(n, { maximumFractionDigits: 1 }))
  }

  const pill = ctx.AddComposerPill({
    id: "speed",
    show(props: { sessionId: string; directory: string }) {
      const view = computeView(props.sessionId)
      return {
        label: view.label,
        title: view.title,
      }
    },
    renderMenu(_view: any, props: { sessionId: string; directory: string }) {
      const view = computeView(props.sessionId)
      return ui.col({ gap: 8, pad: 10, w: "full" }, [
        ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
          ui.text(view.title, { size: 13, weight: "semibold", color: "text-strong", shrink: false }),
          ui.badge({ text: view.label }),
        ]),
        ui.divider(),
        ui.col(
          { gap: 6, w: "full" },
          view.rows.map((row) =>
            row.detail !== undefined
              ? ui.row({ key: row.id, w: "full", justify: "between", align: "start", gap: 10 }, [
                  ui.text(row.label, { size: 12, color: "text-weak", shrink: false }),
                  ui.text(row.detail, {
                    size: 12,
                    mono: true,
                    tabular: true,
                    color: "text-base",
                    grow: 1,
                    shrink: true,
                    wrap: true,
                    textAlign: "end",
                  }),
                ])
              : ui.text(row.label, { key: row.id, w: "full", size: 11, color: "text-weaker", wrap: true }),
          ),
        ),
      ])
    },
  })

  const connectedSub = Server.Connected.Connect((isConnected: boolean) => {
    connected = Boolean(isConnected)
    pill.Refresh()
  })

  const routedSub = Sessions.RoutedChanged.Connect((session: any) => {
    if (session?.id) void fetchMessages(session.id)
    syncTimer(session?.id, Boolean(session?.busy))
    pill.Refresh()
  })

  const changedSub = Sessions.Changed.Connect((session: any) => {
    const routed = Sessions.Routed()
    if (routed && routed.id === session?.id) {
      syncTimer(session.id, Boolean(session?.busy))
      pill.Refresh()
    }
  })

  const eventSub = Server.OnEvent("session.").Connect((ev: any) => {
    const routed = Sessions.Routed()
    const sid = ev?.data?.sessionID ?? ev?.data?.info?.sessionID
    if (routed && (!sid || sid === routed.id)) {
      void fetchMessages(routed.id)
    }
  })

  ctx.Disposing.Connect(() => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    connectedSub?.Disconnect?.()
    routedSub?.Disconnect?.()
    changedSub?.Disconnect?.()
    eventSub?.Disconnect?.()
  })
})
