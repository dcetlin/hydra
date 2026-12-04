// Pins which dead records the neutral recoverOne cascade may act on: Claude
// yes, Codex no (it would be relaunched as Claude). Manual `recover` and
// boot auto-recover both apply it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { handleRecoverIntercept, autoRecoverAfterBoot, isBootRecoveryCandidate, _setRecoveryDeps, _resetRecoveryDeps } from '../../app/recovery.js'
import { registerConnectorThreads } from '../../sessions/connector-threads.js'
import { _setWatchForTesting, unwatchThread, type WatchEntry } from '../../connectors/github/pr-watch.js'
import { _setTmuxForTesting, TMUX_HOLD_MS } from '../../infra/tmux.js'
import { STATE_DIR } from '../../infra/config.js'
import { _reloadSpecialists, removeSpecialist, setSpecialist, withTargetLock } from '../../sessions/specialists.js'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { deliverToTarget, placesFree } from '../../app/targets.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import { hydra } from '../../connectors/slack/__tests__/slack-config.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

let fake: FakeTmux
let others: SessionInfo[] = []
const ids: string[] = []
const sent: string[] = []
const orig = { send: gateway.send, react: gateway.react }

/** A dead record; its last message defaults to just now, as a session in use when the daemon stopped. `lastActive` is always now: a revive resets it, so idle time never reads it. */
function dead(sessionId: string, engine: 'claude' | 'codex', lastMessageAt = Date.now()): SessionInfo {
  const info = {
    sessionId, topic: 't', threadId: `th-${sessionId}`, createdAt: 1, lastActive: Date.now(), lastMessageAt, tmuxName: sessionId,
    listening: false, sessionType: 'thread_owner', engine, adapter: engines[engine], deadAt: 1,
    // A worktree that can't be reattached ends recoverOne before any spawn.
    worktree: { repo: '/nonexistent/rg-repo', path: `/nonexistent/rg-wt-${sessionId}`, branch: 'wt/none' },
  } as SessionInfo
  registry.set(sessionId, info)
  threadRegistry.set(info.threadId, { threadId: info.threadId, topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as any)
  ids.push(sessionId)
  return info
}

beforeEach(() => {
  fake = withFakeTmux()
  // The filters read the shared registry: hide what other files left there.
  others = [...registry.values()]
  for (const i of others) registry.delete(i.sessionId)
  sent.length = 0
  ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'x', channelId: c } }
  ;(gateway as any).react = async () => {}
})
afterEach(() => {
  for (const id of ids.splice(0)) { threadRegistry.delete(`th-${id}`); registry.delete(id) }
  for (const i of others) registry.set(i.sessionId, i)
  Object.assign(gateway, orig)
  fake.restore()
})

test('manual recover: a dead Codex record is not a candidate; a dead Claude one is', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  dead('rg-codex', 'codex')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['No dead sessions found.'])
  sent.length = 0
  dead('rg-claude', 'claude')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['"rg-none" not found in dead sessions.'])
})

test('manual recover: a record stamped dead whose tmux still runs is an orphan, not a candidate', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  dead('rg-orphan', 'claude')
  fake.alive('rg-orphan')
  await handleRecoverIntercept(msg, 'rg-none')
  expect(sent).toEqual(['No dead sessions found.'])
})

