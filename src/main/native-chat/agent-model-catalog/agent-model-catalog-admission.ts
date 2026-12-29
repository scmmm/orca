import { PrioritySemaphore } from '#shared/concurrency/priority-semaphore'

type AccountAdmission = { slots: PrioritySemaphore; references: number }
type Priority = Parameters<PrioritySemaphore['acquire']>[0]
export type AgentModelCatalogListingAdmission = Pick<PrioritySemaphore, 'acquire'>
export const AGENT_MODEL_CATALOG_STARTUP_WINDOW_MS = 3_000
export const AGENT_MODEL_CATALOG_INTERACTIVE_PRIORITY = 0
export const AGENT_MODEL_CATALOG_BACKGROUND_PRIORITY = 1

export class AgentModelCatalogAdmission {
  private readonly startup = new PrioritySemaphore(2)
  private readonly accounts = new Map<string, AccountAdmission>()

  forAccount(key: string): AgentModelCatalogListingAdmission {
    return { acquire: (rank, signal) => this.acquire(key, rank, signal) }
  }

  private async acquire(key: string, rank: Priority, signal?: AbortSignal): Promise<() => void> {
    const account = this.accounts.get(key) ?? { slots: new PrioritySemaphore(2), references: 0 }
    this.accounts.set(key, account)
    account.references++
    let releaseAccount: (() => void) | undefined
    const forget = () => {
      releaseAccount?.()
      if (--account.references === 0) {
        this.accounts.delete(key)
      }
    }
    try {
      // A stalled account must never hold startup capacity while waiting for its own children.
      releaseAccount = await account.slots.acquire(rank, signal)
      const releaseStartup = await this.startup.acquire(rank, signal)
      let timer: ReturnType<typeof setTimeout> | undefined
      const yieldStartup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', yieldStartup)
        releaseStartup()
      }
      timer = setTimeout(yieldStartup, AGENT_MODEL_CATALOG_STARTUP_WINDOW_MS)
      signal?.addEventListener('abort', yieldStartup, { once: true })
      if (signal?.aborted) {
        yieldStartup()
      }
      let released = false
      return () => {
        if (released) {
          return
        }
        released = true
        yieldStartup()
        // Physical account ownership survives logical retirement until provider teardown settles.
        forget()
      }
    } catch (error) {
      forget()
      throw error
    }
  }
}
