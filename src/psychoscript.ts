import { measure, type Message, type Snapshot } from "./measurement.js"
import { present } from "./presentation.js"

declare function require(name: string): any
declare function setInterval(cb: () => void, ms: number): number
declare function clearInterval(id: number): void
declare function setTimeout(cb: () => void, ms: number): number
declare function clearTimeout(id: number): void

const IDLE_HIDE_MS = 5 * 60 * 1000

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

interface LiveBuffer {
  messageId: string
  created: number
  firstToken?: number
  streamed?: number
  completed?: number
  tokens?: { output: number; reasoning: number }
  textParts: Map<number, string>
  reasoningParts: Map<number, string>
  toolInputParts: Map<string, string>
}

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

function mergeLiveBuffer(messages: Message[], buf: LiveBuffer | undefined, session?: any): Message[] {
  if (!buf) return messages
  const liveParts: { type: string; text: string }[] = []
  for (const text of buf.reasoningParts.values()) {
    if (text) liveParts.push({ type: "reasoning", text })
  }
  for (const text of buf.textParts.values()) {
    if (text) liveParts.push({ type: "text", text })
  }
  for (const text of buf.toolInputParts.values()) {
    if (text) liveParts.push({ type: "text", text })
  }

  const idx = messages.findLastIndex((m) => m.id === buf.messageId)
  if (idx !== -1) {
    const base = messages[idx]
    if (base.time.streamed !== undefined && base.tokens) return messages
    const merged: Message = {
      ...base,
      time: {
        ...base.time,
        created: base.time.created || buf.created,
        firstToken: base.time.firstToken ?? buf.firstToken,
        streamed: base.time.streamed ?? buf.streamed,
        completed: base.time.completed ?? buf.completed,
      },
      tokens: base.tokens ?? buf.tokens,
      content: liveParts.length > 0 ? liveParts : base.content,
    }
    const copy = [...messages]
    copy[idx] = merged
    return copy
  }

  const synthetic: Message = {
    id: buf.messageId,
    type: "assistant",
    model:
      session?.providerId && session?.modelId
        ? { providerID: session.providerId, id: session.modelId }
        : undefined,
    time: {
      created: buf.created,
      firstToken: buf.firstToken,
      streamed: buf.streamed,
      completed: buf.completed,
    },
    tokens: buf.tokens,
    content: liveParts,
  }
  return [...messages, synthetic]
}

