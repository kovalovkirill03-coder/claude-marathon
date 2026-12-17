import { atom, read, update } from 'claude-code'
import type { EngineInterface, PromptOrigin, Register } from 'claude-code'

import type { Readings, Run } from '../types'
import {
  MAX_ERRORS, MAX_IDLE, clock, cost, fiveCap, fromEngine, judge, parseArgs, parseUsage, statusText, usageForModel,
} from './logic'

const current = atom({ plugin: 'marathon', key: 'run' } as const, null)
const MINUTE = 60_000

const HELP = [
  '/marathon 500k <задача>: работать, пока не потрачено 500k токенов',
  '/marathon 5h:70% <задача>: пока 5-часовой лимит не дойдёт до 70%',
  '/marathon week:20% <задача>: пока недельный не дойдёт до 20%, с продолжением после сброса 5-часового',
  '/marathon week:20% 5h:80% <задача>: то же, но не больше 80% в каждом 5-часовом окне',
  '/marathon [status | stop | resume]',
].join('\n')

let parsed: Readings = {}
let mainTurn: string | undefined
let tools = 0
let toldPct = -1
let isChecking = false

async function readings($: EngineInterface): Promise<Readings> {
  const { rateLimits } = await $.session.usage()
  const live = fromEngine(rateLimits, await $.clock.now())
  return { five: live.five ?? parsed.five, week: live.week ?? parsed.week }
}

const USAGE = ['claude', '-p', '/usage', '--no-session-persistence', '--settings', '{"disableAllHooks":true}']
// On Windows an npm install is `claude.cmd`, which only a shell can start. Elsewhere there is no `cmd`, and the try fails at once.
const USAGE_COMMANDS = [USAGE, ['cmd', '/d', '/c', ...USAGE]]

// `claude -p /usage` makes no model request, so it is free to ask.
async function askUsage($: EngineInterface): Promise<Readings> {
  parsed = {}
  for (const argv of USAGE_COMMANDS) {
    try {
      const { stdout } = await $.process.run(argv, { env: { CLAUDE_LIMIT_CHILD: '1' }, stdin: '', timeoutMs: MINUTE })
      const found = parseUsage(stdout)
      if (found.five || found.week) return (parsed = found)
    } catch {
      // Not startable this way: the next one.
    }
  }
  return parsed
}

async function change($: EngineInterface, fn: (run: Run) => Run) {
  const run = await update($, current, r => (r === null ? null : fn(r)), { lasts: 'transcript' })
  const isShown = run !== null && run.phase !== 'done'
  $.ui.status(isShown ? statusText(run, await readings($)) : undefined)
  return run
}

async function pause($: EngineInterface, why: string) {
  await change($, r => ({ ...r, phase: 'paused', why }))
  $.ui.toast(`Марафон на паузе: ${why}. Продолжить: /marathon resume`)
}

async function finish($: EngineInterface, why: string) {
  await change($, r => ({ ...r, phase: 'done', isCut: true, why }))
  $.ui.toast(`Марафон окончен: ${why}`)
  void $.ui.notify(`Марафон окончен: ${why}`).catch(() => {})
}

async function wait($: EngineInterface, why: string, at: number) {
  await change($, r => ({ ...r, phase: 'waiting', isCut: true, resumeAt: at, why }))
  $.ui.toast(`Марафон ждёт до ${clock(at)}: ${why}`)
}

async function waitForReset($: EngineInterface, why: string) {
  const { five } = await readings($)
  const now = await $.clock.now()
  await wait($, why, five?.reset === undefined ? now + 15 * MINUTE : five.reset + MINUTE)
}

function push($: EngineInterface, text: string) {
  void $.prompt
    .submit({ text })
    .then(r => (r.drop === undefined ? undefined : pause($, r.drop)))
    .catch(() => pause($, 'не удалось отправить продолжение'))
}

const NO_QUESTIONS =
  'The user may be away: do not ask them questions, in a dialog or in text. Decide yourself, choosing the safest sensible option, and list the debatable decisions in your final summary. Skip any step that needs the user\'s approval and list it there too.'

