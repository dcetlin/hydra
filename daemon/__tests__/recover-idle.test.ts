import { expect, test } from 'bun:test'
import { RECOVER_IDLE_MAX_MS, splitIdle } from '../../app/recover-idle.js'
import type { SessionInfo } from '../../sessions/registry.js'

const at = (name: string, lastActive: number) => ({ tmuxName: name, lastActive } as SessionInfo)

test("a specialist's session always comes back, however long idle; anyone else's only if used within the limit before hydra stopped", () => {
  const stop = 1_000 * RECOVER_IDLE_MAX_MS
  const s = splitIdle([at('recon', stop - RECOVER_IDLE_MAX_MS - 1), at('recon2', stop - RECOVER_IDLE_MAX_MS - 0.9 * 3_600_000), at('uae-pm', stop - 10 * RECOVER_IDLE_MAX_MS), at('busy', stop - 60_000), at('edge', stop - RECOVER_IDLE_MAX_MS)], stop, i => i.tmuxName === 'uae-pm', i => `https://t/${i.tmuxName}`)
  expect(s.revive.map(i => i.tmuxName)).toEqual(['uae-pm', 'busy', 'edge'])
  expect(s.leftIdle.map(l => [l.info.tmuxName, l.idleH, l.threadUrl])).toEqual([['recon', 24, 'https://t/recon'], ['recon2', 24, 'https://t/recon2']])
})
