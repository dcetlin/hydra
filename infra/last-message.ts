// When a message last passed in a session's conversation, in or out: boot recovery's measure of whether a session is still in use
// (app/recover-idle.ts). Only messages move it, never a start. A revive carries its dead record's stamp (channel.ts carryOver), and
// the replies a revived session posts before anything reaches it do not count, so a revive cannot keep bringing a finished session
// back. A start in a new thread, and a handoff, count as a message (spawn.ts). `lastActive` is no measure here: every start resets it.
type Stamped = { lastMessageAt?: number }

/** A message reached the session: from its chat, another session, a connector or a schedule. */
export function noteMessageIn(info: Stamped, now = Date.now()): void {
  info.lastMessageAt = now
}

/** The session posted in its own thread. Not counted while its stamp predates its start: a revived session nothing has reached yet. */
export function noteMessageOut(info: Stamped & { createdAt?: number }, now = Date.now()): void {
  if (info.lastMessageAt === undefined || info.lastMessageAt >= (info.createdAt ?? 0)) info.lastMessageAt = now
}

/** The stamp; a record written before it existed falls back to `lastActive`. */
export function lastMessageAt(info: Stamped & { lastActive: number }): number {
  return info.lastMessageAt ?? info.lastActive
}
