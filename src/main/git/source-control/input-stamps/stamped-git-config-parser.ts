import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import type { GitConfigSnapshot } from '#shared/git/commands/git-config-snapshot-runner'
import {
  deriveGitRemotesFromConfig,
  type DerivedGitRemotes
} from '#shared/git/remotes/git-review-branch-source'
import { iterateNulDelimitedFields } from '../../../../shared/git/commands/nul-delimited-fields'
import { resolveWorktreeHostPath } from '../../../../shared/git/metadata/git-metadata-path'
import { ownRetainedString } from '../../../../shared/text/own-retained-string'
import type { GitRuntimeOptions } from '../../command-runner/git-runtime-options'
import { resolveGitCommonDir, resolveGitDir } from '../resolve-git-dir'

// Only keys callers inspect are retained; heavy repos can carry tens of thousands of branch.* entries.
export type StampedGitConfigKey =
  | 'attr.tree'
  | 'core.attributesfile'
  | 'core.fsmonitor'
  | 'core.ignorecase'
  | 'fsmonitor.allowremote'
  | 'status.showuntrackedfiles'
  | 'core.untrackedcache'
  | 'feature.manyfiles'
  | 'mailmap.file'
  | 'mailmap.blob'
  | 'lfs.storage'

const RETAINED_CONFIG_KEYS: ReadonlyMap<string, StampedGitConfigKey> = new Map([
  ['attr.tree', 'attr.tree'],
  ['core.attributesfile', 'core.attributesfile'],
  ['core.fsmonitor', 'core.fsmonitor'],
  ['core.ignorecase', 'core.ignorecase'],
  ['fsmonitor.allowremote', 'fsmonitor.allowremote'],
  ['status.showuntrackedfiles', 'status.showuntrackedfiles'],
  ['core.untrackedcache', 'core.untrackedcache'],
  ['feature.manyfiles', 'feature.manyfiles'],
  ['mailmap.file', 'mailmap.file'],
  ['mailmap.blob', 'mailmap.blob'],
  ['lfs.storage', 'lfs.storage']
])

export type ParsedGitConfigList = {
  values: Map<StampedGitConfigKey, string>
  diffTextconvDrivers: Set<string>
  hasBlameIgnoreRevsFile: boolean
  hasSubmodules: boolean
  reviewConfig: GitConfigSnapshot
  hasRepoConfigOrigin: boolean
  hasInvalidRemoteConfig: boolean
  inputFiles: string[]
  originFiles: ReadonlySet<string>
  conditionalIncludeTargets: ReadonlySet<string>
  hasConditionalInclude: boolean
  hasNonFileOrigin: boolean
}

export type ConfigLocations = {
  hostWorktreePath: string
  gitDir: string
  commonDir: string
}

export function configFileKey(filePath: string): string {
  return process.platform === 'win32' ? path.normalize(filePath).toLowerCase() : filePath
}

export function dedupeConfigFiles(files: readonly string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const file of files) {
    const key = configFileKey(file)
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(file)
    }
  }
  return unique
}

/** Match Git's `git_env_bool("GIT_CONFIG_NOSYSTEM", 0)` semantics. */
export function isGitConfigNoSystemEnabled(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false
  }
  const normalized = raw.trim().toLowerCase()
  if (
    normalized === '' ||
    normalized === '0' ||
    normalized === 'false' ||
    normalized === 'no' ||
    normalized === 'off'
  ) {
    return false
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true
  }
  if (/^-?\d+$/.test(normalized)) {
    return Number(normalized) !== 0
  }
  // Treat unrecognized values conservatively so system configs stay signed.
  return false
}

export function hasRelativeConfigEnvOverride(): boolean {
  const globalOverride = process.env.GIT_CONFIG_GLOBAL
  const systemOverride = process.env.GIT_CONFIG_SYSTEM
  return (
    (Boolean(globalOverride) && !path.isAbsolute(globalOverride!)) ||
    (Boolean(systemOverride) && !path.isAbsolute(systemOverride!))
  )
}

const STRING_REMOTE_SUBKEYS = new Set(['url', 'pushurl', 'push', 'fetch', 'vcs'])
const RETAINED_BRANCH_SUBKEYS = new Set(['remote', 'pushremote', 'merge', 'base'])

