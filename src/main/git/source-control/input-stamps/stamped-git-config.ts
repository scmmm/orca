import * as path from 'node:path'
import { normalizeRuntimePathForComparison } from '#shared/file-access/cross-platform-path'
import { stripWin32LongPathPrefix } from '#shared/file-access/windows-path-access'
import type { GitConfigSnapshot } from '#shared/git/commands/git-config-snapshot-runner'
import type { DerivedGitRemotes } from '#shared/git/remotes/git-review-branch-source'
import { BoundedMap } from '../../../../shared/collections/bounded-map'
import { InFlightPromiseDedupe } from '../../../../shared/concurrency/in-flight-promise-dedupe'
import { wslDistroForCommand } from '../../../../shared/file-access/wsl-paths'
import {
  gitConfigEnvSignatureKey,
  hasUnsignableGitConfigEnv
} from '../../../github/repositories/local-git-config-signature-files'
import {
  gitReadOptionsForWorktree,
  type GitRuntimeOptions
} from '../../command-runner/git-runtime-options'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { routeLocalGitOptions } from '../../command-runner/host-routing/local-git-runtime-route'
import { readStampWithinDeadline, type StampProbes } from './deadline-bounded-stamp'
import { recordDiscoveredSystemConfigFiles } from './discovered-system-git-config'
import {
  readConfigFileStampEntry,
  readConfigFilesStamp,
  resetStampedGitConfigFileProbes,
  resolveHasRepoConfigOrigin,
  resolveKnownSystemConfigCandidates,
  verifyConfigFilesStamp,
  type ConfigFilesStamp
} from './stamped-git-config-files-stamp'
import {
  buildConfigCandidates,
  buildStampedGitConfig,
  configFileKey,
  dedupeConfigFiles,
  hasRelativeConfigEnvOverride,
  isWithinDirectory,
  parseStampedGitConfigList,
  repoConfigCacheKey,
  resolveConfigLocations,
  waitBounded,
  type ConfigLocations,
  type StampedGitConfigKey
} from './stamped-git-config-parser'

export type { StampedGitConfigKey }

/** Effective Git config of a worktree whose config inputs the host can stamp. */
export type StampedGitConfig = ReturnType<typeof buildStampedGitConfig>

type CachedConfig = {
  config: StampedGitConfig
  /** Null when the read could not prove its files unchanged; the entry then only seeds the next stamp. */
  stamp: ConfigFilesStamp | null
  gitDir: string
  commonDir: string
  envSignature: string
  atMs: number
  readSeq: number
}

type SharedRepoConfig = {
  values: ReadonlyMap<StampedGitConfigKey, string>
  diffTextconvDrivers: ReadonlySet<string>
  hasBlameIgnoreRevsFile: boolean
  hasSubmodules: boolean
  reviewConfig: GitConfigSnapshot
  remotes: DerivedGitRemotes
  hasLegacyRemotesDir: boolean
  canDeriveRemotes: boolean
  sharedFiles: readonly string[]
  stamp: ConfigFilesStamp
  atMs: number
}

// System config created after a read has no known path to stamp; bound how long that can go unseen.
const STAMPED_GIT_CONFIG_MAX_AGE_MS = 5 * 60_000
const SHARED_REPO_READ_WAIT_MS = 2_000
const cachedConfigs = new BoundedMap<string, CachedConfig>({ maxEntries: 4096 })
const cachedRepoConfigs = new BoundedMap<string, SharedRepoConfig>({ maxEntries: 1024 })
const configReads = new InFlightPromiseDedupe<StampedGitConfig | null>()
const sharedRepoReads = new Map<string, Promise<unknown>>()
const configLocationProbes: StampProbes<ConfigLocations> = new Map()

let nextConfigReadSeq = 0

/** @internal - exposed for tests only */
export function _resetStampedGitConfigCacheForTests(): void {
  cachedConfigs.clear()
  cachedRepoConfigs.clear()
  sharedRepoReads.clear()
  configLocationProbes.clear()
  resetStampedGitConfigFileProbes()
}

function normalizeWorktreeKey(worktreePath: string): string {
  return normalizeRuntimePathForComparison(stripWin32LongPathPrefix(worktreePath))
}

function isUncWorktreePath(worktreePath: string): boolean {
  const stripped = stripWin32LongPathPrefix(worktreePath)
  return stripped.startsWith('\\\\') || stripped.startsWith('//')
}

function currentStampedConfigEnvSignature(): string {
  return `${gitConfigEnvSignatureKey()}\0${process.env.GIT_CONFIG_COUNT ?? ''}\0${process.env.GIT_CONFIG_PARAMETERS ?? ''}`
}

