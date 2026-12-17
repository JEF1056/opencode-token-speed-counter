/** Structural projection of OpenCode's synced messages (2.2.1 and later). Never retains prompt text. */
export interface Message {
  id: string
  type: string
  time: { created: number; firstToken?: number; streamed?: number; completed?: number }
  model?: { providerID: string; id: string }
  content?: readonly {
    type: string
    text?: string
    state?: { status: string }
  }[]
  tokens?: { output: number; reasoning: number }
  error?: unknown
  outcome?: "succeeded" | "failed" | "interrupted"
}

export type Status = "waiting" | "streaming" | "tools" | "done" | "interrupted" | "failed" | "disconnected" | "unavailable"
export interface Snapshot {
  server: string
  session: string
  connected: boolean
  running: boolean
  messages: readonly Message[]
}

export interface ConversationStats {
  steps: number
  output: number
  reasoning: number
  total: number
  duration: number
  rate?: number
  avgTtft?: number
  approximate: boolean
}

export interface Measurement {
  key?: string
  status: Status
  approximate: boolean
  rate?: number
  conversationRate?: number
  conversationApproximate?: boolean
  conversation?: ConversationStats
  duration?: number
  ttft?: number
  completedAt?: number
  output?: number
  reasoning?: number
  total?: number
  model?: string
}

export function latestAssistant(messages: readonly Message[]) {
  return messages.findLast((message) => message.type === "assistant")
}