test('auto-recover at boot: skips a dead Codex record, takes a dead Claude one', async () => {
  const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
  process.env.HYDRA_AUTO_RECOVER = '1'
  process.env.SPAWN_CWD = fake.dir
  const lines: string[] = [], write = process.stderr.write
  process.stderr.write = ((l: string) => { lines.push(String(l)); return true }) as any
  const revive = () => lines.filter(l => l.includes('dead session(s) to revive'))
  try {
    dead('rg-auto-codex', 'codex')
    await autoRecoverAfterBoot()
    expect(revive()).toEqual([])
    dead('rg-auto-claude', 'claude')
    await autoRecoverAfterBoot()
    expect(revive()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally {
    process.stderr.write = write
    for (const [k, v] of [['HYDRA_AUTO_RECOVER', env.a], ['SPAWN_CWD', env.s]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v
    }
  }
})

function autoRecoverEnv() {
  const env = { a: process.env.HYDRA_AUTO_RECOVER, s: process.env.SPAWN_CWD }
  process.env.HYDRA_AUTO_RECOVER = '1'
  process.env.SPAWN_CWD = fake.dir
  const lines: string[] = [], write = process.stderr.write
  process.stderr.write = ((l: string) => { lines.push(String(l)); return true }) as any
  const armed: Array<() => Promise<void>> = []
  _setRecoveryDeps({ later: fn => { armed.push(fn) } })
  return {
    lines: () => lines.filter(l => l.includes('auto-recover')), armed,
    /** tmux times out for the names in `slow`, and says "no such session" for the rest. */
    tmux: (slow: string[]) => _setTmuxForTesting({ exec: ((_f: string, args: string[]) => {
      throw Object.assign(new Error('tmux'), slow.includes(args[2]!.replace(/^=/, '')) ? { code: 'ETIMEDOUT' } : { status: 1 })
    }) as any }),
    done: () => {
      _setTmuxForTesting()
      _resetRecoveryDeps()
      process.stderr.write = write
      for (const [k, v] of [['HYDRA_AUTO_RECOVER', env.a], ['SPAWN_CWD', env.s]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v
      }
    },
  }
}

test('auto-recover at boot on a tmux that does not answer: the record is deferred, and one more pass revives only it', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-first', 'claude')
    dead('rg-slow', 'claude')
    t.tmux(['rg-slow'])
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual([
      'daemon: auto-recover: 1 dead session(s) to revive\n',
      `daemon: auto-recover: tmux not responding; 1 dead record(s) deferred to one more pass in ${TMUX_HOLD_MS / 1000}s\n`,
    ])
    expect(t.armed).toHaveLength(1)
    t.tmux([])                       // tmux answers again: both read dead, but only the deferred one is retried
    await t.armed[0]!()
    expect(t.lines()[2]).toBe('daemon: auto-recover: 1 dead session(s) to revive\n')
    expect(t.armed).toHaveLength(1)
  } finally { t.done() }
})

test('the extra pass on a tmux still silent leaves the record dead and arms nothing', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-still', 'claude')
    t.tmux(['rg-still'])
    await autoRecoverAfterBoot({}, new Set(['rg-still']))
    expect(t.lines()).toEqual(['daemon: auto-recover: tmux still not responding; 1 dead record(s) left dead; `recover` or the next boot retries them\n'])
    expect(t.armed).toEqual([])
  } finally { t.done() }
})

test('an extra pass that finds a recovery in progress says so, and where its records wait', async () => {
  const t = autoRecoverEnv()
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('rg-busy', 'claude')
    const info = registry.get('rg-busy')!
    delete info.worktree   // so recoverOne reaches the (held) resume
    t.tmux([])
    const first = autoRecoverAfterBoot()
    for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
    await autoRecoverAfterBoot({}, new Set(['rg-other']))
    expect(t.lines()).toContain('daemon: auto-recover: deferred pass skipped, a recovery is in progress; its records wait for `recover` or the next boot\n')
    release()
    await first.catch(() => {})
  } finally { t.done() }
})

test('auto-recover at boot: a session with no message for over a day when hydra stopped is left dead and listed, not revived; the outage itself does not count', async () => {
  const t = autoRecoverEnv()
  try {
    const H = 3_600_000
    dead('rg-recent', 'claude')
    dead('rg-stale', 'claude', Date.now() - 25 * H)
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive; 1 left dead, idle over a day\n'])
    const summary = sent.find(s => s.includes('Fleet recovered'))!
    expect(summary).toContain('💤 Not revived, idle over 24 h before hydra stopped. `recover idle` brings them back, `recover <name>` one:')
    expect(summary).toContain('• `rg-stale` (idle 25 h)')
    expect(registry.get('rg-stale')?.deadAt).toBeTruthy()
    // The next boot leaves it without listing it again.
    sent.length = 0
    const logged = t.lines().length
    await autoRecoverAfterBoot({}, new Set(['rg-stale']))
    expect(t.lines()).toHaveLength(logged)
    expect(sent).toEqual([])
    // Off for two days: a session used an hour before the daemon stopped is still revived.
    sent.length = 0
    dead('rg-before-outage', 'claude', Date.now() - 49 * H)
    await autoRecoverAfterBoot({ gapMs: 48 * H, stoppedAt: Date.now() - 48 * H }, new Set(['rg-before-outage']))
    expect(t.lines().at(-1)).toBe('daemon: auto-recover: 1 dead session(s) to revive\n')
  } finally { t.done() }
})

