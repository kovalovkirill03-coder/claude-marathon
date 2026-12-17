import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const T0 = Date.parse('2026-12-17T10:00:00Z')
const HOUR = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()

function world(on: On) {
  const w = {
    clock: mock.clock(on, { now: T0 }),
    five: 10, week: 2, reset: T0 + HOUR, usageText: '', tools: 1, isWindowsNpm: false, hasRates: true,
    prompts: [] as string[], aborts: 0,
  }
  on('command.register', () => ({ value: { command: 'marathon' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: {
      startedAt: T0, context: {} as never,
      rateLimits: !w.hasRates ? [] : [
        { kind: 'five_hour', percentUsed: w.five, resetsAt: iso(w.reset) },
        { kind: 'seven_day', percentUsed: w.week, resetsAt: iso(T0 + 100 * HOUR) },
      ],
    },
  }))
  on('process.run', (_, e) => {
    if (w.isWindowsNpm && e.argv[0] !== 'cmd') throw new Error('ENOENT')
    return {
      value: { exitCode: 0, stdout: w.usageText, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: { isSent: false, reason: 'no-surface' } }) as never)
  on('prompt.submit', (_, e) => {
    w.prompts.push(e.text)
    return { text: e.text }
  })
  on('turn.abort', () => {
    w.aborts += 1
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: {} }) as never)
  on('turn.step', async function* (_, e) {
    return {
      turnId: e.turnId, index: e.index, answer: '', stopReason: 'tool_use',
      toolUses: w.tools ? [{ id: 'a', name: 'Bash', input: {} }] : [],
      usage: { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 900_000, cache_creation_input_tokens: 0, model: 'm' },
    } as never
  })
  return w
}

type Dollar = Engine

async function turn($: Dollar, id: string, reason: 'answer' | 'aborted' | 'error' = 'answer', tools = 1) {
  await $.turn.start({ text: '', turnId: id })
  if (tools) await $.tool.call({ tool: 'Bash', command: 'ls' })
  for await (const _ of $.turn.step({ turnId: id, index: 0, model: 'm', messageCount: 1 })) void _
  await $.turn.complete({ turnId: id, answer: '', durationMs: 1, isAborted: reason === 'aborted', reason })
}

const command = ($: Dollar, args: string) => $.command.run({ command: 'marathon', args, origin: { kind: 'sdk' } } as never)
const settle = (w: ReturnType<typeof world>) => w.clock.advance(100)

const start = async ($: Dollar, w: ReturnType<typeof world>, args: string) => {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const answer = await command($, args)
  await settle(w)
  return answer
}

test('a weekly run waits out the 5-hour window and goes on', async ($, on) => {
  const w = world(on)
  await start($, w, 'week:20% почини баг')
  expect(w.prompts.length).toBe(1)

  await turn($, '1')
  await settle(w)
  expect(w.prompts.length).toBe(2)

  w.five = 98
  await turn($, '2', 'aborted')
  expect(w.aborts).toBe(1)
  expect(w.prompts.length).toBe(2)

  await w.clock.advance(HOUR / 2)
  expect(w.prompts.length).toBe(2)

  w.usageText = 'Current session: 0% used\nCurrent week (all models): 4% used'
  await w.clock.advance(HOUR / 2 + 3 * 60_000)
  expect(w.prompts.length).toBe(3)
  expect(w.prompts[2]).toContain('break is over')

  w.five = 5
  w.reset = T0 + 6 * HOUR
  w.week = 20
  await turn($, '3', 'aborted')
  await w.clock.advance(10 * HOUR)
  expect(w.prompts.length).toBe(3)
  expect((await command($, '')).text).toContain('окончен')
})

test('a token limit aborts the turn, cache reads uncounted', async ($, on) => {
  const w = world(on)
  await start($, w, '5000 x')
  await turn($, '1')
  await turn($, '2')
  expect(w.aborts).toBe(0)
  await turn($, '3', 'aborted')
  expect(w.aborts).toBe(1)
})

test('Esc pauses, resume goes on', async ($, on) => {
  const w = world(on)
  await start($, w, '500k x')
  await turn($, '1', 'aborted')
  await settle(w)
  expect(w.prompts.length).toBe(1)
  await command($, 'resume')
  await settle(w)
  expect(w.prompts.length).toBe(2)
})

test('three turns without a tool end the run', async ($, on) => {
  const w = world(on)
  w.tools = 0
  await start($, w, '500k x')
  for (const id of ['1', '2', '3']) await turn($, id, 'answer', 0)
  await settle(w)
  expect(w.prompts.length).toBe(3)
})

test('stop ends it', async ($, on) => {
  const w = world(on)
  await start($, w, '500k x')
  await command($, 'stop')
  await turn($, '1')
  await settle(w)
  expect(w.prompts.length).toBe(1)
})

test('Windows with an npm install: percentages come through cmd, CRLF included', async ($, on) => {
  const w = world(on)
  w.isWindowsNpm = true
  w.hasRates = false
  w.usageText = 'Current session: 14% used\r\nCurrent week (all models): 2% used\r\n'
  const answer = await start($, w, '5h:70% x')
  expect(answer.text).toContain('5ч 14%/70%')
  expect(w.prompts.length).toBe(1)
})

test('no percentages anywhere: a percent run is refused', async ($, on) => {
  const w = world(on)
  w.hasRates = false
  const answer = await start($, w, '5h:70% x')
  expect(answer.text).toContain('Не удалось узнать')
  expect(w.prompts.length).toBe(0)
})
