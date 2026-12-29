import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManagedPaneInternal } from '../pane-manager-types'
import type * as AtlasMemoryRebuild from './terminal-webgl-atlas-memory-rebuild'

// Guards #43465: atlas-memory rebuilds need PTY output into the grown atlas, wait for it and user input to pause, stay ≥60 s apart and only touch that atlas's panes.
const QUIET = 2_000
const INTERVAL = 60_000
const MAC_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron'
const WIN_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron'
const LARGE_PAGE = { width: 4096 }

const rebuilds: ManagedPaneInternal[][] = []
const reattached: ManagedPaneInternal[][] = []
const visibleContainers = new Set<unknown>()
const visibilityScans = { count: 0 }
vi.mock('../pane-manager-registry', () => ({
  isElementInVisiblePaneManager: (element: unknown) => {
    visibilityScans.count++
    return visibleContainers.has(element)
  }
}))

type AtlasModule = typeof AtlasMemoryRebuild

type FakeAtlas = { readonly pages: unknown[]; clears: number; clearTexture: () => void }
const newAtlas = (): FakeAtlas => {
  const atlas = {
    pages: [],
    clears: 0,
    clearTexture: () => {
      atlas.clears++
    }
  }
  return atlas
}

function fakePane(
  atlasModule: AtlasModule,
  atlas: FakeAtlas,
  visible = true,
  displayed = true,
  covered = false,
  contextLost = false
) {
  let refreshes = 0
  let texShrinks = 0
  const terminal = {
    rows: 24,
    modes: { synchronizedOutputMode: false },
    refresh: () => {
      refreshes++
    }
  }
  const container = {
    getClientRects: () => (displayed ? [{}] : []),
    querySelector: () => (covered ? {} : null)
  }
  if (visible) {
    visibleContainers.add(container)
  }
  const renderer = {
    _charAtlas: atlas,
    _gl: {
      TEXTURE0: 0x84c0,
      TEXTURE_2D: 0x0de1,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      isContextLost: () => contextLost,
      activeTexture: () => {},
      bindTexture: () => {},
      texImage2D: () => {
        texShrinks++
      },
      flush: () => {}
    },
    _glyphRenderer: {
      _atlasTextures: [
        { texture: {}, version: 1 },
        { texture: {}, version: 2 }
      ],
      _uploadedTextureCount: 2
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the module reads only terminal modes/refresh, container rects, chat cover and the addon's atlas/GL internals, all supplied here.
  const pane = {
    terminal,
    container,
    webglDisabledAfterContextLoss: false,
    webglAddon: { _renderer: renderer }
  } as unknown as ManagedPaneInternal
  atlasModule.trackTerminalWebglAtlasPane(pane)
  return {
    pane,
    terminal,
    renderer,
    get refreshes() {
      return refreshes
    },
    get texShrinks() {
      return texShrinks
    },
    output: () => atlasModule.noteTerminalWebglAtlasOutput(pane.terminal)
  }
}

async function loadModule(navigatorStub: { userAgent: string; maxTouchPoints?: number }) {
  vi.resetModules()
  vi.stubGlobal('navigator', navigatorStub)
  const atlas = await import('./terminal-webgl-atlas-memory-rebuild')
  const interaction = await import('./terminal-webgl-atlas-rebuild-interaction')
  atlas.setTerminalWebglAtlasRebuilder((panes, shouldReattach) => {
    rebuilds.push(panes)
    reattached.push(panes.filter(shouldReattach))
  })
  return { ...atlas, ...interaction }
}

describe('terminal WebGL atlas-memory rebuild', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    rebuilds.length = 0
    reattached.length = 0
    visibleContainers.clear()
    visibilityScans.count = 0
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('never rebuilds an atlas that grew without PTY output into it', async () => {
    const atlas = await loadModule({ userAgent: MAC_AGENT })
    const { pane } = fakePane(atlas, newAtlas())
    for (let i = 0; i < 20; i++) {
      atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, pane)
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(rebuilds).toHaveLength(0)
  })

  it('never rebuilds while output into the atlas never pauses, with one pending timer at most', async () => {
    const atlas = await loadModule({ userAgent: MAC_AGENT })
    const busy = fakePane(atlas, newAtlas())
    atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, busy.pane)
    for (let i = 0; i < 3_000; i++) {
      busy.output()
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(rebuilds).toHaveLength(0)
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(rebuilds).toEqual([[busy.pane]])
  })

  it('rebuilds only the panes that share the grown atlas, re-armed only by their own output', async () => {
    const atlas = await loadModule({ userAgent: MAC_AGENT })
    const grown = newAtlas()
    const a = fakePane(atlas, grown)
    const b = fakePane(atlas, grown, false)
    const other = fakePane(atlas, newAtlas())
    a.output()
    atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, a.pane)
    await vi.advanceTimersByTimeAsync(QUIET)
    expect(rebuilds).toEqual([[a.pane, b.pane]])
    atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, a.pane)
    for (let i = 0; i < 6; i++) {
      other.output()
      await vi.advanceTimersByTimeAsync(INTERVAL)
    }
    expect(rebuilds).toHaveLength(1)
  })

  it('visits only the due atlas owners on each attempt, however many terminals are attached', async () => {
    const atlas = await loadModule({ userAgent: MAC_AGENT })
    const atlasReads = { count: 0 }
    for (let i = 0; i < 300; i++) {
      const { pane } = fakePane(atlas, newAtlas())
      const addon = pane.webglAddon
      Object.defineProperty(pane, 'webglAddon', {
        get: () => {
          atlasReads.count++
          return addon
        }
      })
    }
    const visible = fakePane(atlas, newAtlas())
    visible.terminal.modes.synchronizedOutputMode = true
    visible.output()
    atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, visible.pane)
    await vi.advanceTimersByTimeAsync(QUIET + 3 * INTERVAL)
    expect(rebuilds).toHaveLength(0)
    expect(atlasReads.count).toBe(0)
  })

  it('reclaims a grown Windows atlas in place without recreating contexts, skipping lost contexts', async () => {
    const atlas = await loadModule({ userAgent: WIN_AGENT, maxTouchPoints: 10 })
    const grown = newAtlas()
    const visible = fakePane(atlas, grown)
    const hidden = fakePane(atlas, grown, false)
    const covered = fakePane(atlas, grown, true, true, true)
    const lostAtlas = newAtlas()
    const lost = fakePane(atlas, lostAtlas, true, true, false, true)

    visible.output()
    lost.output()
    atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, visible.pane)
    atlas.handleTerminalWebglAtlasPage(LARGE_PAGE, lost.pane)
    await vi.advanceTimersByTimeAsync(QUIET)

    expect(rebuilds).toHaveLength(0)
    expect(grown.clears).toBe(1)
    expect(visible.texShrinks).toBe(2)
    expect(hidden.texShrinks).toBe(2)
    expect(covered.texShrinks).toBe(2)
    expect(visible.refreshes).toBe(1)
    expect(hidden.refreshes).toBe(0)
    expect(covered.refreshes).toBe(0)
    expect(lostAtlas.clears).toBe(0)
    expect(lost.texShrinks).toBe(0)
    expect(lost.refreshes).toBe(0)
  })
})
