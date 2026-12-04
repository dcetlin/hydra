// Pins the clock boot recovery's idle rule reads (infra/last-message.ts): no start moves it, only messages. A revive keeps its
// dead record's, and a revived session's own replies do not count until something reaches it, so reboots closer than a day
// apart cannot keep a finished session coming back. Real doSpawnSession, fake engine.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { gateway } from '../../infra/config.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { carryOver } from '../../app/lifecycle/channel.js'
import { handoffSpawnOpts } from '../../app/lifecycle/handoff.js'
import { splitIdle } from '../../app/recover-idle.js'
import { markYourTurn } from '../../infra/home-status.js'
import { noteMessageIn } from '../../infra/last-message.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

process.stderr.write = (() => true) as any

const H = 3_600_000
const THREAD = 'thread-clock'
const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
  stop: async () => ({ status: 'stopped' }), isAlive: () => false, surface: () => null, recoveryPlan: () => ({ generic: true }),
}
const orig: Record<string, any> = {}
let fake: FakeTmux

beforeAll(() => {
  fake = withFakeTmux()
  orig.claude = engines.claude; orig.send = gateway.send; orig.fetchChannel = gateway.fetchChannel
  orig.getThreadUrl = gateway.getThreadUrl; orig.createThread = gateway.createThread; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
  engines.claude = fakeClaude as any
  ;(gateway as any).send = async (c: string) => ({ id: 'anchor-1', channelId: c })
  ;(gateway as any).createThread = async () => ({ id: THREAD })
  ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: id !== 'P', isDM: false, parentId: 'P' })
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = () => false
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => {}
  process.env.SPAWN_CWD = process.cwd()
})

afterEach(() => {
  for (const s of [...registry.values()]) registry.delete(s.sessionId)
  registry.deleteThread(THREAD)
})

afterAll(() => {
  engines.claude = orig.claude
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread'] as const) (gateway as any)[k] = orig[k]
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  fake.restore()
})

/** A dead session in THREAD whose last message was `ago` before now; a revive had just reset its `lastActive`. */
function seedDead(ago: number): SessionInfo {
  const dead = { sessionId: 'clock-dead', tmuxName: 'clock-dead', threadId: THREAD, createdAt: 1, lastActive: Date.now(), lastMessageAt: Date.now() - ago, listening: false,
    engine: 'claude', sessionType: 'thread_owner', deadAt: Date.now(), adapter: { stop: async () => ({ status: 'stopped' }), isAlive: () => false, isConnected: () => false } } as unknown as SessionInfo
  registry.set(dead.sessionId, dead)
  registry.threadToSession.set(THREAD, dead.sessionId)
  return dead
}

const leftDead = (info: SessionInfo, stoppedAt: number) => splitIdle([info], stoppedAt, () => false, () => undefined).leftIdle.length === 1

test('a session revived 23 h after its last message, stopped again 2 h later, is left dead: the revive and its own replies moved nothing', async () => {
  const dead = seedDead(23 * H)
  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })
  const revived = registry.get(r.sessionId)!
  expect(revived.lastMessageAt).toBe(dead.lastMessageAt!)
  // It re-reads its thread (a hydra call) and says where it is (a reply in its thread): neither is a message to it.
  revived.lastActive = Date.now()
  markYourTurn(revived, THREAD)
  expect(revived.lastMessageAt).toBe(dead.lastMessageAt!)
  expect(leftDead(revived, Date.now() + 2 * H)).toBe(true)
  // A message reaches it: in use again, and from then on its replies count too.
  noteMessageIn(revived)
  expect(leftDead(revived, Date.now() + 2 * H)).toBe(false)
  const later = Date.now() + 1_000
  markYourTurn(revived, THREAD, later)
  expect(revived.lastMessageAt).toBe(later)
})

test('a revive that carries the dead record explicitly (recovery, after the record is gone) keeps its clock too', async () => {
  const dead = seedDead(30 * H)
  const carried = carryOver(dead)
  registry.delete(dead.sessionId); registry.deleteThread(THREAD)
  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, carryOver: carried })
  expect(registry.get(r.sessionId)?.lastMessageAt).toBe(dead.lastMessageAt!)
})

test('a fresh start, and a handoff, count as a message: their replies count from the start', async () => {
  const fresh = registry.get((await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD })).sessionId)!
  expect(fresh.lastMessageAt).toBe(fresh.createdAt)
  markYourTurn(fresh, THREAD, fresh.createdAt + 1)
  expect(fresh.lastMessageAt).toBe(fresh.createdAt + 1)

  for (const s of [...registry.values()]) registry.delete(s.sessionId)
  const dead = seedDead(30 * H)
  const r = await doSpawnSession('t', undefined, undefined, { existingThreadId: THREAD, handedOffFrom: 'clock-dead', carryOver: handoffSpawnOpts(dead, '/tmp/letter.md').carryOver })
  const successor = registry.get(r.sessionId)!
  expect(successor.lastMessageAt).toBe(successor.createdAt)
})

test('every path that hands a session a message moves its clock: chat, a target delivery, another session', () => {
  const src = (p: string) => readFileSync(join(import.meta.dir, '..', '..', p), 'utf8')
  const router = src('app/router.ts'), enqueue = router.slice(router.indexOf('function enqueueUserMessage'))
  expect(enqueue.indexOf('noteMessageIn(')).toBeGreaterThan(-1)
  expect(enqueue.indexOf('noteMessageIn(')).toBeLessThan(enqueue.indexOf('reserveUserIngress('))
  const targets = src('app/targets.ts'), deliver = targets.slice(targets.indexOf('export async function deliverToSession('))
  expect(deliver.indexOf('noteMessageIn(info)')).toBeLessThan(deliver.indexOf('return { ok: true'))
  const dispatch = src('app/bridge-dispatch.ts'), send = dispatch.slice(dispatch.indexOf("case 'send_to_thread'"))
  expect(send.indexOf('noteMessageIn(targetSession)')).toBeLessThan(send.indexOf('if (isPrivate)'))
})
