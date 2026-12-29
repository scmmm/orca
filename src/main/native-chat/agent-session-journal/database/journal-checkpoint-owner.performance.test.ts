// Perf contract (#52026): when a live checkpoint worker took >5s in PASSIVE + F_FULLFSYNC on a multi-GB
// journal DB, JournalCheckpointOwner immediately re-enabled `wal_autocheckpoint = 1000` on the
// hot writer connection, pulling active commits into multi-second inline checkpoints.
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from '../../../sqlite/sync-database'
import { JOURNAL_IDLE_TRUNCATE_BYTES, JOURNAL_SIZE_LIMIT_BYTES } from './journal-database'
import { JournalCheckpointOwner } from './journal-checkpoint-owner'
import { journalWalWriterRelief } from './journal-wal-writer-relief'

const cleanup: (() => unknown)[] = []

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const step of cleanup.splice(0).toReversed()) {
    await step()
  }
})

it('keeps writer wal_autocheckpoint off during a slow off-thread flush and falls back only after the longer silence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-checkpoint-perf-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const filename = join(root, 'chat.db')
  const writer = new Database(filename)
  cleanup.push(() => writer.close())
  writer.exec(`PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE writes(id INTEGER PRIMARY KEY, body BLOB);`)

  const lastIds: number[] = []
  const slowWorker = Object.assign(new EventEmitter(), {
    postMessage: (message: { type: string; id?: number }) => {
      if (message.type === 'stop') {
        queueMicrotask(() => slowWorker.emit('exit', 0))
        return
      }
      if (typeof message.id === 'number') {
        lastIds.push(message.id)
      }
    },
    unref: () => {},
    terminate: async () => 0
  })

  const owner = new JournalCheckpointOwner(writer, filename, {
    factory: () => slowWorker,
    stallMs: 5_000,
    writerFallbackStallMs: 30_000
  })
  cleanup.push(() => owner.close())

  // Push past 1,000 frames so the checkpoint worker starts flushing.
  writer.prepare('INSERT INTO writes VALUES(?, zeroblob(1500000))').run(1)
  owner.afterCommit()
  expect(Number(writer.pragma('wal_autocheckpoint', { simple: true }))).toBe(10_000)

  // Before 30s fallback: writer stays at the 10,000-frame backstop instead of 1,000-frame inline checkpoints.
  vi.advanceTimersByTime(10_000)
  writer.prepare("INSERT INTO writes VALUES(?, 'mid-flush')").run(2)
  owner.afterCommit()
  expect(Number(writer.pragma('wal_autocheckpoint', { simple: true }))).toBe(10_000)

  // Past 30s unanswered silence: writer enables 1,000-frame inline fallback so WAL growth stays bounded.
  vi.advanceTimersByTime(25_000)
  writer.prepare("INSERT INTO writes VALUES(?, 'fallback')").run(3)
  owner.afterCommit()
  expect(Number(writer.pragma('wal_autocheckpoint', { simple: true }))).toBe(1000)

  // Once the worker answers, writer returns to the 10,000-frame backstop.
  slowWorker.emit('message', { type: 'checked', id: lastIds.at(-1) ?? 0, ran: true })
  expect(Number(writer.pragma('wal_autocheckpoint', { simple: true }))).toBe(10_000)
})

// #65969 / #54579: multi-dozen-MB WAL files below the 128 MiB emergency limit must truncate to 0
// once idle with log === checkpointed, without truncating inline on commits or blocking on readers.
it('truncates a >16 MiB WAL only when idle, fully checkpointed, and unpinned by readers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'journal-idle-truncate-perf-'))
  cleanup.push(() => rmSync(root, { recursive: true }))
  const filename = join(root, 'chat.db')
  const writer = new Database(filename)
  cleanup.push(() => writer.close())
  writer.exec(`PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    PRAGMA journal_size_limit=${JOURNAL_SIZE_LIMIT_BYTES};
    CREATE TABLE writes(id INTEGER PRIMARY KEY, body BLOB);`)

  const checkpointer = new Database(filename)
  cleanup.push(() => checkpointer.close())
  const passiveWorker = Object.assign(new EventEmitter(), {
    postMessage: (message: { type: string; id?: number }) => {
      if (message.type === 'stop') {
        queueMicrotask(() => passiveWorker.emit('exit', 0))
        return
      }
      checkpointer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
      passiveWorker.emit('message', { type: 'checked', id: message.id, ran: true })
    },
    unref: () => {},
    terminate: async () => 0
  })

  const owner = new JournalCheckpointOwner(writer, filename, {
    factory: () => {
      queueMicrotask(() => {
        checkpointer.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
        passiveWorker.emit('message', { type: 'checked', id: 0, ran: true })
      })
      return passiveWorker
    },
    relief: journalWalWriterRelief(writer, filename),
    idleTeardownMs: 10_000
  })
  cleanup.push(() => owner.close())

  // Write 18 MiB (>16 MiB idle threshold, <128 MiB active limit) and pin a WAL read-mark before PASSIVE runs.
  writer.prepare('INSERT INTO writes VALUES(?, zeroblob(?))').run(1, 18 * 1024 * 1024)
  const reader = new Database(filename, { readonly: true })
  let readerOpen = true
  cleanup.push(() => {
    if (readerOpen) {
      reader.exec('COMMIT')
    }
    reader.close()
  })
  reader.exec('BEGIN; SELECT COUNT(*) FROM writes;')

  owner.afterCommit()
  await Promise.resolve()
  expect(statSync(`${filename}-wal`).size).toBeGreaterThan(JOURNAL_IDLE_TRUNCATE_BYTES)

  // At 10s idle while reader pins the WAL read-mark: non-blocking TRUNCATE returns immediately without truncating.
  vi.advanceTimersByTime(10_000)
  expect(statSync(`${filename}-wal`).size).toBeGreaterThan(JOURNAL_IDLE_TRUNCATE_BYTES)

  // Once the reader ends its snapshot, the next idle backoff tick truncates the WAL to 0 bytes.
  reader.exec('COMMIT')
  readerOpen = false
  vi.advanceTimersByTime(20_000)
  expect(statSync(`${filename}-wal`).size).toBe(0)
})
