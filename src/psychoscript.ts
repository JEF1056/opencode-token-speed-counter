import { measure, type Message, type Snapshot } from "./measurement.js"
import { present } from "./presentation.js"

declare function require(name: string): any
declare function setInterval(cb: () => void, ms: number): number
declare function clearInterval(id: number): void

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

function normalizeMessages(json: unknown): Message[] {
  const raw = Array.isArray(json)
    ? json
    : json && typeof json === "object" && Array.isArray((json as { data?: unknown }).data)
      ? (json as { data: unknown[] }).data
      : []
  if (raw.length === 0) return []
  const items = raw as Message[]
  // /api/session/:id/message?order=desc returns newest first; measure() expects chronological order.
  if (items.length >= 2) {
    const first = items[0]?.time?.created ?? 0
    const last = items[items.length - 1]?.time?.created ?? 0
    if (first > last) return [...items].reverse()
  }
  return items
}

module.exports = plugin.defineWindow((ctx: any) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")

  let connected = Boolean(Server.IsLive())
  let timer: number | null = null

  const syncTimer = (busy: boolean) => {
    if (busy && timer === null) {
      timer = setInterval(() => {
        pill.Refresh()
      }, 250)
    } else if (!busy && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  function computeView(sessionId: string) {
    const session = Sessions.Get(sessionId)
    const busy = Boolean(session?.busy)
    const routed = Sessions.Routed()
    syncTimer(Boolean(routed && routed.id === sessionId && busy))

    const version = session ? `${session.version}:${session.messagesVersion}` : "0"
    const res = Server.Resource(
      `/api/session/${Server.EncodeUri(sessionId)}/message?limit=20&order=desc`,
      version,
      false,
    )
    const messages = normalizeMessages(res.json)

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
      return ui.col({ gap: 8, pad: 12, w: 300 }, [
        ui.row({ align: "center", justify: "between", gap: 8 }, [
          ui.text(view.title, { size: 13, weight: "semibold", color: "text-strong" }),
          ui.badge({ text: view.label }),
        ]),
        ui.divider(),
        ui.col(
          { gap: 6 },
          view.rows.map((row) =>
            row.detail !== undefined
              ? ui.row({ key: row.id, justify: "between", align: "center", gap: 12 }, [
                  ui.text(row.label, { size: 12, color: "text-weak" }),
                  ui.text(row.detail, { size: 12, mono: true, tabular: true, color: "text-base" }),
                ])
              : ui.text(row.label, { key: row.id, size: 11, color: "text-weaker" }),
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
    syncTimer(Boolean(session?.busy))
    pill.Refresh()
  })

  const changedSub = Sessions.Changed.Connect((session: any) => {
    const routed = Sessions.Routed()
    if (routed && routed.id === session?.id) {
      syncTimer(Boolean(session?.busy))
      pill.Refresh()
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
  })
})
