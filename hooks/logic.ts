import type { Limits, Readings, Run, Window } from '../types'

/** Where a run pauses (5 h) or ends (week) when the person named no such limit: short of 100, so no paid overage starts. */
export const SAFE_PCT = 97
export const MAX_IDLE = 3
export const MAX_ERRORS = 3
const HOUR = 3_600_000

type Parsed = { limits: Limits; task: string } | { error: string }

export function parseArgs(args: string): Parsed {
  const limits: Limits = {}
  let rest = args.trim()

  for (;;) {
    const word = /^\S+/.exec(rest)?.[0]
    if (word === undefined) break

    const pct = /^(?:(5h|5ч|week|w|неделя|нед)[:=])?(\d+(?:[.,]\d+)?)%$/i.exec(word)
    const tokens = /^(\d+(?:[.,]\d+)?)([kmкм])$/i.exec(word) ?? /^(\d{4,})$/.exec(word)

    if (pct) {
      const value = Number(pct[2]!.replace(',', '.'))
      if (value <= 0 || value > 100) return { error: `Процент должен быть от 1 до 100: ${word}` }
      const isWeek = /^(w|н)/i.test(pct[1] ?? '')
      limits[isWeek ? 'week' : 'five'] = value
    } else if (tokens) {
      const unit = (tokens[2] ?? '').toLowerCase()
      const scale = 'kк'.includes(unit) && unit ? 1e3 : unit ? 1e6 : 1
      const value = Math.round(Number(tokens[1]!.replace(',', '.')) * scale)
      if (value <= 0) return { error: 'Лимит токенов должен быть больше нуля.' }
      limits.tokens = value
    } else break

    rest = rest.slice(word.length).trim()
  }

  if (Object.keys(limits).length === 0) return { error: 'Не указан лимит.' }
  if (rest === '') return { error: 'Не указана задача.' }
  return { limits, task: rest }
}

/** The text of `claude -p /usage`, in the older format and the one with "1h 52m of 5h". */
export function parseUsage(text: string): Readings {
  const out: Readings = {}
  for (const m of text.matchAll(/^Current (session|week)(?: \((.+?)\))?: (\d+(?:\.\d+)?)% used/gm)) {
    if (m[2] !== undefined && m[2] !== 'all models') continue
    out[m[1] === 'session' ? 'five' : 'week'] = { pct: Number(m[3]) }
  }
  return out
}

/** The engine's windows; one whose reset has passed is a stale reading of an emptied window. */
export function fromEngine(
  list: readonly { kind: string; percentUsed: number; resetsAt?: string }[],
  now: number,
): Readings {
  const pick = (kind: string): Window | undefined => {
    const w = list.find(x => x.kind === kind)
    if (!w) return undefined
    const reset = w.resetsAt === undefined ? NaN : Date.parse(w.resetsAt)
    if (Number.isNaN(reset)) return { pct: w.percentUsed }
    return reset <= now ? { pct: 0 } : { pct: w.percentUsed, reset }
  }
  return { five: pick('five_hour'), week: pick('seven_day') }
}

/** The 5 h limit ends the run only when it is the sole limit; beside another it is a cap on every window. */
export const isFiveFinal = (l: Limits) =>
  l.five !== undefined && l.week === undefined && l.tokens === undefined

export const fiveCap = (l: Limits) => l.five ?? SAFE_PCT

export type Verdict = { kind: 'go' | 'wrap' | 'wait' | 'done'; why: string }

export function judge(run: Run, r: Readings): Verdict {
  const { limits } = run
  const week = limits.week ?? SAFE_PCT
  const five = fiveCap(limits)

  if (limits.tokens !== undefined && run.spent >= limits.tokens) {
    return { kind: 'done', why: `лимит ${short(limits.tokens)} токенов` }
  }
  if (r.week && r.week.pct >= week) return { kind: 'done', why: `неделя ${r.week.pct}% из ${week}%` }
  if (run.weekReset !== undefined && r.week?.reset !== undefined && r.week.reset - run.weekReset > HOUR) {
    return { kind: 'done', why: 'началась новая неделя лимита' }
  }
  if (r.five && r.five.pct >= five) {
    return { kind: isFiveFinal(limits) ? 'done' : 'wait', why: `5 часов ${r.five.pct}% из ${five}%` }
  }

  const isNear =
    (limits.tokens !== undefined && run.spent >= limits.tokens * 0.9) ||
    (limits.week !== undefined && r.week !== undefined && r.week.pct >= week - 1 && week > 1) ||
    (isFiveFinal(limits) && r.five !== undefined && r.five.pct >= five - 2 && five > 2)
  return { kind: isNear ? 'wrap' : 'go', why: '' }
}

/** Cache reads are left out: every request rereads the whole conversation. */
export const cost = (u: {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens: number
}) => u.input_tokens + u.output_tokens + u.cache_creation_input_tokens

export const short = (n: number) =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n)

export function usageForModel(r: Readings, run: Run | null): string {
  const part = (name: string, w: Window | undefined, cap?: number) =>
    w &&
    `${name}: ${w.pct}% used${cap === undefined ? '' : ` (cap ${cap}%)`}` +
      (w.reset === undefined ? '' : `, resets ${new Date(w.reset).toISOString()}`)
  const isLive = run?.phase === 'running'
  const l = isLive ? run.limits : {}
  const tokens =
    isLive && l.tokens !== undefined ? `marathon tokens: ${short(run.spent)} of ${short(l.tokens)}` : undefined
  const parts = [part('5-hour window', r.five, l.five), part('week', r.week, l.week), tokens]
  const known = parts.filter(Boolean)
  return known.length ? `Claude usage limits. ${known.join('; ')}.` : ''
}

export function statusText(run: Run, r: Readings): string {
  const l = run.limits
  const bits = [`марафон ${short(run.spent)}${l.tokens === undefined ? '' : `/${short(l.tokens)}`}`]
  if (r.five) bits.push(`5ч ${r.five.pct}%${l.five === undefined ? '' : `/${l.five}%`}`)
  if (r.week) bits.push(`нед ${r.week.pct}%${l.week === undefined ? '' : `/${l.week}%`}`)
  if (run.phase === 'waiting') bits.push(`ждёт до ${clock(run.resumeAt)}`)
  if (run.phase === 'paused') bits.push('пауза')
  return bits.join(' · ')
}

export const clock = (at: number | undefined) =>
  at === undefined ? '?' : new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
