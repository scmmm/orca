import { join } from 'node:path'
import { errnoCodeOrUnknown } from '../../../shared/errors/errno-code'
import { wslGatedReaddir } from '../../native-chat/transcript-filesystem/wsl-transcript-fs-access'
import { WslTranscriptFsError } from '../../native-chat/transcript-filesystem/wsl-transcript-fs-error'
import { throwIfAiVaultScanCancelled } from '../scan-lifecycle/ai-vault-scan-cancellation'

/** A missing file or folder is absence, not a refusal; WSL gate errors are always refusals. */
export function isMissingTranscriptPathError(error: unknown): boolean {
  const code = error instanceof WslTranscriptFsError ? undefined : errnoCodeOrUnknown(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** A child bucket this user cannot read (e.g. left by `sudo`) cannot hold a transcript they can resume. */
export function isAbsentForUserError(error: unknown): boolean {
  const code = error instanceof WslTranscriptFsError ? undefined : errnoCodeOrUnknown(error)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM'
}

type WslDirSnap =
  | { listed: true; names: ReadonlySet<string>; dirs: ReadonlySet<string> }
  | { listed: false; missing: boolean; message: string; refusal?: WslTranscriptFsError }
export type WslHomePresence = (path: string) => WslDirSnap | undefined
const ABSENT_WSL_DIR: WslDirSnap = { listed: false, missing: true, message: 'ENOENT' }

/** Probe each WSL home once per pass so absent agent roots skip 9P discovery and health re-probes. */
export async function probeWslHomePresence(homes: readonly string[], signal?: AbortSignal) {
  const probed = new Map<string, WslDirSnap>()
  const probeDir = (dir: string): Promise<Set<string> | null> =>
    wslGatedReaddir(dir, 'scan', signal).then(
      (entries) => {
        const dirs = new Set(entries.filter((e) => !e.isFile()).map((e) => e.name))
        probed.set(dir, { listed: true, names: new Set(entries.map((e) => e.name)), dirs })
        return dirs
      },
      (err: unknown) => {
        throwIfAiVaultScanCancelled(signal)
        if (err instanceof WslTranscriptFsError) {
          probed.set(dir, { listed: false, missing: false, message: err.message, refusal: err })
        } else if (isMissingTranscriptPathError(err)) {
          probed.set(dir, ABSENT_WSL_DIR)
        }
        return null
      }
    )
  await Promise.all(
    homes.map(async (raw) => {
      const home = raw.replace(/[\\/]+$/, '')
      if ((await probeDir(home))?.has('.local')) {
        await probeDir(join(home, '.local', 'share'))
      }
    })
  )
  return (rawPath: string): WslDirSnap | undefined => {
    const path = rawPath.replace(/[\\/]+$/, '')
    for (const [base, snap] of probed) {
      if (path === base) {
        return snap
      }
      const tail = base && path.startsWith(base) ? path.slice(base.length) : ''
      const seg = /^[/\\]([^/\\]+)/.exec(tail)?.[1]
      if (seg && (!snap.listed || !snap.dirs.has(seg))) {
        return snap.listed ? ABSENT_WSL_DIR : snap
      }
    }
    return undefined
  }
}