async function continuation($: EngineInterface, run: Run, isAfterBreak: boolean) {
  return [
    isAfterBreak
      ? 'Marathon mode: the break is over. The last turn may have been cut mid-action, so check the state of the work first, then go on.'
      : 'Marathon mode: the budget the user set is not used up, so keep working on the task.',
    usageForModel(await readings($), run),
    `<task>\n${run.task}\n</task>`,
    'Take the next most valuable step towards this task. If it looks complete, check it for real: run it, test edge cases, review the code, fix what you find. Stay within the task: add no unrequested features, and take no step that needs the user\'s approval. If nothing useful is left or you are blocked, say so briefly without calling tools.',
    NO_QUESTIONS,
  ]
    .filter(Boolean)
    .join('\n\n')
}

// From a command's hook: typed by the person, the prompt counts as theirs; else it has to wait for the hook to return.
async function begin($: EngineInterface, origin: PromptOrigin, text: string) {
  if (origin.kind !== 'composer') {
    $.clock.after(50, () => push($, text))
    return
  }
  try {
    const sent = await $.prompt.submit({ text, consent: 'Запустил /marathon' })
    if (sent.drop !== undefined) await pause($, sent.drop)
  } catch {
    $.clock.after(50, () => push($, text))
  }
}

async function resume($: EngineInterface, origin?: PromptOrigin) {
  const run = await change($, r => ({
    ...r, phase: 'running', isCut: false, isWrapping: false, idle: 0, resumeAt: undefined, why: undefined,
  }))
  if (!run) return
  const text = await continuation($, run, true)
  if (origin) await begin($, origin, text)
  else push($, text)
}