/** Snapshots replace prior values; replayed events are never added to counters. */
export function measure(snapshot: Snapshot, now: number): Measurement {
  const message = latestAssistant(snapshot.messages)
  const empty: Measurement = { status: "waiting", approximate: true }
  if (!message) return { ...empty, status: snapshot.connected ? "waiting" : "disconnected" }

  const position = snapshot.messages.lastIndexOf(message)
  const following = snapshot.messages.slice(position + 1)
  if (snapshot.running && following.some((item) => item.type === "user" || item.type === "synthetic")) {
    return { ...empty, status: snapshot.connected ? "waiting" : "disconnected" }
  }
  const idle = following.findLast((item) => item.type === "idle")
  const streamed = message.time.streamed !== undefined
  const terminal = streamed || message.time.completed !== undefined || idle !== undefined || !!message.error || !snapshot.running
  const hasTools = message.content?.some((part) => part.type === "tool" &&
    (part.state?.status === "streaming" || part.state?.status === "running")) ?? false
  let status: Status = !terminal ? "streaming" : hasTools && snapshot.running ? "tools" : "done"
  if (idle?.outcome === "interrupted") status = "interrupted"
  else if (idle?.outcome === "failed" || message.error) status = "failed"
  else if (!terminal && message.time.firstToken === undefined && !message.content?.some((part) => part.text)) status = "waiting"
  if (!snapshot.connected) status = "disconnected"

  const result: Measurement = {
    key: JSON.stringify([snapshot.server, snapshot.session, message.id]),
    status,
    approximate: true,
    completedAt: message.time.completed ?? message.time.streamed,
    model: message.model ? `${message.model.providerID}/${message.model.id}` : undefined,
  }
  // Never substitute completed: it includes tool settlement. Freeze on disconnect/aborted streams.
  const end = streamed ? message.time.streamed! : terminal || !snapshot.connected ? undefined : now
  const created = message.time.created
  const firstToken = message.time.firstToken
  if (firstToken !== undefined && Number.isFinite(firstToken) && Number.isFinite(created) &&
      created > 0 && firstToken >= created) {
    result.ttft = (firstToken - created) / 1000
  }

  const valid = (value: number) => Number.isFinite(value) && value >= 0
  const characters = (type: string) => (message.content ?? []).reduce((sum, part) =>
    sum + (part.type === type ? Array.from(part.text ?? "").length : 0), 0)
  if (streamed && message.tokens && valid(message.tokens.output) && valid(message.tokens.reasoning)) {
    const estReas = characters("reasoning") / 4
    if (message.tokens.reasoning === 0 && estReas > 0 && message.tokens.output > 0) {
      result.reasoning = Math.min(message.tokens.output, Math.round(estReas))
      result.output = Math.max(0, message.tokens.output - result.reasoning)
    } else {
      result.output = message.tokens.output
      result.reasoning = message.tokens.reasoning
    }
    result.total = message.tokens.output + message.tokens.reasoning
    result.approximate = false
  } else {
    result.output = characters("text") / 4
    result.reasoning = characters("reasoning") / 4
    result.total = result.output + result.reasoning
  }

  // Match OpenCode's generation-duration logic: use firstToken -> end when valid,
  // falling back to created -> end if firstToken is missing, hidden reasoning occurred,
  // or rate exceeds 3000 tok/s sanity cap.
  const hasHiddenReasoning = (message.tokens?.reasoning ?? 0) > 0 &&
    !(message.content ?? []).some((part) => part.type === "reasoning" && (part.text?.length ?? 0) > 0)
  if (end !== undefined && Number.isFinite(end) && Number.isFinite(created) && created > 0 && end > created) {
    const totalDur = (end - created) / 1000
    let genDur = totalDur
    if (firstToken !== undefined && Number.isFinite(firstToken) && firstToken >= created && end > firstToken && !hasHiddenReasoning) {
      const candidate = (end - firstToken) / 1000
      if (!result.total || result.total <= candidate * 3000) {
        genDur = candidate
      }
    }
    result.duration = genDur
  }
  if (result.duration !== undefined && result.total !== undefined &&
      (result.total > 0 || !result.approximate)) result.rate = result.total / result.duration
  if (result.duration === undefined && status !== "waiting" && status !== "disconnected" &&
      status !== "interrupted" && status !== "failed") result.status = "unavailable"

  // Conversation-wide stats across all assistant messages in the conversation.
  let convSteps = 0
  let convOutput = 0
  let convReasoning = 0
  let convTokens = 0
  let convDuration = 0
  let convTtftSum = 0
  let convTtftCount = 0
  let convApprox = false
  let convHasExact = false
  const seenIds = new Set<string>()
  for (const m of snapshot.messages) {
    if (m.type !== "assistant") continue
    if (m.id) {
      if (seenIds.has(m.id)) continue
      seenIds.add(m.id)
    }
    const isCurrent = m === message
    const mStreamed = m.time.streamed !== undefined
    const mEnd = mStreamed ? m.time.streamed! : (isCurrent && !terminal && snapshot.connected ? now : undefined)
    if (mEnd === undefined || !Number.isFinite(mEnd) || !Number.isFinite(m.time.created) || m.time.created <= 0 || mEnd <= m.time.created) {
      continue
    }
    let mOut = 0
    let mReas = 0
    let mApprox = true
    const mReasEst = (m.content ?? []).reduce((sum, part) =>
      sum + (part.type === "reasoning" ? Array.from(part.text ?? "").length : 0), 0) / 4
    if (mStreamed && m.tokens && valid(m.tokens.output) && valid(m.tokens.reasoning)) {
      if (m.tokens.reasoning === 0 && mReasEst > 0 && m.tokens.output > 0) {
        mReas = Math.min(m.tokens.output, Math.round(mReasEst))
        mOut = Math.max(0, m.tokens.output - mReas)
      } else {
        mOut = m.tokens.output
        mReas = m.tokens.reasoning
      }
      mApprox = false
      convHasExact = true
    } else {
      mOut = (m.content ?? []).reduce((sum, part) =>
        sum + (part.type === "text" ? Array.from(part.text ?? "").length : 0), 0) / 4
      mReas = mReasEst
      convApprox = true
    }
    const mTokens = mOut + mReas
    const mHiddenReasoning = (m.tokens?.reasoning ?? 0) > 0 &&
      !(m.content ?? []).some((part) => part.type === "reasoning" && (part.text?.length ?? 0) > 0)
    let mDur = (mEnd - m.time.created) / 1000
    if (m.time.firstToken !== undefined && Number.isFinite(m.time.firstToken) && m.time.firstToken >= m.time.created && mEnd > m.time.firstToken && !mHiddenReasoning) {
      const candidate = (mEnd - m.time.firstToken) / 1000
      if (!mTokens || mTokens <= candidate * 3000) mDur = candidate
      convTtftSum += (m.time.firstToken - m.time.created) / 1000
      convTtftCount += 1
    } else if (m.time.firstToken !== undefined && Number.isFinite(m.time.firstToken) && m.time.firstToken >= m.time.created) {
      convTtftSum += (m.time.firstToken - m.time.created) / 1000
      convTtftCount += 1
    }
    if (mDur > 0 && (mTokens > 0 || !mApprox)) {
      convSteps += 1
      convOutput += mOut
      convReasoning += mReas
      convTokens += mTokens
      convDuration += mDur
    }
  }
  if (convSteps > 0) {
    const convRate = convDuration > 0 && (convTokens > 0 || convHasExact) ? convTokens / convDuration : undefined
    result.conversationRate = convRate
    result.conversationApproximate = convApprox
    result.conversation = {
      steps: convSteps,
      output: convOutput,
      reasoning: convReasoning,
      total: convTokens,
      duration: convDuration,
      rate: convRate,
      avgTtft: convTtftCount > 0 ? convTtftSum / convTtftCount : undefined,
      approximate: convApprox,
    }
  }
  return result
}