test('auto-recover at boot: when every dead session is idle, nothing is revived and the summary still lists them', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-only-stale', 'claude', Date.now() - 30 * 3_600_000)
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 0 dead session(s) to revive; 1 left dead, idle over a day\n'])
    const summary = sent.find(s => s.includes('nothing revived'))!
    expect(summary).toStartWith('💤 **Boot recovery: nothing revived**')
    expect(summary).not.toContain('Fleet recovered')
    expect(summary).toContain('• `rg-only-stale` (idle 30 h)')
  } finally { t.done() }
})

test("auto-recover at boot: a specialist's session comes back however long it was idle", async () => {
  const t = autoRecoverEnv()
  const file = join(STATE_DIR, 'specialists.json')
  try {
    dead('rg-sp', 'claude', Date.now() - 72 * 3_600_000)
    writeFileSync(file, JSON.stringify({ recon: { threadId: 'th-rg-sp' } }))
    _reloadSpecialists()
    await autoRecoverAfterBoot()
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally { rmSync(file, { force: true }); _reloadSpecialists(); t.done() }
})

test('auto-recover at boot: a list of idle sessions that could not be sent is not marked, so the next boot lists them again', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-unsent', 'claude', Date.now() - 30 * 3_600_000)
    ;(gateway as any).send = async () => { throw new Error('discord down') }
    await autoRecoverAfterBoot()
    expect(registry.get('rg-unsent')?.leftIdleAt).toBeUndefined()
    ;(gateway as any).send = async (c: string, text: string) => { sent.push(text); return { id: 'x', channelId: c } }
    await autoRecoverAfterBoot({}, new Set(['rg-unsent']))
    expect(sent.find(s => s.includes('nothing revived'))).toContain('• `rg-unsent` (idle 30 h)')
    expect(registry.get('rg-unsent')?.leftIdleAt).toBeNumber()
  } finally { t.done() }
})

test('auto-recover at boot: idle time is counted to the last heartbeat, even when the gap was too short to report', async () => {
  const t = autoRecoverEnv()
  try {
    const H = 3_600_000
    dead('rg-heartbeat', 'claude', Date.now() - 25.5 * H)
    await autoRecoverAfterBoot({ stoppedAt: Date.now() - 2 * H })
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive\n'])
  } finally { t.done() }
})

test('auto-recover at boot: a session a connector delivers into (a watched PR, a bound conversation) comes back however long it was quiet', async () => {
  const t = autoRecoverEnv()
  const off = registerConnectorThreads(threadId => threadId === 'th-rg-bound')
  try {
    dead('rg-pr', 'claude', Date.now() - 72 * 3_600_000)
    dead('rg-bound', 'claude', Date.now() - 72 * 3_600_000)
    dead('rg-quiet', 'claude', Date.now() - 72 * 3_600_000)
    _setWatchForTesting({ prUrl: 'https://github.com/o/r/pull/1', owner: 'o', repo: 'r', prNumber: 1, to: 'th-rg-pr', revive: true, threadId: 'th-rg-pr' } as WatchEntry)
    // One boot each: two revives in one wave are staggered by seconds.
    await autoRecoverAfterBoot({}, new Set(['rg-pr', 'rg-quiet']))
    await autoRecoverAfterBoot({}, new Set(['rg-bound']))
    expect(t.lines()).toEqual(['daemon: auto-recover: 1 dead session(s) to revive; 1 left dead, idle over a day\n', 'daemon: auto-recover: 1 dead session(s) to revive\n'])
    expect(sent.join('\n')).toContain('• `rg-quiet` (idle 72 h)')
  } finally { off(); unwatchThread('th-rg-pr'); t.done() }
})

test('once listed, a session is no longer a boot recovery candidate, so the daemon sends its own outage report', async () => {
  const t = autoRecoverEnv()
  try {
    const info = dead('rg-listed', 'claude', Date.now() - 30 * 3_600_000)
    expect(isBootRecoveryCandidate(info)).toBe(true)
    await autoRecoverAfterBoot()
    expect(info.leftIdleAt).toBeNumber()
    expect(isBootRecoveryCandidate(info)).toBe(false)
  } finally { t.done() }
})

