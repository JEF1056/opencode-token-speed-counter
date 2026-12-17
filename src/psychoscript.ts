import { measure, type Message, type Snapshot } from "./measurement.js"
import { present } from "./presentation.js"

declare function require(name: string): any
declare function setInterval(cb: () => void, ms: number): number
declare function clearInterval(id: number): void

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

  const idx = messages.findLastIndex((m) => m.id === buf.messageId)
  if (idx !== -1) {
    const base = messages[idx]
    // Once server has streamed timestamp + tokens, prefer server's authoritative record.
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
  const Http = ctx.GetService("Http")
  const I18n = ctx.GetService("I18n")

  let connected = Boolean(Server.IsLive())
  let timer: number | null = null
  let tickCount = 0

  const messagesCache = new Map<string, Message[]>()
  const versionCache = new Map<string, string>()
  const liveBuffers = new Map<string, LiveBuffer>()
  const inFlight = new Set<string>()
  const pendingFetch = new Set<string>()
  let lastSlotMetrics: {
    predictedN?: number
    predictedMs?: number
    predictedPerSecond?: number
    promptMs?: number
    promptPerSecond?: number
    isProcessing: boolean
    ts: number
  } | null = null
  let slotInFlight = false

  async function fetchMl1Slots() {
    if (slotInFlight) return
    slotInFlight = true
    try {
      const res = await Http.FetchAsync({
        url: "http://ml-1:8000/slots",
        method: "GET",
        timeout: 1,
      })
      const raw = res?.json ?? (res?.text ? JSON.parse(res.text) : null)
      if (!Array.isArray(raw) || raw.length === 0) return
      const active = raw.find((s: any) => s?.is_processing)
      const chosen = active ?? raw.reduce((best: any, cur: any) =>
        (cur?.id_task ?? 0) > (best?.id_task ?? 0) ? cur : best, raw[0])
      if (!chosen) return
      const t = chosen.timings
      const nDecoded = chosen.next_token?.[0]?.n_decoded
      lastSlotMetrics = {
        predictedN: typeof t?.predicted_n === "number" ? t.predicted_n : (typeof nDecoded === "number" && nDecoded > 0 ? nDecoded : undefined),
        predictedMs: typeof t?.predicted_ms === "number" && t.predicted_ms > 0 ? t.predicted_ms : undefined,
        predictedPerSecond: typeof t?.predicted_per_second === "number" && t.predicted_per_second > 0 ? t.predicted_per_second : undefined,
        promptMs: typeof t?.prompt_ms === "number" && t.prompt_ms > 0 ? t.prompt_ms : undefined,
        promptPerSecond: typeof t?.prompt_per_second === "number" && t.prompt_per_second > 0 ? t.prompt_per_second : undefined,
        isProcessing: Boolean(chosen.is_processing),
        ts: Date.now(),
      }
      pill.Refresh()
    } catch {
      // Ignore transient network errors to ml-1.
    } finally {
      slotInFlight = false
    }
  }

  function getOrCreateBuffer(sessionId: string, messageId: string): LiveBuffer {
    const existing = liveBuffers.get(sessionId)
    if (existing && existing.messageId === messageId) return existing
    const fresh: LiveBuffer = {
      messageId,
      created: Date.now(),
      textParts: new Map(),
      reasoningParts: new Map(),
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
        if (tickCount % 2 === 0 && routed?.providerId === "ml1") {
          void fetchMl1Slots()
        }
        pill.Refresh()
      }, 250)
    } else if (!busy && timer !== null) {
      clearInterval(timer)
      timer = null
      if (sessionId) {
        void fetchMessages(sessionId)
        const s = Sessions.Get(sessionId)
        if (s?.providerId === "ml1") void fetchMl1Slots()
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
    if (
      session?.providerId === "ml1" &&
      lastSlotMetrics &&
      Date.now() - lastSlotMetrics.ts < 15_000 &&
      (busy ? lastSlotMetrics.isProcessing : true)
    ) {
      if (lastSlotMetrics.predictedN !== undefined && lastSlotMetrics.predictedN > 0) {
        measurement.total = lastSlotMetrics.predictedN
        measurement.approximate = false
        if (measurement.status === "waiting") measurement.status = "streaming"
      }
      if (lastSlotMetrics.predictedMs !== undefined) {
        measurement.duration = lastSlotMetrics.predictedMs / 1000
      }
      if (lastSlotMetrics.predictedPerSecond !== undefined) {
        measurement.rate = lastSlotMetrics.predictedPerSecond
      } else if (measurement.total && measurement.duration && measurement.duration > 0) {
        measurement.rate = measurement.total / measurement.duration
      }
      if (lastSlotMetrics.promptMs !== undefined && measurement.ttft === undefined) {
        measurement.ttft = lastSlotMetrics.promptMs / 1000
      }
    }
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
      })
      pill.Refresh()
      return
    }

    if (type === "session.step.first-token" && mid) {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      pill.Refresh()
      return
    }

    if (type === "session.reasoning.delta" && mid && typeof d?.delta === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.reasoningParts.set(ord, (buf.reasoningParts.get(ord) ?? "") + d.delta)
      pill.Refresh()
      return
    }

    if (type === "session.reasoning.ended" && mid && typeof d?.text === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.reasoningParts.set(ord, d.text)
      pill.Refresh()
      return
    }

    if (type === "session.text.delta" && mid && typeof d?.delta === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      if (buf.firstToken === undefined) buf.firstToken = Date.now()
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.textParts.set(ord, (buf.textParts.get(ord) ?? "") + d.delta)
      pill.Refresh()
      return
    }

    if (type === "session.text.ended" && mid && typeof d?.text === "string") {
      const buf = getOrCreateBuffer(sid, mid)
      const ord = typeof d.ordinal === "number" ? d.ordinal : 0
      buf.textParts.set(ord, d.text)
      pill.Refresh()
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
    connectedSub?.Disconnect?.()
    routedSub?.Disconnect?.()
    changedSub?.Disconnect?.()
    eventSub?.Disconnect?.()
  })
})