function readConfigLocations(
  worktreeKey: string,
  worktreePath: string,
  options: GitRuntimeOptions
): Promise<ConfigLocations | null> {
  const probeKey = JSON.stringify([
    worktreeKey,
    options.wslDistro ?? '',
    process.env.GIT_DIR ?? '',
    process.env.GIT_COMMON_DIR ?? ''
  ])
  return readStampWithinDeadline(configLocationProbes, probeKey, () =>
    resolveConfigLocations(worktreePath, options)
  )
}

/** True where Node cannot stamp what Git reads: WSL Git uses the distro's files, and UNC shares have untrusted mtimes. */
function isUnstampableWorktree(worktreePath: string, options: GitRuntimeOptions): boolean {
  if (isUncWorktreePath(worktreePath)) {
    return true
  }
  const routed = routeLocalGitOptions({
    cwd: worktreePath,
    ...(options.wslDistro ? { wslDistro: options.wslDistro } : {})
  })
  return Boolean(routed.wslDistro || wslDistroForCommand(worktreePath))
}

/** Passive stat-only verification that a previously read `StampedGitConfig` is still current (`0` Git spawns). */
export async function isStampedGitConfigCurrent(
  worktreePath: string,
  options: GitRuntimeOptions,
  expected: StampedGitConfig
): Promise<boolean> {
  if (isUnstampableWorktree(worktreePath, options) || hasUnsignableGitConfigEnv()) {
    return false
  }
  const key = normalizeWorktreeKey(worktreePath)
  const cached = cachedConfigs.get(key)
  if (
    !cached?.stamp ||
    cached.config !== expected ||
    cached.envSignature !== currentStampedConfigEnvSignature()
  ) {
    return false
  }
  const [locations, unchangedFiles] = await Promise.all([
    readConfigLocations(key, worktreePath, options),
    verifyConfigFilesStamp(key, cached.stamp)
  ])
  return Boolean(
    locations &&
    unchangedFiles &&
    configFileKey(locations.gitDir) === configFileKey(cached.gitDir) &&
    configFileKey(locations.commonDir) === configFileKey(cached.commonDir)
  )
}

/** Read config once and reuse it while every stamped input is unchanged, so polls spawn nothing; null when unstampable. */
export async function readStampedGitConfig(
  worktreePath: string,
  options: GitRuntimeOptions,
  readOptions: { revalidateAgedByStat?: boolean } = {}
): Promise<StampedGitConfig | null> {
  if (isUnstampableWorktree(worktreePath, options)) {
    return null
  }
  const key = normalizeWorktreeKey(worktreePath)
  const envSignature = currentStampedConfigEnvSignature()
  const cached = cachedConfigs.get(key)
  if (
    cached?.stamp &&
    cached.envSignature === envSignature &&
    !hasUnsignableGitConfigEnv() &&
    (readOptions.revalidateAgedByStat ||
      performance.now() - cached.atMs < STAMPED_GIT_CONFIG_MAX_AGE_MS)
  ) {
    const [locations, unchangedFiles] = await Promise.all([
      readConfigLocations(key, worktreePath, options),
      verifyConfigFilesStamp(key, cached.stamp)
    ])
    if (!locations) {
      return null
    }
    const unchanged =
      unchangedFiles &&
      configFileKey(locations.gitDir) === configFileKey(cached.gitDir) &&
      configFileKey(locations.commonDir) === configFileKey(cached.commonDir)
    if (unchanged) {
      return cached.config
    }
  }
  const locations = await readConfigLocations(key, worktreePath, options)
  if (!locations) {
    return null
  }
  const systemCandidates = await resolveKnownSystemConfigCandidates()
  const candidates = buildConfigCandidates(
    locations.hostWorktreePath,
    locations.gitDir,
    locations.commonDir,
    systemCandidates
  )
  const stampedFiles = dedupeConfigFiles([...candidates, ...(cached?.config.files ?? [])])
  const stampBefore = await readConfigFilesStamp(key, stampedFiles, locations.commonDir)
  if (!stampBefore) {
    return null
  }
  // Shared by concurrent pollers at the same pre-read stamp; callers arriving after a config edit start a fresh read.
  const { signal: _signal, ...sharedOptions } = options
  const inFlightKey = `${key}\0${envSignature}\0${stampBefore.inFlightSignature}`
  return configReads.run(inFlightKey, () =>
    readConfig(
      key,
      worktreePath,
      sharedOptions,
      locations,
      candidates,
      stampedFiles,
      stampBefore,
      envSignature,
      Boolean(readOptions.revalidateAgedByStat)
    )
  )
}

