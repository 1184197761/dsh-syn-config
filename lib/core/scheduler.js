/**
 * Optional background sync loop for dsh-syn-config.
 *
 * The plugin is a tool set, not a daemon: `pull` and `push` are model-callable
 * and a human decides when. This module exists because "sync my config across
 * machines" is only useful when it happens on its own — so the same two calls
 * get an optional timer, off by default, that a profile opts into with
 * `autoSync: true`.
 *
 * Design constraints, in order of importance:
 *
 * 1. A host process must never die because of this. Every error is caught,
 *    recorded and reported as data; nothing is thrown and nothing is re-raised.
 * 2. A slow run must never stack runs. The timer is a `setTimeout` chain, not a
 *    `setInterval`, and a re-entrancy flag drops ticks that arrive mid-run.
 * 3. The timer must never keep the host alive. `unref()` is applied where the
 *    runtime supports it, so an idle loop is invisible to process exit.
 * 4. The loop wants no privileges the tool layer does not already have: it
 *    calls `pullRepo` / `pushRepo` with the same settings, `dryRun: false`
 *    being the only difference.
 *
 * @module dsh-syn-config/core/scheduler
 */

import { pullRepo } from './pull.js'
import { pushRepo } from './push.js'

/** Interval used when `autoSync` is on but no number was configured. */
export const DEFAULT_INTERVAL_MINUTES = 30

/** Quota guard: a 1-minute loop would hammer the remote and the disk. */
export const MIN_INTERVAL_MINUTES = 5

/** One day. Beyond this a "sync" is really a manual action. */
export const MAX_INTERVAL_MINUTES = 1440

/** How long to wait before the optional startup run. */
export const STARTUP_DELAY_MS = 10_000

/**
 * Clamp a configured interval into the allowed window.
 *
 * @param {unknown} value
 * @returns {number} whole minutes, always inside the window
 */
export function normalizeInterval(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_INTERVAL_MINUTES
  return Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, Math.round(number)))
}

/** Keep the last failure short: a panel shows one line, not a stack. */
function firstLine(text) {
  const value = typeof text === 'string' ? text.trim() : ''
  return value === '' ? '' : value.split('\n')[0].slice(0, 300)
}

/**
 * Build one scheduler instance around a resolved settings object.
 *
 * The returned object is deliberately plain data plus three methods, so the
 * host can report its state from a tool without reaching into closures.
 *
 * @param {object} settings result of `resolveSettings`
 * @param {{ now?: () => number }} [deps] injectable clock, for tests
 * @returns {{
 *   state: () => object,
 *   start: () => void,
 *   stop: () => void,
 *   runOnce: (reason?: string) => Promise<object>,
 * }}
 */
export function createScheduler(settings, deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const intervalMinutes = normalizeInterval(settings.autoSyncIntervalMinutes)
  const intervalMs = intervalMinutes * 60_000

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  let stopped = true
  let running = false

  const state = {
    enabled: false,
    intervalMinutes,
    startedAt: '',
    lastStartedAt: '',
    lastFinishedAt: '',
    lastReason: '',
    lastRun: null,
    runs: 0,
    failures: 0,
    lastError: '',
    /** Why the last run did nothing useful, when it did nothing. */
    lastSkip: '',
  }

  /**
   * One pull-then-push cycle.
   *
   * Pull first on purpose: pushing onto a base we never fetched turns every
   * cross-machine overlap into a rejected push. A failed pull does not stop the
   * push — the two report separately.
   *
   * @param {string} reason `interval`, `startup`, or `manual`
   * @returns {Promise<object>} the same object that is stored in `state.lastRun`
   */
  async function runOnce(reason = 'interval') {
    if (running) {
      const skipped = { skipped: true, reason, at: new Date(now()).toISOString() }
      state.lastSkip = `${reason}: a run was already in progress`
      return skipped
    }
    running = true
    state.lastStartedAt = new Date(now()).toISOString()
    state.lastReason = reason

    const base = {
      repoPath: settings.repoPath,
      dshHome: settings.dshHome,
      profile: settings.profile,
      timeoutMs: settings.gitTimeoutMs,
    }

    const outcome = {
      ok: false,
      reason,
      startedAt: state.lastStartedAt,
      finishedAt: '',
      pull: null,
      push: null,
      warnings: [],
    }

    try {
      const pull = await pullRepo({ ...base, dryRun: false })
      outcome.pull = {
        ok: pull.ok === true,
        pulled: pull.pulled === true,
        incomingCommits: pull.incomingCommits ?? 0,
        changedSkills: pull.changedSkills ?? [],
        warnings: (pull.warnings ?? []).map(firstLine).filter((line) => line !== ''),
      }
      if (pull.ok !== true) {
        outcome.warnings.push(`pull failed: ${outcome.pull.warnings[0] ?? 'unknown error'}`)
      }
    } catch (error) {
      outcome.warnings.push(`pull threw: ${firstLine(String(error?.message ?? error))}`)
    }

    try {
      const pushed = await pushRepo({
        ...base,
        dryRun: false,
        message: `sync: auto ${new Date(now()).toISOString()}`,
      })
      outcome.push = {
        ok: pushed.ok === true,
        created: pushed.commit?.created === true,
        sha: pushed.commit?.sha ?? '',
        pushed: pushed.commit?.pushed === true,
        unchanged: pushed.commit?.unchanged === true,
        warnings: (pushed.warnings ?? []).map(firstLine).filter((line) => line !== ''),
      }
      if (pushed.ok !== true) {
        outcome.warnings.push(`push failed: ${outcome.push.warnings[0] ?? 'unknown error'}`)
      }
    } catch (error) {
      outcome.warnings.push(`push threw: ${firstLine(String(error?.message ?? error))}`)
    }

    outcome.ok = outcome.pull?.ok === true && outcome.push?.ok === true
    outcome.finishedAt = new Date(now()).toISOString()

    state.lastRun = outcome
    state.lastFinishedAt = outcome.finishedAt
    state.runs += 1
    if (!outcome.ok) {
      state.failures += 1
      state.lastError = outcome.warnings[0] ?? 'unknown error'
    } else {
      state.lastError = ''
    }
    running = false
    return outcome
  }

  /** Arm the next tick. A chain, so a slow run can never stack others. */
  function arm(delayMs = intervalMs) {
    if (stopped) return
    timer = setTimeout(async () => {
      try {
        await runOnce('interval')
      } catch {
        // runOnce already converts every failure into data; this is belt-and-braces.
      }
      arm()
    }, delayMs)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  function start() {
    if (!stopped) return
    stopped = false
    state.enabled = true
    state.startedAt = new Date(now()).toISOString()
    arm(settings.syncOnStartup === true ? STARTUP_DELAY_MS : intervalMs)
  }

  function stop() {
    stopped = true
    state.enabled = false
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  return {
    state: () => ({ ...state, intervalMs }),
    start,
    stop,
    runOnce,
  }
}