module.exports = plugin.defineWindow((ctx: any) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")

  let connected = Boolean(Server.IsLive())
  let timer: number | null = null
  let idleTimer: number | null = null
  let lastRefreshAt = 0

  function refreshThrottled(force = false) {
    const now = Date.now()
    if (!force && now - lastRefreshAt < 250) return
    lastRefreshAt = now
    pill.Refresh()
  }

  const messagesCache = new Map<string, Message[]>()
  const versionCache = new Map<string, string>()
  const liveBuffers = new Map<string, LiveBuffer>()
  const lastRateCache = new Map<string, { rate: number; approximate: boolean }>()
  const inFlight = new Set<string>()
  const pendingFetch = new Set<string>()

  function getOrCreateBuffer(sessionId: string, messageId: string): LiveBuffer {
    const existing = liveBuffers.get(sessionId)
    if (existing && existing.messageId === messageId) return existing
    const fresh: LiveBuffer = {
      messageId,
      created: Date.now(),
      textParts: new Map(),
      reasoningParts: new Map(),
      toolInputParts: new Map(),
    }
    liveBuffers.set(sessionId, fresh)
    return fresh
  }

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
        `/api/session/${Server.EncodeUri(sessionId)}/message?limit=100&order=desc`,
      )
      if (res?.ok && res.json !== undefined) {
        const session = Sessions.Get(sessionId)
        messagesCache.set(sessionId, normalizeMessages(res.json, session))
        refreshThrottled(true)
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
      timer = setInterval(() => {
        refreshThrottled(true)
      }, 250)
    } else if (!busy && timer !== null) {
      clearInterval(timer)
      timer = null
      if (sessionId) void fetchMessages(sessionId)
    }
  }

  const syncIdleTimer = (busy: boolean, completedAt: number | undefined) => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    if (!busy && completedAt !== undefined) {
      const remaining = IDLE_HIDE_MS - (Date.now() - completedAt)
      if (remaining > 0) {
        idleTimer = setTimeout(() => {
          idleTimer = null
          pill.Refresh()
        }, remaining + 50)
      }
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

    const baseMessages = messagesCache.get(sessionId) ?? []
    const messages = mergeLiveBuffer(baseMessages, liveBuffers.get(sessionId), session)
    const snapshot: Snapshot = {
      server: session?.serverId ?? "local",
      session: sessionId,
      connected,
      running: busy,
      messages,
    }
    const measurement = measure(snapshot, Date.now())
    if (routed && routed.id === sessionId) {
      syncIdleTimer(busy, measurement.completedAt)
    }
    const locale = I18n.Locale()?.tag ?? "en-US"
    const view = present(measurement, locale, true, (n) => I18n.Number(n, { maximumFractionDigits: 1 }))
    return { measurement, view, busy }
  }

  function renderStatTile(label: string, value: string, fill = "surface-1") {
    return ui.col(
      {
        grow: 1,
        shrink: true,
        gap: 2,
        px: 9,
        py: 7,
        radius: 7,
        fill,
        border: "border-weak",
      },
      [
        ui.text(label, { size: 10, color: "text-weaker", noWrap: true }),
        ui.text(value, { size: 12, weight: "semibold", mono: true, tabular: true, color: "text-strong", noWrap: true }),
      ],
    )
  }

  function renderDetailRow(label: string, value: string, mono = true) {
    return ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
      ui.text(label, { size: 11, color: "text-weak", shrink: false }),
      ui.text(value, { size: 11, mono, tabular: mono, color: "text-base", truncate: true, shrink: true }),
    ])
  }

  const pill = ctx.AddComposerPill({
    id: "speed",
    show(props: { sessionId: string; directory: string }) {
      const { measurement, view, busy } = computeView(props.sessionId)
      if (measurement.rate !== undefined) {
        lastRateCache.set(props.sessionId, {
          rate: measurement.rate,
          approximate: measurement.approximate,
        })
      }

      if (!busy) {
        if (measurement.rate === undefined) return null
        if (measurement.completedAt !== undefined && Date.now() - measurement.completedAt >= IDLE_HIDE_MS) {
          return null
        }
      }

      const cached = lastRateCache.get(props.sessionId)
      const activeRate = measurement.rate ?? cached?.rate ?? measurement.conversation?.rate
      const activeApprox =
        measurement.rate !== undefined
          ? measurement.approximate
          : cached
            ? cached.approximate
            : Boolean(measurement.conversation?.approximate)
      const rateText =
        activeRate !== undefined
          ? `${activeApprox ? "≈ " : ""}${I18n.Number(Math.round(activeRate), { maximumFractionDigits: 0 })} tok/s`
          : "— tok/s"
      const tone =
        measurement.status === "failed"
          ? "danger"
          : measurement.status === "interrupted" || measurement.status === "disconnected"
            ? "warning"
            : measurement.status === "done"
              ? "success"
              : undefined
      return {
        label: rateText,
        title: view.title,
        ...(tone ? { tone } : {}),
      }
    },
    renderMenu(_view: any, props: { sessionId: string; directory: string }) {
      const { measurement, view } = computeView(props.sessionId)
      const rowVal = (id: string) => view.rows.find((r) => r.id === id)?.detail ?? "—"
      const fmtInt = (n: number | undefined) =>
        n === undefined ? "—" : I18n.Number(Math.round(n), { maximumFractionDigits: 0 })
      const fmtSec = (n: number | undefined) =>
        n === undefined ? "—" : `${n.toFixed(1).replace(/\.0$/, "")} s`
      const isLive = measurement.status === "streaming" || measurement.status === "waiting" || measurement.status === "tools"
      const isDone = measurement.status === "done"
      const statusText =
        measurement.status === "streaming"
          ? "Generating"
          : measurement.status === "tools"
            ? "Tool running"
            : measurement.status === "waiting"
              ? "Waiting"
              : measurement.status === "done"
                ? "Done"
                : measurement.status === "failed"
                  ? "Failed"
                  : measurement.status === "interrupted"
                    ? "Interrupted"
                    : "Disconnected"
      const heroRate =
        measurement.rate !== undefined
          ? `${measurement.approximate ? "≈ " : ""}${fmtInt(measurement.rate)} tok/s`
          : statusText
      const conv = measurement.conversation
      const convPrefix = conv?.approximate ? "≈ " : ""
      const convAvgText =
        conv?.rate !== undefined ? `${convPrefix}${fmtInt(conv.rate)} tok/s` : "—"

      return ui.col({ gap: 10, pad: 10, w: "full" }, [
        // Hero readout card
        ui.col({ gap: 6, pad: 10, radius: 8, fill: "surface-1", border: "border-weak", w: "full" }, [
          ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
            ui.text(view.title, { size: 11, weight: "medium", color: "text-weak" }),
            ui.row({ gap: 5, align: "center" }, [
              isLive
                ? ui.loader({ size: 11 })
                : isDone
                  ? ui.icon("circle-check", { size: 12, color: "status-success" })
                  : null,
              ui.text(statusText, {
                size: 11,
                color: isDone
                  ? "status-success"
                  : measurement.status === "failed"
                    ? "status-danger"
                    : "text-weak",
              }),
            ]),
          ]),
          ui.row({ w: "full", align: "end", justify: "between", gap: 8 }, [
            ui.text(heroRate, { size: 18, weight: "semibold", tabular: true, color: "text-strong", noWrap: true }),
            conv?.rate !== undefined
              ? ui.text(`Conv avg ${convAvgText}`, { size: 11, tabular: true, color: "text-weak", noWrap: true })
              : null,
          ]),
        ]),

        // This turn 2x2 stat grid + total/model
        ui.col({ gap: 6, w: "full" }, [
          ui.row({ gap: 6, w: "full" }, [
            renderStatTile("Output", rowVal("output")),
            renderStatTile("Reasoning", rowVal("reasoning")),
          ]),
          ui.row({ gap: 6, w: "full" }, [
            renderStatTile("TTFT", rowVal("ttft")),
            renderStatTile("Gen time", rowVal("duration")),
          ]),
          ui.col({ gap: 3, w: "full", px: 2, pt: 2 }, [
            renderDetailRow("Total generated", rowVal("total")),
            renderDetailRow("Model", rowVal("model")),
          ]),
        ]),

        // Entire conversation stats (2x2 grid + summary row, zero truncation)
        conv
          ? ui.col({ gap: 6, pad: 10, radius: 8, fill: "surface-1", border: "border-weak", w: "full" }, [
              ui.row({ w: "full", justify: "between", align: "center" }, [
                ui.text("Entire conversation", { size: 11, weight: "semibold", color: "text-strong" }),
                ui.text(`${conv.steps} ${conv.steps === 1 ? "step" : "steps"}`, {
                  size: 11,
                  tabular: true,
                  color: "text-weaker",
                }),
              ]),
              ui.row({ gap: 6, w: "full" }, [
                renderStatTile("Output", `${convPrefix}${fmtInt(conv.output)}`, "surface-2"),
                renderStatTile("Reasoning", `${convPrefix}${fmtInt(conv.reasoning)}`, "surface-2"),
              ]),
              ui.row({ gap: 6, w: "full" }, [
                renderStatTile("Avg TTFT", fmtSec(conv.avgTtft), "surface-2"),
                renderStatTile("Total gen", fmtSec(conv.duration), "surface-2"),
              ]),
              ui.row({ w: "full", justify: "between", align: "center", px: 2, pt: 2 }, [
                ui.text(`Total ${convPrefix}${fmtInt(conv.total)}`, {
                  size: 11,
                  mono: true,
                  tabular: true,
                  color: "text-weak",
                  noWrap: true,
                }),
                ui.text(`Avg ${convAvgText}`, {
                  size: 11,
                  weight: "semibold",
                  mono: true,
                  tabular: true,
                  color: "text-strong",
                  noWrap: true,
                }),
              ]),
            ])
          : null,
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
    const type = ev?.type as string | undefined
    const d = ev?.data
    const sid = d?.sessionID as string | undefined
    const mid = d?.assistantMessageID as string | undefined
    if (!type || !sid) return

    if (type === "session.step.started" && mid) {
      liveBuffers.set(sid, {
        messageId: mid,
        created: typeof d?.started === "number" ? d.started : Date.now(),
        textParts: new Map(),
        reasoningParts: new Map(),
        toolInputParts: new Map(),
      })
      refreshThrottled(true)
      return
    }

    if (type === "session.step.first-token" && mid) {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      refreshThrottled(true)
      return
    }

    if (type === "session.reasoning.delta" && mid && typeof d?.delta === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.reasoningParts.set(ord, (buf.reasoningParts.get(ord) ?? "") + d.delta)
      refreshThrottled()
      return
    }

    if (type === "session.reasoning.ended" && mid && typeof d?.text === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.reasoningParts.set(ord, d.text)
      refreshThrottled()
      return
    }

    if (type === "session.text.delta" && mid && typeof d?.delta === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.textParts.set(ord, (buf.textParts.get(ord) ?? "") + d.delta)
      refreshThrottled()
      return
    }

    if (type === "session.text.ended" && mid && typeof d?.text === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.textParts.set(ord, d.text)
      refreshThrottled()
      return
    }

    if (type === "session.tool.input.delta" && mid && typeof d?.delta === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      const tid = typeof d.id === "string" ? d.id : "tool"
      buf.toolInputParts.set(tid, (buf.toolInputParts.get(tid) ?? "") + d.delta)
      refreshThrottled()
      return
    }

    if (type === "session.tool.input.ended" && mid && typeof d?.text === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      const tid = typeof d.id === "string" ? d.id : "tool"
      buf.toolInputParts.set(tid, d.text)
      refreshThrottled()
      return
    }

    if (type === "session.step.streamed" && mid) {
      const buf = getOrCreateBuffer(sid, mid)
      buf.streamed = Date.now()
      void fetchMessages(sid)
      return
    }

    if (type === "session.step.ended" && mid) {
      const buf = getOrCreateBuffer(sid, mid)
      buf.completed = Date.now()
      if (d?.tokens && typeof d.tokens.output === "number") {
        buf.tokens = {
          output: d.tokens.output,
          reasoning: typeof d.tokens.reasoning === "number" ? d.tokens.reasoning : 0,
        }
      }
      void fetchMessages(sid)
      return
    }
  })

  ctx.Disposing.Connect(() => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    connectedSub?.Disconnect?.()
    routedSub?.Disconnect?.()
    changedSub?.Disconnect?.()
    eventSub?.Disconnect?.()
  })
})