test('manual recover: a bare `recover` leaves out the sessions left dead as idle and names them; `recover idle` and `recover <name>` take them', async () => {
  const msg = { channelId: 'ch', id: 'm1' } as any
  const idle = dead('rg-idle', 'claude', Date.now() - 30 * 3_600_000)
  idle.leftIdleAt = Date.now()
  const note = '💤 Not included, left dead at boot as idle. `recover idle` brings them back, `recover <name>` one:\n• `rg-idle`'
  await handleRecoverIntercept(msg)
  expect(sent).toEqual([`No dead sessions found.\n\n${note}`])

  dead('rg-crashed', 'claude')
  sent.length = 0
  await handleRecoverIntercept(msg, 'all')
  expect(sent[0]).toBe('Recovering 1 session(s)...')
  expect(sent[1]).toContain('`rg-crashed`')
  expect(sent[1]).not.toContain('failed: `rg-idle`')
  expect(sent[1]).toEndWith(note)

  sent.length = 0
  await handleRecoverIntercept(msg, 'idle')
  expect(sent[0]).toBe('Recovering 1 session(s)...')
  expect(sent[1]).toContain('`rg-idle`')
  expect(sent[1]).not.toContain('rg-crashed')

  sent.length = 0
  await handleRecoverIntercept(msg, 'rg-idle')
  expect(sent[0]).toBe('Recovering 1 session(s)...')
})

test('auto-recover at boot: a thread filled before recovery reached it (a Slack delivery revived its specialist) is left alone and reported already live, not failed', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-filled', 'claude')
    // What a delivery's fill leaves under the same thread lock: a new session, starting, in the dead one's thread.
    const live = { ...registry.get('rg-filled')!, sessionId: 'rg-filled-new', tmuxName: 'rg-filled-new', deadAt: undefined, createdAt: Date.now() } as SessionInfo
    registry.set(live.sessionId, live)
    registry.setThread(live.threadId, live.sessionId)
    ids.push(live.sessionId)
    fake.alive('rg-filled-new')
    await autoRecoverAfterBoot()
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('☑️ `rg-filled`')
    expect(summary).toContain('already live as `rg-filled-new`')
    expect(summary).not.toContain('❌')
  } finally { t.done() }
})

test("auto-recover at boot: a specialist's dead session whose thread a delivery replaced waits on the specialist's lock and reports the new session already live", async () => {
  const t = autoRecoverEnv()
  try {
    dead('rgspec', 'claude')   // the specialist's own session, named for it, in its old thread
    setSpecialist('rgspec', { threadId: 'th-rgspec-new', kickoff: 'k' })   // the old thread was gone: a fill moved it
    let release!: () => void
    const fill = withTargetLock('rgspec', () => new Promise<void>(r => { release = r }))   // the delivery's fill, under the specialist's lock
    const run = autoRecoverAfterBoot()
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r))
    // The fill finishes while recovery waits: a new session in the new thread.
    const live = { ...registry.get('rgspec')!, sessionId: 'rgspec-live', tmuxName: 'rgspec-live', threadId: 'th-rgspec-new', deadAt: undefined, createdAt: Date.now() } as SessionInfo
    registry.set(live.sessionId, live)
    registry.setThread(live.threadId, live.sessionId)
    ids.push(live.sessionId)
    fake.alive('rgspec-live')
    release()
    await fill
    await run
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('already live as `rgspec-live`')
    expect(summary).not.toContain('❌')
  } finally { removeSpecialist('rgspec'); t.done() }
})

/** A live session under `tmuxName` in another thread, as a delivery's fill leaves it when the dead record's thread was gone. */
function filledIn(sessionId: string, tmuxName: string, threadId: string): void {
  registry.set(sessionId, { ...registry.get(tmuxName)!, sessionId, threadId, deadAt: undefined, createdAt: Date.now() } as SessionInfo)
  registry.setThread(threadId, sessionId)
  threadRegistry.set(threadId, { threadId, topic: 't', threadUrl: `https://x/${threadId}`, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, sessionHistory: [] } as any)
  ids.push(sessionId)
}

/** tmux has no session of the name when recovery lists its candidates, and has one from then on: the fill came after the listing. */
function fillAfterListing(): void {
  let listed = false
  _setTmuxForTesting({ exec: (() => { if (listed) return ''; listed = true; throw Object.assign(new Error('tmux'), { status: 1 }) }) as any })
}

