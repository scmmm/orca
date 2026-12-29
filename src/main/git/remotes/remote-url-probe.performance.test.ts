// Perf contract (#52025): repeated `readRemoteUrl`, `getRemoteUrl`, `listCachedRemoteNames`,
// `readCachedRemoteVerbose`, and `readStampedGitConfig` polls share one stat-stamped
// `git config --list --show-origin -z` read (zero `git remote*` spawns) and short-circuit plain folders.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  deriveGitRemotesFromConfig,
  formatGitRemoteVerbose,
  getGitRemoteFetchUrl
} from '#shared/git/remotes/git-review-branch-source'
import {
  getReviewBranchSource,
  getTrackedUpstreamBranch
} from '../../github/client/lookup/tracked-upstream-branch'
import { trackedUpstreamSnapshotCache } from '../../github/client/lookup/tracked-upstream-cache'
import * as gitRunner from '../command-runner/git-exec-file'
import {
  _resetStampedGitConfigCacheForTests,
  readStampedGitConfig
} from '../source-control/input-stamps/stamped-git-config'
import { _resetRemoteNameListingCache, listCachedRemoteNames } from './remote-name-listing'
import { readRemoteUrl } from './remote-url-probe'
import { _resetRemoteVerboseCache, readCachedRemoteVerbose } from './remote-verbose-cache'
import { getRemoteUrl } from './repo-remote-queries'

const roots: string[] = []

function gitRaw(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  })
}

function git(cwd: string, args: string[]): string {
  return gitRaw(cwd, args).trim()
}

async function createRepo(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-remote-url-probe-perf-')))
  roots.push(root)
  const repoPath = join(root, 'repo')
  execFileSync('git', ['init', '--quiet', repoPath])
  return repoPath
}

async function createPlainNonGitDir(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-non-git-dir-perf-')))
  roots.push(root)
  const plainDir = join(root, 'plain-folder')
  await mkdir(plainDir, { recursive: true })
  return plainDir
}

// The same repository is reported with either Windows separator (#48150) or a trailing separator.
const alternatePath = (repoPath: string): string =>
  process.platform === 'win32' ? repoPath.replaceAll('\\', '/') : `${repoPath}/`

function spyGitSpawns(): {
  totalCount: () => number
  configListCount: () => number
  getUrlCount: () => number
  remoteVerboseCount: () => number
  remoteNameCount: () => number
} {
  const original = gitRunner.gitExecFileAsync
  let totalCount = 0
  let configListCount = 0
  let getUrlCount = 0
  let remoteVerboseCount = 0
  let remoteNameCount = 0
  vi.spyOn(gitRunner, 'gitExecFileAsync').mockImplementation(async (args, options) => {
    totalCount += 1
    if (args[0] === 'config' && args.includes('--list')) {
      configListCount += 1
    }
    if (args[0] === 'remote' && args[1] === 'get-url') {
      getUrlCount += 1
    }
    if (args[0] === 'remote' && args[1] === '-v') {
      remoteVerboseCount += 1
    }
    if (args[0] === 'remote' && args.length === 1) {
      remoteNameCount += 1
    }
    return original(args, options)
  })
  return {
    totalCount: () => totalCount,
    configListCount: () => configListCount,
    getUrlCount: () => getUrlCount,
    remoteVerboseCount: () => remoteVerboseCount,
    remoteNameCount: () => remoteNameCount
  }
}

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmpdir(), `orca-no-global-gitconfig-${process.pid}`))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.useFakeTimers({ shouldAdvanceTime: true })
  _resetStampedGitConfigCacheForTests()
  _resetRemoteNameListingCache()
  _resetRemoteVerboseCache()
  trackedUpstreamSnapshotCache.clear()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

