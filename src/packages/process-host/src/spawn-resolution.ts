import type { SpawnOptions as NodeSpawnOptions } from 'node:child_process'
import { buildWindowsCmdShimCommandLine, isCmdInterpretedProgram } from './windows-command-line'
import {
  resolveWindowsCmdShim,
  resolveWindowsCmdShimAsync,
  type WindowsCmdShimResolution
} from './windows-cmd-shim-resolution'
import {
  nativeExecutableResolver,
  type NativeExecutableSelection
} from './native-executable-resolution'
import {
  isBareWindowsExecutable,
  resolveWindowsPathExecutable,
  resolveWindowsPathExecutableAsync
} from './windows-path-executable'
import { windowsComSpec } from './windows-system-binary'
import type { ProcessSpec } from './process-spec'
import { assertWslDistroAllowed } from './wsl-distro-allowlist'
import { assertWslNotLatchedAbsent } from './wsl-not-installed-latch'

export type ResolvedSpawn = {
  file: string
  args: readonly string[]
  options: NodeSpawnOptions
}

export type { WindowsCmdShimResolution }

/** Host-independent for Windows tests; recognized shim I/O failures fall back to cmd.exe. */
export function resolveSpawn(
  spec: ProcessSpec,
  platform: NodeJS.Platform,
  resolvedShim?: WindowsCmdShimResolution | null
): ResolvedSpawn {
  const args = spec.args ?? []
  assertWslNotLatchedAbsent(spec.program)
  assertWslDistroAllowed(spec.program, args)
  const base: NodeSpawnOptions = {
    cwd: spec.cwd,
    env: spec.env,
    stdio: spec.stdio ?? ['pipe', 'pipe', 'pipe'],
    serialization: spec.serialization,
    // GUI-subsystem parents otherwise spawn visible consoles that steal foreground input.
    windowsHide: true,
    detached: spec.detached,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    // shell:true loses argument escaping and disables windowsHide.
    shell: false,
    ...(spec.terminationBarrier && platform !== 'win32' ? { detached: true } : {})
  }

  const program = resolveWindowsPathExecutable(spec.program, spec.env ?? process.env, platform)

  if (platform !== 'win32' || !isCmdInterpretedProgram(program)) {
    return { file: program, args, options: base }
  }

  // Direct shim resolution avoids cmd escaping, EDR obfuscation flags, and multiline-argument limits.
  const shim =
    resolvedShim === undefined
      ? resolveWindowsCmdShim(program, spec.env ?? process.env)
      : resolvedShim
  if (shim) {
    return {
      file: shim.program,
      args: [...shim.prefixArgs, ...args],
      options: {
        ...base,
        ...(shim.env ? { env: shim.env } : {}),
        // Node must quote argv normally after replacing the caller-owned cmd line.
        windowsVerbatimArguments: undefined
      }
    }
  }

  // Node rejects direct .cmd/.bat spawns; build the cmd line ourselves to preserve quoting and hiding.
  const comSpec = windowsComSpec(spec.env ?? process.env, process.env)
  return {
    file: comSpec,
    args: [buildWindowsCmdShimCommandLine(program, args)],
    options: { ...base, windowsVerbatimArguments: true }
  }
}

export type AsyncSpawnExecutable = {
  selection?: NativeExecutableSelection
  program?: string
  shim?: WindowsCmdShimResolution | null
}

/** Async pre-spawn PATH and Windows cmd-shim resolution so slow dirs block no other launches. */
export function resolveSpawnExecutableAsync(
  program: string,
  env?: NodeJS.ProcessEnv
): Promise<AsyncSpawnExecutable> | null {
  if (process.platform === 'win32') {
    const effectiveEnv = env ?? process.env
    if (isBareWindowsExecutable(program)) {
      return resolveWindowsPathExecutableAsync(program, effectiveEnv).then(
        async (resolved) =>
          isCmdInterpretedProgram(resolved)
            ? {
                program: resolved,
                shim: await resolveWindowsCmdShimAsync(resolved, effectiveEnv).catch(() => null)
              }
            : { program: resolved },
        () => ({})
      )
    }
    if (isCmdInterpretedProgram(program)) {
      return resolveWindowsCmdShimAsync(program, effectiveEnv).then(
        (shim) => ({ shim }),
        () => ({})
      )
    }
  }
  if (process.platform === 'darwin') {
    return nativeExecutableResolver.resolveAsync(program, env).then(
      (selection) => ({ selection }),
      () => ({})
    )
  }
  return null
}
