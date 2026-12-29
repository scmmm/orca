import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as GitExecFile from '../../../git/command-runner/git-exec-file'
import type { GitExecOptions } from '../../../git/command-runner/git-exec-options'
import { removeTempDirs } from '../../../../shared/testing/remove-temp-dirs.test-support'
import {
  createLinkedWorktreeFixture,
  fixtureGit,
  FORK_URL,
  ORIGIN_URL,
  restoreGitConfigEnv,
  type LinkedWorktreeFixture
} from './tracked-upstream-worktrees.test-support'

const gitCalls = vi.hoisted((): { args: string[]; cwd: string }[] => [])

vi.mock('../../../git/command-runner/git-exec-file', async (importOriginal) => {
  const actual = await importOriginal<typeof GitExecFile>()
  return {
    ...actual,
    gitExecFileAsync: (args: string[], options: GitExecOptions) => {
      gitCalls.push({ args, cwd: options.cwd })
      return actual.gitExecFileAsync(args, options)
    }
  }
})

import { getReviewBranchSource, getTrackedUpstreamBranch } from './tracked-upstream-branch'
import {
  trackedUpstreamSnapshotCache,
  trackedUpstreamSnapshotGenerations,
  trackedUpstreamSnapshotInFlight
} from './tracked-upstream-cache'

const roots: string[] = []
const savedEnv = {
  global: process.env.GIT_CONFIG_GLOBAL,
  nosystem: process.env.GIT_CONFIG_NOSYSTEM
}
let fixture: LinkedWorktreeFixture

function callsIn(cwd: string): string[] {
  return gitCalls.filter((call) => call.cwd === cwd).map((call) => call.args.slice(0, 2).join(' '))
}

beforeEach(async () => {
  trackedUpstreamSnapshotCache.clear()
  trackedUpstreamSnapshotInFlight.clear()
  trackedUpstreamSnapshotGenerations.clear()
  fixture = await createLinkedWorktreeFixture(roots)
  gitCalls.length = 0
})

afterEach(async () => {
  vi.useRealTimers()
  restoreGitConfigEnv(savedEnv)
  await removeTempDirs(roots.splice(0))
})

const mainSource = { remoteName: 'origin', urls: [ORIGIN_URL], branchName: 'feature' }
const linkedSource = { remoteName: 'fork', urls: [FORK_URL], branchName: 'feature' }