async function tryReuseSharedRepoConfig(
  worktreeKey: string,
  locations: ConfigLocations,
  repoKey: string,
  worktreeConfigPath: string,
  envSignature: string,
  revalidateAgedByStat: boolean
): Promise<StampedGitConfig | null> {
  const shared = cachedRepoConfigs.get(repoKey)
  if (
    !shared ||
    hasUnsignableGitConfigEnv() ||
    (!revalidateAgedByStat && performance.now() - shared.atMs >= STAMPED_GIT_CONFIG_MAX_AGE_MS)
  ) {
    return null
  }
  const files = dedupeConfigFiles([...shared.sharedFiles, worktreeConfigPath])
  // Capture fullStamp before revalidating sharedStamp so a deletion during reuse cannot pin stale values.
  const fullStamp = await readConfigFilesStamp(worktreeKey, files, locations.commonDir)
  if (!fullStamp) {
    return null
  }
  const [worktreeConfigEntry, sharedUnchanged] = await Promise.all([
    readConfigFileStampEntry(worktreeConfigPath).catch(() => null),
    verifyConfigFilesStamp(locations.commonDir, shared.stamp)
  ])
  if (!worktreeConfigEntry || worktreeConfigEntry.entry.kind !== 'missing' || !sharedUnchanged) {
    return null
  }
  const config = buildStampedGitConfig(shared, files, locations)
  const existingSeq = cachedConfigs.get(worktreeKey)?.readSeq ?? 0
  cachedConfigs.set(worktreeKey, {
    config,
    stamp: fullStamp.provable ? fullStamp : null,
    gitDir: locations.gitDir,
    commonDir: locations.commonDir,
    envSignature,
    atMs: shared.atMs,
    readSeq: ++nextConfigReadSeq > existingSeq ? nextConfigReadSeq : existingSeq + 1
  })
  return config
}

async function readConfig(
  worktreeKey: string,
  worktreePath: string,
  options: GitRuntimeOptions,
  locations: ConfigLocations,
  candidates: readonly string[],
  stampedFiles: readonly string[],
  stampBefore: ConfigFilesStamp,
  envSignature: string,
  revalidateAgedByStat: boolean
): Promise<StampedGitConfig | null> {
  const worktreeConfigPath = path.join(locations.gitDir, 'config.worktree')
  const allowRepoSharing = !hasRelativeConfigEnvOverride() && !hasUnsignableGitConfigEnv()
  const repoKey = repoConfigCacheKey(locations.commonDir)
  if (allowRepoSharing) {
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      const reused = cachedRepoConfigs.has(repoKey)
        ? await tryReuseSharedRepoConfig(
            worktreeKey,
            locations,
            repoKey,
            worktreeConfigPath,
            envSignature,
            revalidateAgedByStat
          )
        : null
      if (reused) {
        return reused
      }
      const inFlightRepoRead = attempt < 2 ? sharedRepoReads.get(repoKey) : undefined
      if (!inFlightRepoRead) {
        break
      }
      await waitBounded(inFlightRepoRead, SHARED_REPO_READ_WAIT_MS)
    }
  }
  const readPromise = readUncachedConfig(
    worktreeKey,
    worktreePath,
    options,
    locations,
    candidates,
    stampedFiles,
    stampBefore,
    envSignature,
    repoKey,
    worktreeConfigPath,
    allowRepoSharing
  )
  if (allowRepoSharing && !sharedRepoReads.has(repoKey)) {
    sharedRepoReads.set(repoKey, readPromise)
    void readPromise.finally(() => {
      if (sharedRepoReads.get(repoKey) === readPromise) {
        sharedRepoReads.delete(repoKey)
      }
    })
  }
  return readPromise
}