describe('signed remote URL and stand-in probe caching', () => {
  it('shares 1 stamped config read across remote/config callers, survives >10m without spawns, and invalidates 1ms after edit', async () => {
    const repoPath = await createRepo()
    git(repoPath, ['remote', 'add', 'origin', 'https://github.com/stablyai/orca.git'])

    const spawns = spyGitSpawns()

    const [a, b, c, names, verbose, stamped] = await Promise.all([
      readRemoteUrl({ repoPath }, 'origin'),
      readRemoteUrl({ repoPath: alternatePath(repoPath) }, 'origin'),
      getRemoteUrl(repoPath),
      listCachedRemoteNames(repoPath),
      readCachedRemoteVerbose(alternatePath(repoPath)),
      readStampedGitConfig(repoPath, {}, { revalidateAgedByStat: true })
    ])
    expect(a).toBe('https://github.com/stablyai/orca.git\n')
    expect(b).toBe('https://github.com/stablyai/orca.git\n')
    expect(c).toBe('https://github.com/stablyai/orca.git')
    expect(names).toEqual(['origin'])
    expect(verbose).toBe(
      'origin\thttps://github.com/stablyai/orca.git (fetch)\norigin\thttps://github.com/stablyai/orca.git (push)\n'
    )
    expect(stamped?.remotes.remoteNames).toEqual(['origin'])
    expect(spawns.configListCount()).toBe(1)
    expect(spawns.getUrlCount()).toBe(0)
    expect(spawns.remoteVerboseCount()).toBe(0)
    expect(spawns.remoteNameCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(11 * 60_000)

    const [after10mUrl, after10mNames, after10mVerbose, after10mConfig] = await Promise.all([
      readRemoteUrl({ repoPath: alternatePath(repoPath) }, 'origin'),
      listCachedRemoteNames(alternatePath(repoPath)),
      readCachedRemoteVerbose(repoPath),
      readStampedGitConfig(alternatePath(repoPath), {}, { revalidateAgedByStat: true })
    ])
    expect(after10mUrl).toBe('https://github.com/stablyai/orca.git\n')
    expect(after10mNames).toEqual(['origin'])
    expect(after10mVerbose).toContain('https://github.com/stablyai/orca.git (fetch)')
    expect(after10mConfig).toBe(stamped)
    expect(spawns.configListCount()).toBe(1)
    expect(spawns.totalCount()).toBe(1)

    // Immediate (<2s) edit invalidates via SHA-256 / stat stamp without waiting for any TTL.
    vi.useRealTimers()
    git(repoPath, ['remote', 'set-url', 'origin', 'https://github.com/stablyai/orca-next.git'])
    const [updatedUrl, updatedVerbose] = await Promise.all([
      getRemoteUrl(repoPath),
      readCachedRemoteVerbose(repoPath)
    ])
    expect(updatedUrl).toBe('https://github.com/stablyai/orca-next.git')
    expect(updatedVerbose).toBe(
      'origin\thttps://github.com/stablyai/orca-next.git (fetch)\norigin\thttps://github.com/stablyai/orca-next.git (push)\n'
    )
    expect(spawns.configListCount()).toBe(2)
    expect(spawns.getUrlCount()).toBe(0)
    expect(spawns.remoteVerboseCount()).toBe(0)
    expect(spawns.remoteNameCount()).toBe(0)
  })

  it('spawns 0 git processes on a confirmed non-git host directory', async () => {
    const plainDir = await createPlainNonGitDir()
    const spawns = spyGitSpawns()

    await expect(listCachedRemoteNames(plainDir)).resolves.toBeNull()
    await expect(getRemoteUrl(plainDir)).resolves.toBeNull()
    await expect(readRemoteUrl({ repoPath: plainDir }, 'origin')).rejects.toThrow(
      /not a git repository/i
    )
    await expect(readCachedRemoteVerbose(plainDir)).rejects.toThrow(/not a git repository/i)
    await expect(getTrackedUpstreamBranch(plainDir, 'main')).resolves.toBeNull()
    await expect(getReviewBranchSource(plainDir, 'main')).rejects.toThrow(
      /Cannot establish the branch review source/
    )

    expect(spawns.totalCount()).toBe(0)
  })

  it('does not join an in-flight remote URL probe started under an older config signature', async () => {
    const repoPath = await createRepo()
    git(repoPath, ['remote', 'add', 'origin', 'https://github.com/stablyai/orca-old.git'])

    const original = gitRunner.gitExecFileAsync
    const firstStarted = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    let calls = 0
    vi.spyOn(gitRunner, 'gitExecFileAsync').mockImplementation(async (args, options) => {
      if (args[0] === 'config' && args.includes('--list')) {
        calls += 1
        if (calls === 1) {
          const result = await original(args, options)
          firstStarted.resolve()
          await releaseFirst.promise
          return result
        }
      }
      return original(args, options)
    })

    const firstRead = readRemoteUrl({ repoPath }, 'origin')
    let secondRead: Promise<string | null>
    try {
      await Promise.race([firstStarted.promise, firstRead])
      git(repoPath, ['remote', 'set-url', 'origin', 'https://github.com/stablyai/orca-new.git'])
      secondRead = readRemoteUrl({ repoPath }, 'origin')
    } finally {
      releaseFirst.resolve()
    }

    const [firstUrl, secondUrl] = await Promise.all([firstRead, secondRead])
    expect(firstUrl?.trim()).toBe('https://github.com/stablyai/orca-old.git')
    expect(secondUrl?.trim()).toBe('https://github.com/stablyai/orca-new.git')
    expect(calls).toBe(2)

    const settledUrl = await readRemoteUrl({ repoPath }, 'origin')
    expect(settledUrl?.trim()).toBe('https://github.com/stablyai/orca-new.git')
    expect(calls).toBe(2)
  })

  it('matches real git remote, remote -v, and remote get-url across multi-URL, pushurl, insteadOf, pushInsteadOf, resets, fetch-only, and legacy remotes', async () => {
    const repoPath = await createRepo()
    await writeFile(
      join(repoPath, '.git', 'config'),
      [
        '[core]',
        '\trepositoryformatversion = 0',
        '[url "https://io-short/"]',
        '\tinsteadOf = https://gh/',
        '[url "https://io-long/org/"]',
        '\tinsteadOf = https://gh/org/',
        '[url "ssh://git@pio/"]',
        '\tpushInsteadOf = https://gh/',
        '[remote "zeta"]',
        '\turl = https://gh/org/zeta.git',
        '[remote "Alpha"]',
        '\turl = https://alpha.example/one.git',
        '\turl = https://alpha.example/two.git',
        '[remote "alpha"]',
        '\turl = https://gh/org/alpha.git',
        '\tpushurl = https://gh/org/alpha-push-1.git',
        '\tpushurl = https://gh/other/alpha-push-2.git',
        '[remote "team.prod/origin"]',
        '\turl = https://discarded.example/old.git',
        '\turl =',
        '\turl = https://gh/other/team.git',
        '\tpushurl = https://discarded.example/old-push.git',
        '\tpushurl =',
        '[remote "fetchonly"]',
        '\tfetch = +refs/heads/*:refs/remotes/fetchonly/*',
        ''
      ].join('\n')
    )

    const expectedNames = ['Alpha', 'alpha', 'fetchonly', 'team.prod/origin', 'zeta']
    expect(gitRaw(repoPath, ['remote']).trim().split(/\r?\n/)).toEqual(expectedNames)
    await expect(listCachedRemoteNames(repoPath)).resolves.toEqual(expectedNames)

    const realVerbose = gitRaw(repoPath, ['remote', '-v']).replaceAll('\r\n', '\n')
    const derivedVerbose = await readCachedRemoteVerbose(repoPath)
    expect(derivedVerbose).toBe(realVerbose)
    expect(derivedVerbose).toBe(
      [
        'Alpha\thttps://alpha.example/one.git (fetch)',
        'Alpha\thttps://alpha.example/one.git (push)',
        'Alpha\thttps://alpha.example/two.git (push)',
        'alpha\thttps://io-long/org/alpha.git (fetch)',
        'alpha\thttps://io-long/org/alpha-push-1.git (push)',
        'alpha\thttps://io-short/other/alpha-push-2.git (push)',
        'fetchonly\t',
        'team.prod/origin\thttps://io-short/other/team.git (fetch)',
        'team.prod/origin\tssh://git@pio/other/team.git (push)',
        'zeta\thttps://io-long/org/zeta.git (fetch)',
        'zeta\tssh://git@pio/org/zeta.git (push)',
        ''
      ].join('\n')
    )

    const stamped = await readStampedGitConfig(repoPath, {}, { revalidateAgedByStat: true })
    expect(stamped?.canDeriveRemotes).toBe(true)
    const directDerived = deriveGitRemotesFromConfig(stamped!.reviewConfig)
    expect(formatGitRemoteVerbose(directDerived)).toBe(realVerbose)

    for (const name of expectedNames) {
      const realGetUrl = gitRaw(repoPath, ['remote', 'get-url', name]).replaceAll('\r\n', '\n')
      await expect(readRemoteUrl({ repoPath }, name)).resolves.toBe(realGetUrl)
      expect(getGitRemoteFetchUrl(directDerived, name)).toBe(realGetUrl)
    }
    await expect(readRemoteUrl({ repoPath }, 'missing')).rejects.toThrow(
      "error: No such remote 'missing'"
    )
    expect(getGitRemoteFetchUrl(directDerived, 'missing')).toBeUndefined()

    // Legacy `.git/remotes/<name>` invalidates stamped derivation and falls back cleanly to real git.
    await mkdir(join(repoPath, '.git', 'remotes'), { recursive: true })
    await writeFile(
      join(repoPath, '.git', 'remotes', 'legacy'),
      'URL: https://legacy.example/repo.git\nPull: refs/heads/main:refs/remotes/legacy/main\n'
    )
    const afterLegacyDir = await readStampedGitConfig(repoPath, {}, { revalidateAgedByStat: true })
    expect(afterLegacyDir?.hasLegacyRemotesDir).toBe(true)
    expect(afterLegacyDir?.canDeriveRemotes).toBe(false)
    await expect(readRemoteUrl({ repoPath }, 'legacy')).resolves.toBe(
      'https://legacy.example/repo.git\n'
    )
  })
})