function classifyReviewConfigKey(rawKey: string): 'boolean-or-string' | 'string' | null {
  if (rawKey === 'push.autosetupremote') {
    return 'boolean-or-string'
  }
  if (rawKey === 'remote.pushdefault' || rawKey === 'push.default') {
    return 'string'
  }
  if (
    rawKey.startsWith('url.') &&
    (rawKey.endsWith('.insteadof') || rawKey.endsWith('.pushinsteadof'))
  ) {
    return 'string'
  }
  if (rawKey.startsWith('remote.')) {
    const lastDot = rawKey.lastIndexOf('.')
    if (lastDot <= 'remote.'.length) {
      return null
    }
    const subkey = rawKey.slice(lastDot + 1)
    return STRING_REMOTE_SUBKEYS.has(subkey) ? 'string' : 'boolean-or-string'
  }
  if (rawKey.startsWith('branch.')) {
    const lastDot = rawKey.lastIndexOf('.')
    if (lastDot <= 'branch.'.length) {
      return null
    }
    return RETAINED_BRANCH_SUBKEYS.has(rawKey.slice(lastDot + 1)) ? 'string' : null
  }
  return null
}

/** Parse `--list --show-origin -z` (`<origin>\0<key>\n<value>\0`) into values and every file that feeds them. */
export function parseStampedGitConfigList(
  stdout: string,
  locations: { hostWorktreePath: string; gitDir: string; commonDir?: string }
): ParsedGitConfigList {
  const values = new Map<StampedGitConfigKey, string>()
  const diffTextconvDrivers = new Set<string>()
  const reviewConfig: GitConfigSnapshot = new Map()
  let hasBlameIgnoreRevsFile = false
  let hasSubmodules = false
  let hasInvalidRemoteConfig = false
  const inputFiles = new Map<string, string>()
  const originKeys = new Set<string>()
  const originFiles = new Set<string>()
  const conditionalIncludeTargets = new Set<string>()
  let hasConditionalInclude = false
  let hasNonFileOrigin = false
  const repoConfigKey = configFileKey(path.join(locations.commonDir ?? locations.gitDir, 'config'))
  let origin: string | null = null
  for (const field of iterateNulDelimitedFields(stdout)) {
    if (origin === null) {
      origin = field
      continue
    }
    // Repository files print relative to the worktree.
    const originFile = origin.startsWith('file:')
      ? path.resolve(locations.hostWorktreePath, origin.slice('file:'.length))
      : null
    if (!originFile) {
      hasNonFileOrigin = true
    }
    origin = null
    const newline = field.indexOf('\n')
    const rawKey = newline === -1 ? field : field.slice(0, newline)
    const implicitValue = rawKey === 'lfs.storage' ? '' : 'true'
    const rawValue = newline === -1 ? implicitValue : field.slice(newline + 1)
    if (rawKey === 'blame.ignorerevsfile' && rawValue !== '') {
      hasBlameIgnoreRevsFile = true
    }
    if (
      rawKey.startsWith('submodule.') &&
      (rawKey.endsWith('.url') || rawKey.endsWith('.active'))
    ) {
      hasSubmodules = true
    }
    if (rawKey.startsWith('includeif.')) {
      hasConditionalInclude = true
    }
    const reviewKind = classifyReviewConfigKey(rawKey)
    if (reviewKind !== null) {
      if (reviewKind === 'string' && newline === -1) {
        hasInvalidRemoteConfig = true
      } else {
        let existing = reviewConfig.get(rawKey)
        if (!existing) {
          existing = []
          reviewConfig.set(ownRetainedString(rawKey), existing)
        }
        existing.push(ownRetainedString(rawValue))
      }
    }
    const retainedKey = RETAINED_CONFIG_KEYS.get(rawKey)
    if (retainedKey !== undefined) {
      // Detach slices so cached config maps do not pin the full `git config --list -z` stdout.
      values.set(retainedKey, ownRetainedString(rawValue))
    } else if (
      rawKey.startsWith('diff.') &&
      rawKey.endsWith('.textconv') &&
      rawKey.length > 'diff..textconv'.length
    ) {
      // Subsection names are case-sensitive in Git; bare valueless keys are not valid textconv strings.
      const driver = ownRetainedString(rawKey.slice('diff.'.length, -'.textconv'.length))
      if (newline !== -1 && rawValue.trim() !== '') {
        diffTextconvDrivers.add(driver)
      } else {
        diffTextconvDrivers.delete(driver)
      }
    }
    // Every field repeats its origin; track origin files independently so include targets still record as origins.
    if (originFile) {
      const originKey = configFileKey(originFile)
      if (!originKeys.has(originKey)) {
        originKeys.add(originKey)
        const owned = ownRetainedString(originFile)
        originFiles.add(owned)
        if (!inputFiles.has(originKey)) {
          inputFiles.set(originKey, owned)
        }
      }
    }
    // Include targets may be empty or missing now and filled in later.
    const isConditionalIncludePath = rawKey.startsWith('includeif.') && rawKey.endsWith('.path')
    if (rawKey === 'include.path' || isConditionalIncludePath) {
      const target = ownRetainedString(
        resolveGitConfigPath(
          rawValue,
          originFile ? path.dirname(originFile) : locations.hostWorktreePath
        )
      )
      const targetKey = configFileKey(target)
      if (!inputFiles.has(targetKey)) {
        inputFiles.set(targetKey, target)
      }
      if (isConditionalIncludePath) {
        conditionalIncludeTargets.add(targetKey)
      }
    }
    // onbranch: conditions switch with the checked-out branch.
    if (rawKey.startsWith('includeif.') && rawKey.toLowerCase().includes('.onbranch:')) {
      const headPath = path.join(locations.gitDir, 'HEAD')
      const headKey = configFileKey(headPath)
      if (!inputFiles.has(headKey)) {
        inputFiles.set(headKey, headPath)
      }
    }
  }
  return {
    values,
    diffTextconvDrivers,
    hasBlameIgnoreRevsFile,
    hasSubmodules,
    reviewConfig,
    hasRepoConfigOrigin: originKeys.has(repoConfigKey),
    hasInvalidRemoteConfig,
    inputFiles: [...inputFiles.values()],
    originFiles,
    conditionalIncludeTargets,
    hasConditionalInclude,
    hasNonFileOrigin
  }
}

