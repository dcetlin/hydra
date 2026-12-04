import { registry } from '../sessions/registry.js'
import { transport } from '../sessions/bridge-transport.js'
import { notifyOperator, operatorIds } from '../sessions/access.js'
import { gateway } from '../infra/config.js'
import { leftIdleLines, type LeftIdle } from './recover-idle.js'

export type RecoverResult = { name: string; method: 'resumed' | 'forked' | 'resurrected'; newName: string; threadUrl?: string; displayName?: string } | { name: string; method: 'failed'; reason: string; threadUrl?: string; displayName?: string }

export function formatGap(ms: number): string {
  const hrs = Math.floor(ms / 3_600_000)
  const mins = Math.floor((ms % 3_600_000) / 60_000)
  return hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`
}

/** The DM operators get when the gateway comes back after an outage (and at boot after a long gap). */
export function sendRecoveryReport(gapMs: number): void {
  const duration = formatGap(gapMs)
  const connected = [...registry.values()].filter(s => transport.has(s.sessionId)).length
  const disconnected = [...registry.values()].filter(s => !transport.has(s.sessionId)).length
  const queuedMsgCount = [...transport.messageQueues.values()].reduce((sum, q) => sum + q.length, 0)
  const report = [
    `**Recovery report** — back online after ${duration} outage`,
    `• Sessions: ${registry.size} total (${connected} connected, ${disconnected} disconnected)`,
    `• Queued messages: ${queuedMsgCount}`,
  ].join('\n')
  for (const userId of operatorIds()) {
    void gateway.sendDM(userId, report).catch(e =>
      process.stderr.write(`daemon: recovery report DM failed: ${e}\n`),
    )
  }
  process.stderr.write(`daemon: sent recovery report (offline ${duration})\n`)
}

/** Boot recovery's summary: what it revived, what failed, and what it left dead as idle. It carries the outage, when there was one. */
export async function postAutoRecoverySummary(results: RecoverResult[], gapMs?: number, leftIdle: LeftIdle[] = []): Promise<void> {
  const recovered = results.filter(r => r.method !== 'failed') as Array<{ name: string; method: string; newName: string; displayName?: string; threadUrl?: string }>
  const failed = results.filter(r => r.method === 'failed') as Array<{ name: string; method: 'failed'; reason: string; displayName?: string; threadUrl?: string }>

  const gapStr = gapMs ? ` — ${formatGap(gapMs)} gap` : ''
  const lines = [results.length ? `🔮 **Fleet recovered**${gapStr}` : `💤 **Boot recovery: nothing revived**${gapStr}`]
  lines.push('')
  for (const r of recovered) {
    const nameStr = r.threadUrl ? `[${r.newName}](${r.threadUrl})` : `\`${r.newName}\``
    const desc = r.displayName ? ` — ${r.displayName}` : ''
    const emoji = r.method === 'resumed' ? '✅' : '🔁'
    lines.push(`${emoji} ${nameStr}${desc} (${r.method})`)
  }
  for (const r of failed) {
    const nameStr = r.threadUrl ? `[${r.name}](${r.threadUrl})` : `\`${r.name}\``
    const desc = r.displayName ? ` — ${r.displayName}` : ''
    lines.push(`❌ ${nameStr}${desc} (${r.reason})`)
  }
  if (recovered.length > 0) {
    lines.push('')
    lines.push('_Recovered sessions re-reading thread context._')
  }
  lines.push(...leftIdleLines(leftIdle))

  // Listed once, and only once the operator has the list: later boots and a bare `recover` skip them; unsent, the next boot lists them.
  if (await notifyOperator(lines.join('\n')) && leftIdle.length) {
    const at = Date.now()
    for (const l of leftIdle) l.info.leftIdleAt = at
    registry.persist()
  }
}
