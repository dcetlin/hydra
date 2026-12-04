// The session threads a connector delivers into on its own: a bound conversation, a watched PR. Each connector registers how to
// tell, so code outside the connectors asks without naming one. Boot recovery revives a session in such a thread however long it
// was quiet (app/recovery.ts): left dead, its connector would find nobody home (a Slack conversation is let go a day later).
const sources = new Set<(threadId: string) => boolean>()

/** Registers one connector's test; returns its removal. */
export function registerConnectorThreads(deliversTo: (threadId: string) => boolean): () => void {
  sources.add(deliversTo)
  return () => { sources.delete(deliversTo) }
}

export function connectorDeliversTo(threadId: string): boolean {
  for (const deliversTo of sources) if (deliversTo(threadId)) return true
  return false
}