export function resolveGitConfigPath(value: string, baseDirectory: string): string {
  if (value.startsWith('~/')) {
    return path.join(gitHomeDirectories().home, value.slice(2))
  }
  return path.resolve(baseDirectory, value)
}

type StampedConfigValues = {
  /** Retained canonical keys; the last value wins, and a bare key reads as `true`. */
  values: ReadonlyMap<StampedGitConfigKey, string>
  /** Driver names defining a non-empty textconv command. */
  diffTextconvDrivers: ReadonlySet<string>
  /** Any non-empty ignore-revisions file value; Git interprets the complete multi-value list. */
  hasBlameIgnoreRevsFile: boolean
  /** Any submodule registered by `git submodule add`, `init` or a recursive clone. */
  hasSubmodules: boolean
  /** Compact retained remote, URL-rewrite, push, and branch review keys. */
  reviewConfig: GitConfigSnapshot
  /** Derived remote names and fetch/push URLs matching real Git semantics. */
  remotes?: DerivedGitRemotes
  /** True when legacy `.git/remotes` or `.git/branches` exists in `commonDir`. */
  hasLegacyRemotesDir: boolean
  /** True when `remotes` & `reviewConfig` reflect accepted repo config with no legacy/corrupt overrides. */
  canDeriveRemotes: boolean
}

export function buildStampedGitConfig(
  config: StampedConfigValues,
  files: readonly string[],
  locations: Pick<ConfigLocations, 'commonDir' | 'hostWorktreePath'>
): Omit<StampedConfigValues, 'remotes'> & {
  remotes: DerivedGitRemotes
  /** Config origins, include targets, and standard files that could be created. */
  files: readonly string[]
  /** info/attributes and the effective global attributes file. */
  attributeFiles: readonly string[]
} {
  const {
    values,
    diffTextconvDrivers,
    hasBlameIgnoreRevsFile,
    hasSubmodules,
    reviewConfig,
    hasLegacyRemotesDir,
    canDeriveRemotes
  } = config
  const remotes = config.remotes ?? deriveGitRemotesFromConfig(reviewConfig)
  return {
    values,
    diffTextconvDrivers,
    hasBlameIgnoreRevsFile,
    hasSubmodules,
    reviewConfig,
    remotes,
    hasLegacyRemotesDir,
    canDeriveRemotes,
    files,
    attributeFiles: [
      path.join(locations.commonDir, 'info', 'attributes'),
      globalAttributesFile(values.get('core.attributesfile'), locations.hostWorktreePath)
    ]
  }
}

