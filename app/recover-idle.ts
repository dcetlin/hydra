// Which dead sessions boot recovery brings back. A reboot kills every session, so every one that was running comes back
// unless something says otherwise; finished one-off work that was never ended came back at every reboot (4 Dec: 43
// revived, among them seven Daily Recon sessions, the oldest 8 days old). A session with no chat message and no hydra
// call for RECOVER_IDLE_MAX_MS when the daemon stopped (`lastActive` moves on those only, not on a session's own shell or
// file work) is left dead and listed once; `recover <name>` brings one back by hand. A specialist's thread always comes back.
// A per-conversation session is not exempt: the next message in its conversation fills it again.
import type { SessionInfo } from '../sessions/registry.js'

export const RECOVER_IDLE_MAX_MS = 24 * 3_600_000

export type LeftIdle = { info: SessionInfo; idleH: number; threadUrl?: string }

/**
 * Splits boot recovery's candidates. `stoppedAt` is when the daemon last ran (now, less the outage gap): idle time is counted to
 * then, so a Mac that was off for days does not count its downtime against every session.
 */
export function splitIdle(candidates: SessionInfo[], stoppedAt: number, isSpecialist: (info: SessionInfo) => boolean, threadUrl: (info: SessionInfo) => string | undefined): { revive: SessionInfo[]; leftIdle: LeftIdle[] } {
  const idleMs = (info: SessionInfo) => isSpecialist(info) ? 0 : stoppedAt - info.lastActive
  return {
    revive: candidates.filter(i => idleMs(i) <= RECOVER_IDLE_MAX_MS),
    leftIdle: candidates.filter(i => idleMs(i) > RECOVER_IDLE_MAX_MS).map(info => ({ info, idleH: Math.round(idleMs(info) / 3_600_000), threadUrl: threadUrl(info) })),
  }
}

/** The boot summary's lines for the sessions left dead. */
export function leftIdleLines(left: LeftIdle[]): string[] {
  if (!left.length) return []
  return [
    '',
    `💤 Left dead, no message or hydra call for over ${RECOVER_IDLE_MAX_MS / 3_600_000} h when hydra stopped; later boots leave them too (\`recover <name>\` brings one back):`,
    ...left.map(l => `• ${l.threadUrl ? `[${l.info.tmuxName}](${l.threadUrl})` : `\`${l.info.tmuxName}\``} (idle ${l.idleH} h)`),
  ]
}