const PER_CONVERSATION = hydra(`operator = "op"\n[people.op]\naddresses = ["slack:UOP"]\n[specialists.mx]\nworkdir = "/w"\nkickoff = "k"\nsessions = "per-conversation"\nmax_sessions = 1\n`)

test("auto-recover at boot: a conversation's own session a delivery already filled in a new thread (its old one gone) is reported already live there, and its old record is not revived again", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(PER_CONVERSATION)
  try {
    dead('mx_c1-1-000001', 'claude')
    filledIn('mx-new', 'mx_c1-1-000001', 'th-mx-new')
    fillAfterListing()
    await autoRecoverAfterBoot()
    const summary = sent.find(s => s.includes('Fleet recovered'))
    expect(summary).toContain('☑️ [mx_c1-1-000001](https://x/th-mx-new)')
    expect(summary).not.toContain('❌')
    expect(registry.get('mx_c1-1-000001')!.suppressAutoRecover).toBe(true)   // superseded: no later boot revives it in its old thread
  } finally {
    _setHydraConfigForTesting(undefined)
    threadRegistry.delete('th-mx-new')
    t.done()
  }
})

test('auto-recover at boot: a plain worker whose name a session in another thread reuses is recovered as before', async () => {
  const t = autoRecoverEnv()
  try {
    dead('rg-plain', 'claude')
    filledIn('rg-plain-other', 'rg-plain', 'th-rg-plain-other')
    fillAfterListing()
    await autoRecoverAfterBoot()
    expect(sent.find(s => s.includes('Fleet recovered'))).toContain('❌ `rg-plain`')   // its worktree is gone: recoverOne ran
  } finally {
    threadRegistry.delete('th-rg-plain-other')
    t.done()
  }
})

test("auto-recover at boot: a per-conversation specialist's sessions about to be revived count against its max_sessions until each revive settles", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(PER_CONVERSATION)
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('mx_c1-1-000001', 'claude')
    delete registry.get('mx_c1-1-000001')!.worktree   // so recoverOne reaches the (held) resume
    t.tmux([])
    expect(placesFree('mx')).toBe(1)
    const recovering = autoRecoverAfterBoot()
    for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
    // Slack is up beside recovery: a new conversation asks before the revive is done, and waits its turn (before, it took the place).
    expect(placesFree('mx')).toBe(0)
    expect(await deliverToTarget({ perConversation: 'mx', conversation: 'slack:C1:2.000001' }, 'x', { initiator: 't' }))
      .toMatchObject({ ok: false, exit: 5, wait: true, reason: expect.stringContaining('mx already runs 1 conversation session (max_sessions 1)') })
    release()
    await recovering.catch(() => {})
    expect(placesFree('mx')).toBe(1)                // settled (here, failed): the place is free again
  } finally {
    _setHydraConfigForTesting(undefined)
    t.done()
  }
})

test("auto-recover at boot: a conversation's session left dead as idle takes no place against max_sessions; the one being revived does", async () => {
  const t = autoRecoverEnv()
  _setHydraConfigForTesting(hydra(`operator = "op"\n[people.op]\naddresses = ["slack:UOP"]\n[specialists.mx]\nworkdir = "/w"\nkickoff = "k"\nsessions = "per-conversation"\nmax_sessions = 2\n`))
  let release = () => {}
  _setRecoveryDeps({ later: fn => { t.armed.push(fn) }, tryResume: (() => new Promise<never>((_r, reject) => { release = () => reject(new Error('released')) })) as any })
  try {
    dead('mx_c1-1-000001', 'claude', Date.now() - 30 * 3_600_000)
    delete dead('mx_c2-1-000001', 'claude').worktree   // so recoverOne reaches the (held) resume
    t.tmux([])
    const recovering = autoRecoverAfterBoot()
    for (let i = 0; i < 100 && !t.lines().some(l => l.includes('to revive')); i++) await Bun.sleep(10)
    expect(placesFree('mx')).toBe(1)
    release()
    await recovering.catch(() => {})
    expect(sent.find(s => s.includes('Not revived'))).toContain('mx_c1-1-000001')
  } finally {
    _setHydraConfigForTesting(undefined)
    t.done()
  }
})