export function isWithinDirectory(filePath: string, directory: string): boolean {
  const relative = path.relative(configFileKey(directory), configFileKey(filePath))
  return (
    relative === '' ||
    (!(relative === '..' || relative.startsWith(`..${path.sep}`)) && !path.isAbsolute(relative))
  )
}

export function repoConfigCacheKey(commonDir: string): string {
  return [
    configFileKey(commonDir),
    process.env.GIT_CONFIG_NOSYSTEM ?? '',
    process.env.GIT_CONFIG_SYSTEM ?? '',
    process.env.GIT_CONFIG_GLOBAL ?? ''
  ].join('\0')
}

export function globalAttributesFile(
  configured: string | undefined,
  hostWorktreePath: string
): string {
  if (configured) {
    return resolveGitConfigPath(configured, hostWorktreePath)
  }
  return path.join(gitHomeDirectories().xdgConfigHome, 'git', 'attributes')
}

/** Git's own HOME resolution, including Windows' HOMEDRIVE/HOMEPATH before USERPROFILE. */
export function gitHomeDirectories(): { home: string; xdgConfigHome: string } {
  const env = process.env
  const windowsHome =
    process.platform === 'win32' && env.HOMEDRIVE && env.HOMEPATH
      ? path.join(env.HOMEDRIVE, env.HOMEPATH)
      : undefined
  const home = env.HOME || windowsHome || homedir()
  return { home, xdgConfigHome: env.XDG_CONFIG_HOME || path.join(home, '.config') }
}

export function buildConfigCandidates(
  hostWorktreePath: string,
  gitDir: string,
  commonDir: string,
  discoveredSystemFiles: Iterable<string>
): string[] {
  const { home, xdgConfigHome } = gitHomeDirectories()
  const noSystem = isGitConfigNoSystemEnabled(process.env.GIT_CONFIG_NOSYSTEM)
  const windowsProgramDataConfig =
    !noSystem && process.platform === 'win32' && process.env.PROGRAMDATA
      ? [path.join(process.env.PROGRAMDATA, 'Git', 'config')]
      : []
  const systemCandidates = noSystem
    ? []
    : process.env.GIT_CONFIG_SYSTEM !== undefined
      ? process.env.GIT_CONFIG_SYSTEM
        ? [path.resolve(hostWorktreePath, process.env.GIT_CONFIG_SYSTEM)]
        : []
      : [...discoveredSystemFiles]
  return dedupeConfigFiles([
    path.join(commonDir, 'config'),
    path.join(gitDir, 'config.worktree'),
    path.join(commonDir, 'remotes'),
    path.join(commonDir, 'branches'),
    ...(process.env.GIT_CONFIG_GLOBAL !== undefined
      ? process.env.GIT_CONFIG_GLOBAL
        ? [path.resolve(hostWorktreePath, process.env.GIT_CONFIG_GLOBAL)]
        : []
      : [path.join(home, '.gitconfig'), path.join(xdgConfigHome, 'git', 'config')]),
    ...windowsProgramDataConfig,
    ...systemCandidates
  ])
}

export async function resolveConfigLocations(
  worktreePath: string,
  options: GitRuntimeOptions
): Promise<ConfigLocations | null> {
  const hostWorktreePath = resolveWorktreeHostPath(worktreePath, options)
  if (!hostWorktreePath) {
    return null
  }
  const gitDir = await resolveGitDir(hostWorktreePath, options)
  // A folder inside a repository has no gitdir of its own, so its repo config path is unknown.
  let commonDir: string
  try {
    await access(gitDir)
    commonDir = await resolveGitCommonDir(gitDir)
  } catch {
    return null
  }
  return {
    hostWorktreePath,
    gitDir,
    commonDir
  }
}

export function waitBounded(promise: Promise<unknown>, deadlineMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, deadlineMs)
    timer.unref?.()
    void promise.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      () => {
        clearTimeout(timer)
        resolve()
      }
    )
  })
}
