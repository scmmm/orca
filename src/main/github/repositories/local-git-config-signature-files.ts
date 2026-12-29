import { createHash } from 'node:crypto'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { delimiter, dirname, join, normalize, win32 } from 'node:path'
import { resolveWindowsPathExecutableDetailedAsync } from '@orca/process-host/windows-path-executable'
import { windowsSystem32Binary } from '@orca/process-host/windows-system-binary'
import { BoundedMap } from '#shared/collections/bounded-map'
import { normalizeRuntimePathForComparison } from '#shared/file-access/cross-platform-path'
import { stripWin32LongPathPrefix } from '#shared/file-access/windows-path-access'
import { wslDistroForCommand } from '#shared/file-access/wsl-paths'
import { routeLocalGitOptions } from '../../git/command-runner/host-routing/local-git-runtime-route'
import { findEnclosingGitDir, hasRelocatingGitEnv } from '../../git/source-control/resolve-git-dir'
import {
  gitHomeDirectories,
  hasRelativeConfigEnvOverride,
  isGitConfigNoSystemEnabled
} from '../../git/source-control/input-stamps/stamped-git-config-parser'
import { getDiscoveredSystemConfigFiles } from '../../git/source-control/input-stamps/discovered-system-git-config'
import { DIFF_STAMP_RACY_WRITE_MARGIN_MS } from '../../git/source-control/input-stamps/worktree-diff-stamp'
import { isDefinitiveAbsence } from '../../../shared/errors/definitive-filesystem-absence'

const MAX_RACY_CONFIG_HASH_BYTES = 64 * 1024

export type ConfigFileStats = {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: string
  contentHash?: string
}

export type LocalGitConfigRoots = {
  headPath: string
  configPaths: readonly string[]
  envSignature: string
}

export function normalizeConfigPathKey(configPath: string): string {
  // Preserve case so Windows per-directory case-sensitive files (remote.conf vs REMOTE.conf) never collide.
  return process.platform === 'win32' ? normalize(configPath) : configPath
}

export async function windowsGitSystemConfigPaths(): Promise<string[] | null> {
  let lookup: { resolved: string | null; timedOut: boolean }
  try {
    lookup = await resolveWindowsPathExecutableDetailedAsync('git')
  } catch {
    return null
  }
  // Stay conservative on timeout: never sign system gitconfig from a lower-priority PATH entry.
  if (lookup.timedOut) {
    return null
  }
  const gitExe = lookup.resolved ?? windowsSystem32Binary('git')
  if (!win32.isAbsolute(gitExe)) {
    return null
  }
  const binDir = win32.dirname(gitExe)
  const parentDir = win32.dirname(binDir)
  const grandParentDir = win32.dirname(parentDir)
  return [
    win32.join(parentDir, 'etc', 'gitconfig'),
    win32.join(parentDir, 'mingw64', 'etc', 'gitconfig'),
    win32.join(grandParentDir, 'etc', 'gitconfig')
  ]
}

const POSIX_GIT_PATH_LOOKUP_TTL_MS = 30_000

type PosixGitPathLookup = { pathEnv: string; expiresAt: number; found: Promise<string | null> }

let posixGitPathLookup: PosixGitPathLookup | undefined

async function scanPathForGit(pathEnv: string): Promise<string | null> {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) {
      continue
    }
    const candidate = join(dir, 'git')
    try {
      await access(candidate)
      return candidate
    } catch {
      // Continue scanning PATH.
    }
  }
  return null
}

/**
 * First `git` on PATH. Why: warm ownership-cache hits sign protected config on every blob read, so the serial PATH walk
 * is remembered briefly; the remembered binary is still re-probed per call, leaving only a newly shadowing binary to the TTL.
 */
async function findPosixGitOnPath(): Promise<string | null> {
  const pathEnv = process.env.PATH ?? ''
  const now = Date.now()
  const remembered = posixGitPathLookup
  if (remembered && remembered.pathEnv === pathEnv && now < remembered.expiresAt) {
    const candidate = await remembered.found
    if (candidate === null) {
      return null
    }
    try {
      await access(candidate)
      return candidate
    } catch {
      // Remembered binary is gone: rescan below.
    }
  }
  const found = scanPathForGit(pathEnv)
  posixGitPathLookup = { pathEnv, expiresAt: now + POSIX_GIT_PATH_LOOKUP_TTL_MS, found }
  return found
}