async function readUncachedConfig(
  worktreeKey: string,
  worktreePath: string,
  options: GitRuntimeOptions,
  locations: ConfigLocations,
  candidates: readonly string[],
  stampedFiles: readonly string[],
  stampBefore: ConfigFilesStamp,
  envSignature: string,
  repoKey: string,
  worktreeConfigPath: string,
  allowRepoSharing: boolean
): Promise<StampedGitConfig | null> {
  const readSeq = ++nextConfigReadSeq
  const worktreeConfigKey = configFileKey(worktreeConfigPath)
  const sharedStampedFiles = stampedFiles.filter(
    (file) => configFileKey(file) !== worktreeConfigKey
  )
  const sharedStampBefore = allowRepoSharing
    ? await readConfigFilesStamp(locations.commonDir, sharedStampedFiles, locations.commonDir)
    : null
  let stdout: string
  try {
    stdout = (
      await gitExecFileAsync(
        ['config', '--list', '--show-origin', '-z'],
        gitReadOptionsForWorktree(worktreePath, options)
      )
    ).stdout
  } catch {
    return null
  }
  const parsed = parseStampedGitConfigList(stdout, locations)
  const {
    values,
    diffTextconvDrivers,
    hasBlameIgnoreRevsFile,
    hasSubmodules,
    reviewConfig,
    hasInvalidRemoteConfig,
    inputFiles,
    originFiles,
    conditionalIncludeTargets,
    hasConditionalInclude,
    hasNonFileOrigin
  } = parsed
  recordDiscoveredSystemConfigFiles(candidates, originFiles, conditionalIncludeTargets, locations)
  const [hasRepoConfigOrigin, preStampedUnchanged] = await Promise.all([
    resolveHasRepoConfigOrigin(parsed.hasRepoConfigOrigin, originFiles, locations.commonDir),
    verifyConfigFilesStamp(worktreeKey, stampBefore)
  ])
  const files = dedupeConfigFiles([...stampedFiles, ...inputFiles])
  let finalStamp: ConfigFilesStamp | null = preStampedUnchanged ? stampBefore : null
  if (finalStamp && files.length > stampedFiles.length) {
    const extraFiles = files.slice(stampedFiles.length)
    const extraStamp = await readConfigFilesStamp(worktreeKey, extraFiles, locations.commonDir)
    const extraAlreadySettled =
      extraStamp !== null &&
      extraStamp.provable &&
      Array.from(extraStamp.entries.values()).every(
        (entry) => entry.kind !== 'file' || entry.contentHash === undefined
      )
    if (extraAlreadySettled && extraStamp) {
      const mergedEntries = new Map(stampBefore.entries)
      for (const [extraFile, extraEntry] of extraStamp.entries) {
        mergedEntries.set(extraFile, extraEntry)
      }
      finalStamp = {
        files,
        entries: mergedEntries,
        inFlightSignature: `${stampBefore.inFlightSignature}\0\0${extraStamp.inFlightSignature}`,
        provable: stampBefore.provable && extraStamp.provable,
        hasLegacyRemotesDir: stampBefore.hasLegacyRemotesDir || extraStamp.hasLegacyRemotesDir
      }
    } else {
      finalStamp = null
    }
  }
  const hasLegacyRemotesDir = finalStamp?.hasLegacyRemotesDir ?? stampBefore.hasLegacyRemotesDir
  const canDeriveRemotes = !hasLegacyRemotesDir && hasRepoConfigOrigin && !hasInvalidRemoteConfig
  const config = buildStampedGitConfig(
    {
      values,
      diffTextconvDrivers,
      hasBlameIgnoreRevsFile,
      hasSubmodules,
      reviewConfig,
      hasLegacyRemotesDir,
      canDeriveRemotes
    },
    files,
    locations
  )
  const provable =
    preStampedUnchanged &&
    finalStamp !== null &&
    finalStamp.provable &&
    !hasNonFileOrigin &&
    !hasUnsignableGitConfigEnv()
  const atMs = performance.now()
  const currentCached = cachedConfigs.get(worktreeKey)
  if (preStampedUnchanged && (!currentCached || currentCached.readSeq < readSeq)) {
    cachedConfigs.set(worktreeKey, {
      config,
      stamp: provable ? finalStamp : null,
      gitDir: locations.gitDir,
      commonDir: locations.commonDir,
      envSignature,
      atMs,
      readSeq
    })
  } else if (!currentCached) {
    // Seed newly discovered files for the next read without caching a torn stamp.
    cachedConfigs.set(worktreeKey, {
      config,
      stamp: null,
      gitDir: locations.gitDir,
      commonDir: locations.commonDir,
      envSignature,
      atMs,
      readSeq
    })
  }
  const worktreeConfigEntry = stampBefore.entries.get(worktreeConfigPath)
  const worktreeConfigMissing = worktreeConfigEntry?.kind === 'missing'
  const hasWorktreeConfigOrigin = Array.from(originFiles).some(
    (originFile) => configFileKey(originFile) === worktreeConfigKey
  )
  const hasWorktreeScopedInput =
    hasWorktreeConfigOrigin ||
    (configFileKey(locations.gitDir) !== configFileKey(locations.commonDir) &&
      inputFiles.some((file) => isWithinDirectory(file, locations.gitDir)))
  if (
    allowRepoSharing &&
    provable &&
    files.length === stampedFiles.length &&
    worktreeConfigMissing &&
    !hasConditionalInclude &&
    !hasNonFileOrigin &&
    !hasWorktreeScopedInput &&
    sharedStampBefore !== null &&
    sharedStampBefore.provable
  ) {
    cachedRepoConfigs.set(repoKey, {
      values,
      diffTextconvDrivers,
      hasBlameIgnoreRevsFile,
      hasSubmodules,
      reviewConfig,
      remotes: config.remotes,
      hasLegacyRemotesDir,
      canDeriveRemotes,
      sharedFiles: sharedStampedFiles,
      stamp: sharedStampBefore,
      atMs
    })
  }
  return config
}
