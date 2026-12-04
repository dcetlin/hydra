// Which dead sessions boot recovery brings back. A reboot kills every session, so every one that was running comes back
// unless something says otherwise; finished one-off work that was never ended came back at every reboot (4 Dec: 43
// revived, among them seven Daily Recon sessions, the oldest 8 days old). A session nobody had used for RECOVER_IDLE_MAX_MS
// when the daemon stopped is left dead and listed; `recover <name>` brings one back by hand. A specialist's always comes back.
import type { SessionInfo } from '../sessions/registry.js'

export const RECOVER_IDLE_MAX_MS = 24 * 3_600_000

export type LeftIdle = { name: string; idleH: number; threadUrl?: string }

/**
 * Splits boot recovery's candidates. `stoppedAt` is when the daemon last ran (now, less the outage gap): idle time is counted to
 * then, so a Mac that was off for days does not count its downtime against every session.
 */
export function splitIdle(candidates: SessionInfo[], stoppedAt: number, isSpecialist: (info: SessionInfo) => boolean): { revive: SessionInfo[]; leftIdle: SessionInfo[] } {
  const idle = (info: SessionInfo) => !isSpecialist(info) && stoppedAt - info.lastActive > RECOVER_IDLE_MAX_MS
  return { revive: candidates.filter(i => !idle(i)), leftIdle: candidates.filter(idle) }
}

/** The boot summary's lines for the sessions left dead. */
export function leftIdleLines(left: LeftIdle[]): string[] {
  if (!left.length) return []
  return [
    '',
    `💤 Left dead, unused for over ${RECOVER_IDLE_MAX_MS / 3_600_000} h when hydra stopped (\`recover <name>\` brings one back):`,
    ...left.map(l => `• ${l.threadUrl ? `[${l.name}](${l.threadUrl})` : `\`${l.name}\``} (idle ${l.idleH} h)`),
  ]
}
