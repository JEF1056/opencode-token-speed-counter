import type { Measurement, Status } from "./measurement.js"

const en = {
  title: "Token speed", waiting: "Waiting", streaming: "Generating", tools: "Tool running",
  done: "done", interrupted: "Interrupted", failed: "Failed", disconnected: "Disconnected", unavailable: "Unavailable",
  output: "Output tokens", reasoning: "Reasoning tokens", total: "Total generated", conversationRate: "Conversation avg", ttft: "TTFT", duration: "Generation duration",
  model: "Model", precision: "Measurement", reported: "Provider counters", estimated: "Estimate: 4 Unicode characters/token",
  timing: "Includes first-token wait; excludes tool execution",
  timingGen: "Excludes TTFT and tool execution",
  caveat: "Hidden reasoning and tool arguments cannot be estimated from displayed text.",
  compatibility: "Requires OpenCode Desktop 2.2.1 or later",
}
const fr: typeof en = {
  title: "Vitesse des tokens", waiting: "En attente", streaming: "Génération", tools: "Outil en cours",
  done: "terminé", interrupted: "Interrompu", failed: "Échec", disconnected: "Déconnecté", unavailable: "Indisponible",
  output: "Tokens de sortie", reasoning: "Tokens de raisonnement", total: "Total généré", conversationRate: "Moyenne conversation", ttft: "TTFT", duration: "Durée de génération",
  model: "Modèle", precision: "Mesure", reported: "Compteurs du fournisseur", estimated: "Estimation : 4 caractères Unicode/token",
  timing: "Inclut l’attente du premier token ; exclut les outils",
  timingGen: "Exclut le TTFT et les outils",
  caveat: "Le raisonnement masqué et les arguments d’outils ne peuvent pas être estimés à partir du texte affiché.",
  compatibility: "Nécessite OpenCode Desktop 2.2.1 ou ultérieur",
}

export function present(
  value: Measurement,
  locale: string,
  compatible = true,
  formatNumber?: (n: number) => string,
) {
  const text = locale.toLowerCase().startsWith("fr") ? fr : en
  const format = formatNumber
    ?? (typeof Intl !== "undefined" && typeof Intl.NumberFormat === "function"
      ? ((n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n))
      : ((n: number) => n.toFixed(1).replace(/\.0$/, "")))
  const number = (n: number | undefined) => n === undefined ? "—" : format(n)
  const intFormat = (n: number) => {
    const rounded = Math.round(n)
    return formatNumber
      ? formatNumber(rounded)
      : (typeof Intl !== "undefined" && typeof Intl.NumberFormat === "function"
        ? new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(rounded)
        : String(rounded))
  }
  const prefix = value.approximate ? "≈ " : ""
  const status: Status = value.status
  const convPrefix = value.conversationApproximate ? "≈ " : ""
  const rate = value.rate === undefined ? undefined : `${prefix}${intFormat(value.rate)} tok/s`
  const label = !compatible ? text.unavailable : rate ? `${rate} · ${text[status]}` : text[status]
  return {
    label,
    title: text.title,
    rows: !compatible ? [{ id: "compatibility", label: text.compatibility }] : [
      { id: "output", label: text.output, detail: value.output === undefined ? "—" : `${prefix}${intFormat(value.output)}` },
      { id: "reasoning", label: text.reasoning, detail: value.reasoning === undefined ? "—" : `${prefix}${intFormat(value.reasoning)}` },
      { id: "total", label: text.total, detail: value.total === undefined ? "—" : `${prefix}${intFormat(value.total)}` },
      ...(value.conversationRate !== undefined ? [{ id: "conversationRate", label: text.conversationRate, detail: `${convPrefix}${intFormat(value.conversationRate)} tok/s` }] : []),
      ...(value.ttft !== undefined ? [{ id: "ttft", label: text.ttft, detail: `${number(value.ttft)} s` }] : []),
      { id: "duration", label: text.duration, detail: value.duration === undefined ? "—" : `${number(value.duration)} s` },
      { id: "model", label: text.model, detail: value.model ?? "—" },
      { id: "precision", label: text.precision, detail: value.approximate ? text.estimated : text.reported },
      { id: "timing", label: value.ttft !== undefined ? text.timingGen : text.timing },
      ...(value.approximate ? [{ id: "caveat", label: text.caveat }] : []),
    ],
  }
}