// Polled, not one long timer: a laptop's sleep or a reload does not lose the moment.
async function tick($: EngineInterface) {
  const run = await read($, current)
  if (isChecking || mainTurn !== undefined || run?.phase !== 'waiting') return
  if ((await $.clock.now()) < (run.resumeAt ?? 0)) return

  isChecking = true
  try {
    const fresh = await askUsage($)
    const verdict = judge(run, fresh)
    if (verdict.kind === 'done') await finish($, verdict.why)
    else if (verdict.kind === 'wait') await wait($, verdict.why, (await $.clock.now()) + 5 * MINUTE)
    else await resume($)
  } finally {
    isChecking = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'marathon',
      description: 'Работать над задачей до лимита токенов или процентов',
      argumentHint: '<500k | 5h:70% | week:20%> <задача> | status | stop | resume',
      immediate: true,
    })
    $.clock.every(30_000, () => void tick($).catch(() => {}))
    // Only in the person's session: the child asked for /usage must not ask again.
    if (e.isInteractive) void askUsage($)
    return started
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, current, () => null)
      $.ui.status(undefined)
    }
    return next(e)
  })

  on('command.run', { command: 'marathon' }, async ($, e) => {
    const args = e.args.trim()
    const run = await read($, current)

    if (args === '' || args === 'status') {
      if (!run) return { text: HELP }
      const why = run.why ? ` (${run.why})` : ''
      return { text: `${statusText(run, await readings($))}${run.phase === 'done' ? ' · окончен' : ''}${why}\nЗадача: ${run.task}` }
    }
    if (args === 'stop') {
      await update($, current, () => null, { lasts: 'transcript' })
      $.ui.status(undefined)
      return { text: run ? 'Марафон выключен. Текущий ход доработает сам, прервать его: Esc.' : 'Марафон не запущен.' }
    }
    if (mainTurn !== undefined) return { text: 'Сейчас идёт ход. Дождитесь конца или нажмите Esc.' }
    if (args === 'resume') {
      if (run?.phase !== 'paused' && run?.phase !== 'waiting') return { text: 'Нечего продолжать.' }
      const verdict = judge(run, await readings($))
      if (verdict.kind === 'done' || verdict.kind === 'wait') return { text: `Лимит ещё исчерпан: ${verdict.why}` }
      await resume($, e.origin)
      return { text: 'Марафон продолжается.' }
    }

    const parsedArgs = parseArgs(args)
    if ('error' in parsedArgs) return { text: `${parsedArgs.error}\n\n${HELP}` }

    const { limits, task } = parsedArgs
    let now = await readings($)
    if (!now.five && !now.week) now = await askUsage($)
    if ((limits.five !== undefined && !now.five) || (limits.week !== undefined && !now.week)) {
      return { text: 'Не удалось узнать проценты лимита, поэтому не запускаю. Можно задать лимит в токенах.' }
    }

    const fresh: Run = {
      task, limits, phase: 'running', spent: 0, idle: 0, errors: 0,
      isWrapping: false, isCut: false, weekReset: now.week?.reset,
    }
    const verdict = judge(fresh, now)
    if (verdict.kind === 'done') return { text: `Не запускаю: лимит уже достигнут (${verdict.why}).` }

    await update($, current, () => fresh, { lasts: 'transcript' })
    if (verdict.kind === 'wait') {
      await waitForReset($, verdict.why)
      return { text: `5-часовой лимит уже у потолка ${fiveCap(limits)}%. Начну после сброса.` }
    }

    $.ui.status(statusText(fresh, now))
    const text = `Marathon mode: the user wants you to keep working on this task until the budget they set is used up. After each turn you will be asked to go on.\n\n${usageForModel(now, fresh)}\n\n${NO_QUESTIONS}\n\n<task>\n${task}\n</task>`
    await begin($, e.origin, text)
    return { text: `Марафон начат: ${statusText(fresh, now)}` }
  })

  on('prompt.submit', async ($, e, next) => {
    const run = await read($, current)
    if (run?.isCut && e.origin.kind === 'composer') await change($, r => ({ ...r, isCut: false }))

    const now = await readings($)
    const line = usageForModel(now, run)
    if (!line) return next(e)
    toldPct = now.five?.pct ?? -1
    return next({ ...e, context: [...(e.context ?? []), line] })
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      mainTurn = e.turnId
      tools = 0
    }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const run = await read($, current)
    if (run?.isCut && e.agentId !== undefined) {
      return { deny: 'The usage limit the user set is reached. Stop now and report what is done.' }
    }
    if (e.agentId === undefined) tools += 1

    const ran = await next(e)
    if (ran.deny !== undefined || e.agentId !== undefined) return ran

    const now = await readings($)
    const pct = now.five?.pct
    if (pct === undefined || Math.abs(pct - toldPct) < 2) return ran
    toldPct = pct
    return { ...ran, context: [...(ran.context ?? []), usageForModel(now, run)] }
  })

  on('turn.step', async function* ($, e, next) {
    const response = yield* next(e)
    const before = await read($, current)
    if (before?.phase !== 'running') return response

    const spent = response.usage ? cost(response.usage) : 0
    const run = await change($, r => ({ ...r, spent: r.spent + spent }))
    if (run?.phase !== 'running') return response

    const verdict = judge(run, await readings($))
    if (verdict.kind === 'done' || verdict.kind === 'wait') {
      if (verdict.kind === 'done') await finish($, verdict.why)
      else await waitForReset($, verdict.why)
      // A response that calls no tool ends the turn by itself.
      const isEnding = e.agentId === undefined && response.toolUses.length === 0
      if (mainTurn !== undefined && !isEnding) void $.turn.abort({ turnId: mainTurn }).catch(() => {})
    } else if (verdict.kind === 'wrap' && !run.isWrapping) {
      await change($, r => ({ ...r, isWrapping: true }))
      if (mainTurn !== undefined && response.toolUses.length > 0) {
        void $.prompt
          .submit({
            text: 'Marathon mode: the budget is nearly used up. Leave the work in a working state now and finish with a short summary: what is done, what is left, which decisions were debatable.',
            wait: false,
          })
          .catch(() => {})
      }
    }
    return response
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) return done
    mainTurn = undefined

    const run = await read($, current)
    if (run?.phase !== 'running') return done

    if (e.reason === 'aborted') {
      await pause($, 'ход прерван')
    } else if (e.reason === 'refusal') {
      await pause($, 'модель отказалась отвечать')
    } else if (e.reason === 'error') {
      const verdict = judge(run, await askUsage($))
      const errors = run.errors + 1
      if (verdict.kind === 'done') await finish($, verdict.why)
      else if (verdict.kind === 'wait') await waitForReset($, verdict.why)
      else if (errors > MAX_ERRORS) await pause($, 'ошибки API подряд')
      else {
        await change($, r => ({ ...r, errors }))
        await wait($, 'ошибка API', (await $.clock.now()) + 2 * MINUTE)
      }
    } else if (run.isWrapping) {
      await finish($, 'бюджет почти исчерпан, работа сведена')
    } else {
      const idle = tools === 0 ? run.idle + 1 : 0
      const after = await change($, r => ({ ...r, idle, errors: 0 }))
      if (idle >= MAX_IDLE) await finish($, `${MAX_IDLE} хода подряд без действий, делать больше нечего`)
      else if (after) push($, await continuation($, after, false))
    }
    return done
  })
}