async function resolvePosixGitSystemConfigPaths(): Promise<string[]> {
  const paths = new Set<string>([
    '/etc/gitconfig',
    '/usr/local/etc/gitconfig',
    '/opt/homebrew/etc/gitconfig',
    ...getDiscoveredSystemConfigFiles()
  ])
  if (process.platform === 'darwin') {
    paths.add('/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig')
    paths.add('/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig')
  }
  const candidate = await findPosixGitOnPath()
  if (candidate !== null) {
    // Resolved on every call so a retargeted symlink (package upgrade) moves the signed prefix immediately.
    const resolvedBin = await realpath(candidate).catch(() => candidate)
    const prefix = dirname(dirname(resolvedBin))
    paths.add(join(prefix, 'etc', 'gitconfig'))
    paths.add(join(prefix, 'share', 'git-core', 'gitconfig'))
  }
  return [...paths]
}

export function hasUnsignableGitConfigEnv(): boolean {
  if (hasRelocatingGitEnv() || hasRelativeConfigEnvOverride()) {
    return true
  }
  const count = process.env.GIT_CONFIG_COUNT
  if (count !== undefined && count !== '' && count !== '0') {
    return true
  }
  return Boolean(process.env.GIT_CONFIG_PARAMETERS)
}

export function gitConfigEnvSignatureKey(): string {
  const env = process.env
  return JSON.stringify([
    env.GIT_CONFIG_NOSYSTEM ?? null,
    env.GIT_CONFIG_SYSTEM ?? null,
    env.GIT_CONFIG_GLOBAL ?? null,
    env.HOME ?? null,
    env.XDG_CONFIG_HOME ?? null,
    env.USERPROFILE ?? null,
    env.HOMEDRIVE ?? null,
    env.HOMEPATH ?? null,
    env.PROGRAMDATA ?? null
  ])
}

type KnownRepoLocation = { gitDir: string; commonDir: string } | 'non-git'

const knownRepoLocations = new BoundedMap<string, KnownRepoLocation>({ maxEntries: 512 })

function repoLocationKey(repoPath: string): string {
  return normalizeRuntimePathForComparison(stripWin32LongPathPrefix(repoPath))
}

export function peekKnownRepoLocation(repoPath: string): KnownRepoLocation | undefined {
  return knownRepoLocations.get(repoLocationKey(repoPath))
}

function isEligibleHostPathForNonGitShortCircuit(repoPath: string): boolean {
  if (hasRelocatingGitEnv() || wslDistroForCommand(repoPath)) {
    return false
  }
  const stripped = stripWin32LongPathPrefix(repoPath)
  if (stripped.startsWith('\\\\') || stripped.startsWith('//')) {
    return false
  }
  const routeInput: { cwd: string; wslDistro?: string } = { cwd: repoPath }
  return !routeLocalGitOptions(routeInput).wslDistro
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    if (!(await stat(dirPath)).isDirectory()) {
      return false
    }
    await realpath(dirPath)
    return true
  } catch {
    return false
  }
}

/** Resolve repo-local config roots only (`commonDir/config` and `gitDir/config.worktree`). */
export async function resolveRepoLocalGitConfigRoots(
  repoPath: string
): Promise<{ headPath: string; configPaths: readonly string[] } | null> {
  const key = repoLocationKey(repoPath)
  const located = await findEnclosingGitDir(repoPath, {})
  if (!located) {
    if (
      isEligibleHostPathForNonGitShortCircuit(repoPath) &&
      (await isExistingDirectory(repoPath))
    ) {
      knownRepoLocations.set(key, 'non-git')
    } else {
      knownRepoLocations.delete(key)
    }
    return null
  }
  knownRepoLocations.set(key, { gitDir: located.gitDir, commonDir: located.commonDir })
  return {
    headPath: join(located.gitDir, 'HEAD'),
    configPaths: [join(located.commonDir, 'config'), join(located.gitDir, 'config.worktree')]
  }
}

/**
 * Resolve global/XDG/system config roots (declines signing for relative GIT_CONFIG_GLOBAL/SYSTEM overrides).
 * `knownLocation` lets a caller that just located the repository skip a second Git-dir discovery walk.
 */
