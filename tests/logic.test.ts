import { describe, expect, test } from 'claude-code/testing'

import { fromEngine, judge, parseArgs, parseUsage } from '../hooks/logic'
import type { Run } from '../types'

const run = (over: Partial<Run>): Run => ({
  task: 't', limits: {}, phase: 'running', spent: 0, idle: 0, errors: 0, isWrapping: false, isCut: false, ...over,
})

describe('logic', () => {
  test('arguments', () => {
    expect(parseArgs('500k почини баг')).toEqual({ limits: { tokens: 500_000 }, task: 'почини баг' })
    expect(parseArgs('1.5m x')).toEqual({ limits: { tokens: 1_500_000 }, task: 'x' })
    expect(parseArgs('200к x')).toEqual({ limits: { tokens: 200_000 }, task: 'x' })
    expect(parseArgs('70% x')).toEqual({ limits: { five: 70 }, task: 'x' })
    expect(parseArgs('week:20% 5h:80% сделай 3 теста')).toEqual({ limits: { week: 20, five: 80 }, task: 'сделай 3 теста' })
    expect('error' in parseArgs('почини баг')).toBe(true)
    expect('error' in parseArgs('500k')).toBe(true)
    expect('error' in parseArgs('week:120% x')).toBe(true)
  })

  test('/usage, both formats', () => {
    const now = 'Current session: 14% used · 1h 52m of 5h · resets Dec 17, 8:10pm (Europe/Kyiv)\nCurrent week (all models): 2% used · day 1 of 7 · resets Dec 24\nCurrent week (Opus): 50% used'
    expect(parseUsage(now)).toEqual({ five: { pct: 14 }, week: { pct: 2 } })
    expect(parseUsage('Current session: 9% used · resets 8pm').five).toEqual({ pct: 9 })
    expect(parseUsage('nothing')).toEqual({})
  })

  test('a window past its reset reads as empty', () => {
    const list = [{ kind: 'five_hour', percentUsed: 99, resetsAt: '2026-12-17T10:00:00Z' }]
    const at = Date.parse('2026-12-17T10:00:00Z')
    expect(fromEngine(list, at - 1).five?.pct).toBe(99)
    expect(fromEngine(list, at + 1).five?.pct).toBe(0)
  })

  test('verdicts', () => {
    const kind = (r: Partial<Run>, five: number, week: number, reset?: number) =>
      judge(run(r), { five: { pct: five }, week: { pct: week, reset } }).kind
    expect(kind({ limits: { week: 20 } }, 50, 5)).toBe('go')
    expect(kind({ limits: { week: 20 } }, 97, 5)).toBe('wait')
    expect(kind({ limits: { week: 20 } }, 97, 20)).toBe('done')
    expect(kind({ limits: { week: 20, five: 80 } }, 80, 5)).toBe('wait')
    expect(kind({ limits: { five: 70 } }, 70, 5)).toBe('done')
    expect(kind({ limits: { five: 70 } }, 68, 5)).toBe('wrap')
    expect(kind({ limits: { tokens: 1000 }, spent: 900 }, 5, 5)).toBe('wrap')
    expect(kind({ limits: { tokens: 1000 }, spent: 1000 }, 5, 5)).toBe('done')
    expect(kind({ limits: { tokens: 1000 } }, 98, 5)).toBe('wait')
    expect(kind({ limits: { week: 20 }, weekReset: 0 }, 5, 0, 7 * 86_400_000)).toBe('done')
  })
})
