// Which dead sessions boot recovery brings back. A reboot kills every session, so every one that was running comes back
// unless something says otherwise; finished one-off work that was never ended came back at every reboot (4 Dec: 43
// revived, among them seven Daily Recon sessions, the oldest 8 days old). A session with no message in or out of its
// conversation for RECOVER_IDLE_MAX_MS when the daemon stopped (infra/last-message.ts: a revive does not move that clock, so
// reboots closer than a day apart cannot keep one coming back) is left dead and listed once; `recover <name>` or `recover idle`
// brings it back by hand. Always revived: a specialist's thread, and a thread a connector delivers into (a bound conversation,
// a watched PR). A per-conversation session is not exempt: the next message in its conversation fills it again.
import type { SessionInfo } from '../sessions/registry.js'
import { lastMessageAt } from '../infra/last-message.js'

export const RECOVER_IDLE_MAX_MS = 24 * 3_600_000

export type LeftIdle = { info: SessionInfo; idleH: number; threadUrl?: string }

/**
 * Splits boot recovery's candidates. `stoppedAt` is when the daemon last ran (its last heartbeat): idle time is counted to
 * then, so a Mac that was off for days does not count its downtime against every session.
 */
export function splitIdle(candidates: SessionInfo[], stoppedAt: number, alwaysRevive: (info: SessionInfo) => boolean, threadUrl: (info: SessionInfo) => string | undefined): { revive: SessionInfo[]; leftIdle: LeftIdle[] } {
  const idleMs = (info: SessionInfo) => alwaysRevive(info) ? 0 : stoppedAt - lastMessageAt(info)
  return {
    revive: candidates.filter(i => idleMs(i) <= RECOVER_IDLE_MAX_MS),
    leftIdle: candidates.filter(i => idleMs(i) > RECOVER_IDLE_MAX_MS).map(info => ({ info, idleH: Math.floor(idleMs(info) / 3_600_000), threadUrl: threadUrl(info) })),
  }
}

/** One line per session: a link to its thread where known, and how long it was idle. */
export function idleLine(l: { name: string; threadUrl?: string; idleH?: number }): string {
  return `• ${l.threadUrl ? `[${l.name}](${l.threadUrl})` : `\`${l.name}\``}${l.idleH !== undefined ? ` (idle ${l.idleH} h)` : ''}`
}

/** The boot summary's lines for the sessions left dead. */
export function leftIdleLines(left: LeftIdle[]): string[] {
  if (!left.length) return []
  return [
    '',
    `💤 Not revived, idle over ${RECOVER_IDLE_MAX_MS / 3_600_000} h before hydra stopped. \`recover idle\` brings them back, \`recover <name>\` one:`,
    ...left.map(l => idleLine({ name: l.info.tmuxName, threadUrl: l.threadUrl, idleH: l.idleH })),
  ]
}
