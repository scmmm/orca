import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import * as path from 'node:path'
import { mapWithConcurrency } from '#shared/concurrency/map-with-concurrency'
import { isDefinitiveAbsence } from '#shared/errors/definitive-filesystem-absence'
import {
  normalizeConfigPathKey,
  windowsGitSystemConfigPaths
} from '../../../github/repositories/local-git-config-signature-files'
import { readStampWithinDeadline, type StampProbes } from './deadline-bounded-stamp'
import { getDiscoveredSystemConfigFiles } from './discovered-system-git-config'
import { configFileKey, isGitConfigNoSystemEnabled } from './stamped-git-config-parser'
import { DIFF_STAMP_RACY_WRITE_MARGIN_MS } from './worktree-diff-stamp'

const MAX_RACY_CONFIG_HASH_BYTES = 64 * 1024

type ConfigFileStampEntry =
  | { kind: 'missing'; signature: string; provable: true }
  | {
      kind: 'dir'
      mtimeMs: number
      ctimeMs: number
      size: number
      ino: string
      signature: string
      provable: true
    }
  | {
      kind: 'file'
      mtimeMs: number
      ctimeMs: number
      size: number
      ino: string
      contentHash?: string
      signature: string
      provable: boolean
    }

/** Capture or revalidate a stamped config path; hashes small (<64KB) files within the 2s racy window and graduates them once settled. */
export async function readConfigFileStampEntry(
  configPath: string,
  previous?: ConfigFileStampEntry
): Promise<{ entry: ConfigFileStampEntry; changed: boolean }> {
  const pathKey = normalizeConfigPathKey(configPath)
  let fileStat
  try {
    fileStat = await stat(configPath)
  } catch (error) {
    if (isDefinitiveAbsence(error)) {
      const entry: ConfigFileStampEntry = {
        kind: 'missing',
        signature: `${pathKey}\0missing`,
        provable: true
      }
      return { entry, changed: previous !== undefined && previous.kind !== 'missing' }
    }
    throw error
  }
  const ino =
    typeof fileStat.ino === 'number' && Number.isFinite(fileStat.ino) && fileStat.ino !== 0
      ? String(fileStat.ino)
      : '-'
  if (!fileStat.isFile()) {
    const entry: ConfigFileStampEntry = {
      kind: 'dir',
      mtimeMs: fileStat.mtimeMs,
      ctimeMs: fileStat.ctimeMs,
      size: fileStat.size,
      ino,
      signature: `${pathKey}\0dir\0${fileStat.mtimeMs}\0${fileStat.ctimeMs}\0${fileStat.size}\0${ino}`,
      provable: true
    }
    const changed =
      previous !== undefined &&
      (previous.kind !== 'dir' ||
        previous.mtimeMs !== entry.mtimeMs ||
        previous.ctimeMs !== entry.ctimeMs ||
        previous.size !== entry.size ||
        previous.ino !== entry.ino)
    return { entry, changed }
  }
  const nowMs = Date.now()
  const newestMs = Math.max(fileStat.mtimeMs, fileStat.ctimeMs)
  const racy = nowMs - newestMs < DIFF_STAMP_RACY_WRITE_MARGIN_MS
  if (previous !== undefined) {
    if (
      previous.kind !== 'file' ||
      previous.mtimeMs !== fileStat.mtimeMs ||
      previous.ctimeMs !== fileStat.ctimeMs ||
      previous.size !== fileStat.size ||
      previous.ino !== ino
    ) {
      return { entry: previous, changed: true }
    }
    if (previous.contentHash === undefined) {
      return { entry: previous, changed: false }
    }
    try {
      const raw = await readFile(configPath)
      const hash = createHash('sha256').update(raw).digest('hex')
      if (hash !== previous.contentHash) {
        return { entry: previous, changed: true }
      }
      if (!racy) {
        delete previous.contentHash
      }
      return { entry: previous, changed: false }
    } catch (error) {
      if (isDefinitiveAbsence(error)) {
        return { entry: previous, changed: true }
      }
      throw error
    }
  }
  if (!racy) {
    return {
      entry: {
        kind: 'file',
        mtimeMs: fileStat.mtimeMs,
        ctimeMs: fileStat.ctimeMs,
        size: fileStat.size,
        ino,
        signature: `${pathKey}\0${fileStat.mtimeMs}\0${fileStat.ctimeMs}\0${fileStat.size}\0${ino}`,
        provable: true
      },
      changed: false
    }
  }
  if (fileStat.size > MAX_RACY_CONFIG_HASH_BYTES) {
    return {
      entry: {
        kind: 'file',
        mtimeMs: fileStat.mtimeMs,
        ctimeMs: fileStat.ctimeMs,
        size: fileStat.size,
        ino,
        signature: `${pathKey}\0${fileStat.mtimeMs}\0${fileStat.ctimeMs}\0${fileStat.size}\0${ino}`,
        provable: false
      },
      changed: false
    }
  }
  try {
    const raw = await readFile(configPath)
    const contentHash = createHash('sha256').update(raw).digest('hex')
    return {
      entry: {
        kind: 'file',
        mtimeMs: fileStat.mtimeMs,
        ctimeMs: fileStat.ctimeMs,
        size: fileStat.size,
        ino,
        contentHash,
        signature: `${pathKey}\0${fileStat.mtimeMs}\0${fileStat.ctimeMs}\0${fileStat.size}\0${ino}\0${contentHash}`,
        provable: true
      },
      changed: false
    }
  } catch (error) {
    if (isDefinitiveAbsence(error)) {
      return {
        entry: { kind: 'missing', signature: `${pathKey}\0missing`, provable: true },
        changed: false
      }
    }
    throw error
  }
}

