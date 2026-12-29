// Perf contract (#52025): repeated `readRemoteUrl`, `getRemoteUrl`, and `resolveOriginWithStandIn` polls
// previously spawned uncached `git remote get-url` and `git remote -v` processes on every call even
// when `.git/config` was unchanged.
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as gitRunner from '../command-runner/git-exec-file'
import { _resetRemoteNameListingCache, listCachedRemoteNames } from './remote-name-listing'
import { readRemoteUrl } from './remote-url-probe'
import { _resetRemoteVerboseCache, readCachedRemoteVerbose } from './remote-verbose-cache'
import { getRemoteUrl } from './repo-remote-queries'

const roots: string[] = []

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim()
}

async function createRepo(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-remote-url-probe-perf-')))
  roots.push(root)
  const repoPath = join(root, 'repo')
  execFileSync('git', ['init', '--quiet', repoPath])
  return repoPath
}

// The same repository is reported with either Windows separator (#48150) or a trailing separator.
const alternatePath = (repoPath: string): string =>
  process.platform === 'win32' ? repoPath.replaceAll('\\', '/') : `${repoPath}/`

function spyRemoteSpawns(): {
  getUrlCount: () => number
  remoteVerboseCount: () => number
  remoteNameCount: () => number
} {
  const original = gitRunner.gitExecFileAsync
  let getUrlCount = 0
  let remoteVerboseCount = 0
  let remoteNameCount = 0
  vi.spyOn(gitRunner, 'gitExecFileAsync').mockImplementation(async (args, options) => {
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
    getUrlCount: () => getUrlCount,
    remoteVerboseCount: () => remoteVerboseCount,
    remoteNameCount: () => remoteNameCount
  }
}

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmpdir(), `orca-no-global-gitconfig-${process.pid}`))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.useFakeTimers({ shouldAdvanceTime: true })
  _resetRemoteNameListingCache()
  _resetRemoteVerboseCache()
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
  it('reuses signed remote URL across repeated and concurrent reads and invalidates on config edit', async () => {
    const repoPath = await createRepo()
    git(repoPath, ['remote', 'add', 'origin', 'https://github.com/stablyai/orca.git'])

    const spawns = spyRemoteSpawns()

    const [a, b, c] = await Promise.all([
      readRemoteUrl({ repoPath }, 'origin'),
      readRemoteUrl({ repoPath: alternatePath(repoPath) }, 'origin'),
      getRemoteUrl(repoPath)
    ])
    expect(a?.trim()).toBe('https://github.com/stablyai/orca.git')
    expect(b?.trim()).toBe('https://github.com/stablyai/orca.git')
    expect(c).toBe('https://github.com/stablyai/orca.git')

    const d = await readRemoteUrl({ repoPath: alternatePath(repoPath) }, 'origin')
    expect(d?.trim()).toBe('https://github.com/stablyai/orca.git')
    expect(spawns.getUrlCount()).toBe(1)

    git(repoPath, ['remote', 'set-url', 'origin', 'https://github.com/stablyai/orca-next.git'])
    const updated = await getRemoteUrl(repoPath)
    expect(updated).toBe('https://github.com/stablyai/orca-next.git')
    expect(spawns.getUrlCount()).toBe(2)
  })

  it('does not join an in-flight remote URL probe started under an older config signature', async () => {
    const repoPath = await createRepo()
    git(repoPath, ['remote', 'add', 'origin', 'https://github.com/stablyai/orca-old.git'])

    const original = gitRunner.gitExecFileAsync
    const firstStarted = Promise.withResolvers<void>()
    const releaseFirst = Promise.withResolvers<void>()
    let calls = 0
    vi.spyOn(gitRunner, 'gitExecFileAsync').mockImplementation(async (args, options) => {
      if (args[0] === 'remote' && args[1] === 'get-url') {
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
  })

  it('keeps signed remote caches valid past 10m without respawning and invalidates immediately on global insteadOf edit', async () => {
    const repoPath = await createRepo()
    const globalConfig = join(repoPath, '..', 'global.gitconfig')
    await writeFile(globalConfig, '')
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig)
    git(repoPath, ['remote', 'add', 'origin', 'https://example.invalid/stablyai/orca.git'])
    // Settle past the 2s racy-write hash window before the initial signed read.
    vi.setSystemTime(Math.max(Date.now(), vi.getRealSystemTime()) + 5_000)

    const spawns = spyRemoteSpawns()
    await expect(readRemoteUrl({ repoPath }, 'origin')).resolves.toBe(
      'https://example.invalid/stablyai/orca.git\n'
    )
    await expect(listCachedRemoteNames(repoPath, null)).resolves.toEqual(['origin'])
    await expect(readCachedRemoteVerbose(repoPath)).resolves.toContain(
      'origin\thttps://example.invalid/stablyai/orca.git (fetch)'
    )
    expect(spawns.getUrlCount()).toBe(1)
    expect(spawns.remoteNameCount()).toBe(1)
    expect(spawns.remoteVerboseCount()).toBe(1)

    // Advancing past 10 minutes with unchanged config revalidates by stat with zero respawns.
    vi.setSystemTime(Date.now() + 11 * 60_000)
    await expect(readRemoteUrl({ repoPath: alternatePath(repoPath) }, 'origin')).resolves.toBe(
      'https://example.invalid/stablyai/orca.git\n'
    )
    await expect(listCachedRemoteNames(alternatePath(repoPath), null)).resolves.toEqual(['origin'])
    await expect(readCachedRemoteVerbose(alternatePath(repoPath))).resolves.toContain(
      'origin\thttps://example.invalid/stablyai/orca.git (fetch)'
    )
    expect(spawns.getUrlCount()).toBe(1)
    expect(spawns.remoteNameCount()).toBe(1)
    expect(spawns.remoteVerboseCount()).toBe(1)

    // Global insteadOf rewrite invalidates remoteUrlCache immediately.
    await writeFile(
      globalConfig,
      '[url "https://mirror.invalid/"]\n\tinsteadOf = https://example.invalid/\n'
    )
    await expect(readRemoteUrl({ repoPath }, 'origin')).resolves.toBe(
      'https://mirror.invalid/stablyai/orca.git\n'
    )
    expect(spawns.getUrlCount()).toBe(2)
  })
})