describe('tracked upstream lookups follow each linked worktree’s effective config', () => {
  it('resolves each worktree’s own upstream and review source, main first', async () => {
    const { repoPath, worktreePath } = fixture
    await expect(getTrackedUpstreamBranch(repoPath, 'feature')).resolves.toEqual({
      remoteName: 'origin',
      branchName: 'feature'
    })
    await expect(getReviewBranchSource(repoPath, 'feature')).resolves.toEqual(mainSource)
    await expect(getTrackedUpstreamBranch(worktreePath, 'feature')).resolves.toEqual({
      remoteName: 'fork',
      branchName: 'feature'
    })
    await expect(getReviewBranchSource(worktreePath, 'feature')).resolves.toEqual(linkedSource)
  })

  it('keeps a slashed remote name instead of splitting the upstream at the first slash', async () => {
    const { repoPath } = fixture
    fixtureGit(repoPath, 'remote', 'add', 'team/origin', FORK_URL)
    fixtureGit(repoPath, 'branch', 'topic')
    fixtureGit(repoPath, 'config', 'branch.topic.remote', 'team/origin')
    fixtureGit(repoPath, 'config', 'branch.topic.merge', 'refs/heads/topic')
    await expect(getTrackedUpstreamBranch(repoPath, 'topic')).resolves.toEqual({
      remoteName: 'team/origin',
      branchName: 'topic'
    })
    await expect(getTrackedUpstreamBranch(repoPath, 'feature')).resolves.toEqual({
      remoteName: 'origin',
      branchName: 'feature'
    })
  })

  it('re-probes only the worktree whose own config.worktree changed', async () => {
    const { repoPath, worktreePath } = fixture
    await getReviewBranchSource(repoPath, 'feature')
    await getReviewBranchSource(worktreePath, 'feature')
    fixtureGit(worktreePath, 'config', '--worktree', 'branch.feature.pushRemote', 'origin')
    gitCalls.length = 0

    await expect(getReviewBranchSource(repoPath, 'feature')).resolves.toEqual(mainSource)
    expect(gitCalls).toEqual([])
    const changed = await getReviewBranchSource(worktreePath, 'feature')
    expect(changed.remoteName).toBe('origin')
    expect(callsIn(worktreePath)).toHaveLength(3)
  })

  it('reuses ref+config stamps past 10m across path spellings and invalidates immediately on ref or config edits', async () => {
    const { repoPath } = fixture
    const altPath = process.platform === 'win32' ? repoPath.replaceAll('\\', '/') : `${repoPath}/`
    const realNow = Date.now()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      // Advance past the 2s racy-write window so file mtimes settle cleanly before the cold read.
      vi.setSystemTime(realNow + 5_000)

      await expect(getTrackedUpstreamBranch(repoPath, 'feature')).resolves.toEqual({
        remoteName: 'origin',
        branchName: 'feature'
      })
      gitCalls.length = 0

      // Upgrading to review sources reuses cached raw upstreams without a second for-each-ref.
      await expect(getReviewBranchSource(altPath, 'feature')).resolves.toEqual(mainSource)
      expect(gitCalls.filter((call) => call.args[0] === 'for-each-ref')).toHaveLength(0)

      // Advancing past 10 minutes with unchanged refs & config triggers zero git spawns.
      vi.setSystemTime(Date.now() + 11 * 60_000)
      gitCalls.length = 0
      await expect(getTrackedUpstreamBranch(altPath, 'feature')).resolves.toEqual({
        remoteName: 'origin',
        branchName: 'feature'
      })
      await expect(getReviewBranchSource(repoPath, 'feature')).resolves.toEqual(mainSource)
      expect(gitCalls).toEqual([])

      // External branch creation invalidates via BranchRefsStamp immediately.
      fixtureGit(repoPath, 'branch', 'fresh-branch')
      fixtureGit(repoPath, 'config', 'branch.fresh-branch.remote', 'fork')
      fixtureGit(repoPath, 'config', 'branch.fresh-branch.merge', 'refs/heads/fresh-branch')
      await expect(getTrackedUpstreamBranch(repoPath, 'fresh-branch')).resolves.toEqual({
        remoteName: 'fork',
        branchName: 'fresh-branch'
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { pushDefault: 'simple', expected: { ...mainSource, pushBranchName: null } },
    { pushDefault: 'upstream', expected: { ...mainSource, pushBranchName: null } },
    { pushDefault: 'tracking', expected: { ...mainSource, pushBranchName: null } },
    { pushDefault: 'current', expected: mainSource },
    { pushDefault: 'simple', pushRemote: 'fork', expected: linkedSource },
    { pushDefault: 'simple', pushRemote: ORIGIN_URL, expected: mainSource }
  ])(
    'claims a push head for two merge values only where Git would push ($pushDefault, pushRemote $pushRemote)',
    async ({ pushDefault, pushRemote, expected }) => {
      const { repoPath } = fixture
      fixtureGit(repoPath, 'config', 'branch.feature.merge', 'refs/heads/other')
      fixtureGit(repoPath, 'config', '--add', 'branch.feature.merge', 'refs/heads/feature')
      fixtureGit(repoPath, 'config', 'push.default', pushDefault)
      if (pushRemote) {
        fixtureGit(repoPath, 'config', 'branch.feature.pushRemote', pushRemote)
      }
      await expect(getReviewBranchSource(repoPath, 'feature')).resolves.toEqual(expected)
    }
  )
})