export type ConfigFilesStamp = {
  files: readonly string[]
  entries: Map<string, ConfigFileStampEntry>
  inFlightSignature: string
  provable: boolean
  hasLegacyRemotesDir: boolean
}

const CONFIG_STAMP_CONCURRENCY = 16
const WIN32_SYSTEM_PATHS_TTL_MS = 30_000
const configStampProbes: StampProbes<ConfigFilesStamp> = new Map()
const configVerifyProbes: StampProbes<boolean> = new Map()

let win32SystemPathsLookup:
  | { pathEnv: string; expiresAt: number; pending: Promise<string[]> }
  | undefined

export function resetStampedGitConfigFileProbes(): void {
  configStampProbes.clear()
  configVerifyProbes.clear()
  win32SystemPathsLookup = undefined
}

export async function resolveKnownSystemConfigCandidates(): Promise<string[]> {
  const discovered = getDiscoveredSystemConfigFiles()
  if (
    process.platform !== 'win32' ||
    isGitConfigNoSystemEnabled(process.env.GIT_CONFIG_NOSYSTEM) ||
    process.env.GIT_CONFIG_SYSTEM !== undefined
  ) {
    return discovered
  }
  const pathEnv = process.env.PATH ?? ''
  const now = performance.now()
  if (
    !win32SystemPathsLookup ||
    win32SystemPathsLookup.pathEnv !== pathEnv ||
    now >= win32SystemPathsLookup.expiresAt
  ) {
    win32SystemPathsLookup = {
      pathEnv,
      expiresAt: now + WIN32_SYSTEM_PATHS_TTL_MS,
      pending: windowsGitSystemConfigPaths().then((paths) => paths ?? [])
    }
  }
  const winPaths = await win32SystemPathsLookup.pending
  return [...winPaths, ...discovered]
}

export function readConfigFilesStamp(
  scopeKey: string,
  files: readonly string[],
  commonDir: string
): Promise<ConfigFilesStamp | null> {
  return readStampWithinDeadline(configStampProbes, JSON.stringify([scopeKey, files]), async () => {
    try {
      const legacyKeys = new Set([
        configFileKey(path.join(commonDir, 'remotes')),
        configFileKey(path.join(commonDir, 'branches'))
      ])
      const results = await mapWithConcurrency(files, CONFIG_STAMP_CONCURRENCY, async (file) => ({
        file,
        ...(await readConfigFileStampEntry(file))
      }))
      const entries = new Map<string, ConfigFileStampEntry>()
      const signatures: string[] = []
      let provable = true
      let hasLegacyRemotesDir = false
      for (const { file, entry } of results) {
        entries.set(file, entry)
        signatures.push(entry.signature)
        if (!entry.provable) {
          provable = false
        }
        if (legacyKeys.has(configFileKey(file)) && entry.kind !== 'missing') {
          hasLegacyRemotesDir = true
        }
      }
      return {
        files,
        entries,
        inFlightSignature: signatures.join('\0\0'),
        provable,
        hasLegacyRemotesDir
      }
    } catch {
      return null
    }
  })
}

export async function verifyConfigFilesStamp(
  scopeKey: string,
  stamp: ConfigFilesStamp
): Promise<boolean> {
  const probeKey = JSON.stringify([scopeKey, 'verify', stamp.files, stamp.inFlightSignature])
  const matched = await readStampWithinDeadline(configVerifyProbes, probeKey, async () => {
    try {
      const checks = await mapWithConcurrency(
        stamp.files,
        CONFIG_STAMP_CONCURRENCY,
        async (file) => {
          const previous = stamp.entries.get(file)
          if (!previous) {
            return true
          }
          return (await readConfigFileStampEntry(file, previous)).changed
        }
      )
      return !checks.includes(true)
    } catch {
      return false
    }
  })
  return matched === true
}

export async function resolveHasRepoConfigOrigin(
  parsedHasRepoConfigOrigin: boolean,
  originFiles: ReadonlySet<string>,
  commonDir: string
): Promise<boolean> {
  if (parsedHasRepoConfigOrigin || originFiles.size === 0) {
    return parsedHasRepoConfigOrigin
  }
  const canonicalRepoConfig = await realpath(path.join(commonDir, 'config')).catch(() => null)
  if (!canonicalRepoConfig) {
    return false
  }
  const targetKey = configFileKey(canonicalRepoConfig)
  for (const originFile of originFiles) {
    const resolved = await realpath(originFile).catch(() => null)
    if (resolved && configFileKey(resolved) === targetKey) {
      return true
    }
  }
  return false
}