export async function resolveGlobalAndSystemGitConfigRoots(
  repoPath: string,
  knownLocation?: { gitDir: string }
): Promise<LocalGitConfigRoots | null> {
  if (hasUnsignableGitConfigEnv()) {
    return null
  }
  const located = knownLocation ?? (await findEnclosingGitDir(repoPath, {}))
  if (!located) {
    return null
  }
  const { home, xdgConfigHome } = gitHomeDirectories()
  const globalPaths =
    process.env.GIT_CONFIG_GLOBAL !== undefined
      ? process.env.GIT_CONFIG_GLOBAL
        ? [process.env.GIT_CONFIG_GLOBAL]
        : []
      : [join(xdgConfigHome, 'git', 'config'), join(home, '.gitconfig')]

  const systemPaths: string[] = []
  if (!isGitConfigNoSystemEnabled(process.env.GIT_CONFIG_NOSYSTEM)) {
    if (process.platform === 'win32' && process.env.PROGRAMDATA) {
      // Git for Windows reads ProgramData\Git\config whenever system config is enabled, even with GIT_CONFIG_SYSTEM.
      systemPaths.push(join(process.env.PROGRAMDATA, 'Git', 'config'))
    }
    if (process.env.GIT_CONFIG_SYSTEM !== undefined) {
      if (process.env.GIT_CONFIG_SYSTEM) {
        systemPaths.push(process.env.GIT_CONFIG_SYSTEM)
      }
    } else if (process.platform === 'win32') {
      const winSystem = await windowsGitSystemConfigPaths()
      if (!winSystem) {
        return null
      }
      systemPaths.push(...winSystem, ...getDiscoveredSystemConfigFiles())
    } else {
      systemPaths.push(...(await resolvePosixGitSystemConfigPaths()))
    }
  }

  return {
    headPath: join(located.gitDir, 'HEAD'),
    configPaths: [...globalPaths, ...systemPaths],
    envSignature: gitConfigEnvSignatureKey()
  }
}

type RememberedRacyHash = { hash: string; verifiedSettled: boolean }

const rememberedRacyFileHashes = new BoundedMap<string, RememberedRacyHash>({ maxEntries: 256 })

/** Stat a config file with racy-write protection: recent writes hash small files and keep their signature stable past the 2s boundary. */
export async function readConfigFileSignatureEntry(configPath: string): Promise<{
  signature: string
  stats: ConfigFileStats | null
  contentText?: string
}> {
  const pathKey = normalizeConfigPathKey(configPath)
  let fileStat
  try {
    fileStat = await stat(configPath)
  } catch (error) {
    if (isDefinitiveAbsence(error)) {
      return { signature: `${pathKey}\0missing`, stats: null }
    }
    throw error
  }
  const ino =
    typeof fileStat.ino === 'number' && Number.isFinite(fileStat.ino) && fileStat.ino !== 0
      ? String(fileStat.ino)
      : '-'
  const statKey = `${pathKey}\0${fileStat.mtimeMs}\0${fileStat.ctimeMs}\0${fileStat.size}\0${ino}`
  const nowMs = Date.now()
  const newestMs = Math.max(fileStat.mtimeMs, fileStat.ctimeMs)
  const racy = nowMs - newestMs < DIFF_STAMP_RACY_WRITE_MARGIN_MS
  const remembered = rememberedRacyFileHashes.get(statKey)
  let contentHash: string | undefined
  let contentText: string | undefined
  if (racy || (remembered && !remembered.verifiedSettled)) {
    if (fileStat.size > MAX_RACY_CONFIG_HASH_BYTES) {
      throw new Error('Recent large config file cannot be proven unchanged')
    }
    try {
      const raw = await readFile(configPath)
      contentHash = createHash('sha256').update(raw).digest('hex')
      contentText = raw.toString('utf8')
      rememberedRacyFileHashes.set(statKey, { hash: contentHash, verifiedSettled: !racy })
    } catch (error) {
      if (isDefinitiveAbsence(error)) {
        return { signature: `${pathKey}\0missing`, stats: null }
      }
      throw error
    }
  } else if (remembered) {
    contentHash = remembered.hash
  }
  const stats: ConfigFileStats = {
    mtimeMs: fileStat.mtimeMs,
    ctimeMs: fileStat.ctimeMs,
    size: fileStat.size,
    ino,
    ...(contentHash ? { contentHash } : {})
  }
  const signature = contentHash ? `${statKey}\0${contentHash}` : statKey
  return { signature, stats, ...(contentText !== undefined ? { contentText } : {}) }
}

/** True iff `repoPath` is an existing host directory with no enclosing Git repository up to the filesystem root. */
export async function isConfirmedNonGitHostDirectory(repoPath: string): Promise<boolean> {
  if (
    !isEligibleHostPathForNonGitShortCircuit(repoPath) ||
    !(await isExistingDirectory(repoPath))
  ) {
    return false
  }
  const isNonGit = (await findEnclosingGitDir(repoPath, {})) === null
  if (isNonGit) {
    knownRepoLocations.set(repoLocationKey(repoPath), 'non-git')
  }
  return isNonGit
}
