import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDMFile } from '@/types/pdm'
import type { ScannedLocalFile } from './mergeLocalFile'
import { detectInodeRenames, hashRenameCandidates, type ComputeFileHashes } from './renameDetection'

const T0 = '2026-10-25T10:00:00.000Z'

// The module logs through the preload bridge; the tests run in node, where there is no window.
beforeEach(() => {
  vi.stubGlobal('window', { electronAPI: { log: vi.fn() } })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

function local(relativePath: string, extra: Partial<ScannedLocalFile> = {}): ScannedLocalFile {
  return {
    name: relativePath.split('/').pop() ?? relativePath,
    path: `C:/Vault/${relativePath}`,
    relativePath,
    isDirectory: false,
    extension: '.sldprt',
    size: 100,
    modifiedTime: T0,
    ...extra,
  }
}

function server(file_path: string, extra: Partial<PDMFile> = {}): PDMFile {
  return { id: `id:${file_path}`, file_path, file_size: 100, ...extra } as PDMFile
}

/** Answers every request with a hash derived from its path, and records what it was asked. */
function hasher(hashes: Record<string, string> = {}) {
  const fn = vi.fn<ComputeFileHashes>(async (requests) => ({
    results: requests.map((r) => ({
      relativePath: r.relativePath,
      hash: hashes[r.relativePath] ?? `h:${r.relativePath}`,
    })),
  }))
  return fn
}

function requested(fn: ReturnType<typeof hasher>): string[] {
  return fn.mock.calls.flatMap(([requests]) => requests.map((r) => r.relativePath))
}

describe('hashRenameCandidates', () => {
  it('hashes only unmatched, unhashed files whose size matches a missing checkout', async () => {
    const mine = server('A/Old.SLDPRT', { file_size: 100 })
    const checkedOut = new Map([['hash-old', mine]])
    const files = [
      local('A/New.SLDPRT', { size: 100 }),
      local('A/OtherSize.SLDPRT', { size: 101 }),
      local('A/Hashed.SLDPRT', { size: 100, localHash: 'known' }),
      local('A/Tracked.SLDPRT', { size: 100 }),
      local('A/Dir', { size: 100, isDirectory: true }),
    ]
    const pdmMap = new Map([['a/tracked.sldprt', server('A/Tracked.SLDPRT')]])
    const compute = hasher({ 'A/New.SLDPRT': 'hash-old' })

    const out = await hashRenameCandidates(files, pdmMap, new Set(), checkedOut, compute)

    expect(requested(compute)).toEqual(['A/New.SLDPRT'])
    expect(compute.mock.calls[0][0][0]).toEqual({
      path: 'C:/Vault/A/New.SLDPRT',
      relativePath: 'A/New.SLDPRT',
      size: 100,
      mtime: new Date(T0).getTime(),
    })
    expect(out.find((f) => f.relativePath === 'A/New.SLDPRT')?.localHash).toBe('hash-old')
    expect(out.find((f) => f.relativePath === 'A/OtherSize.SLDPRT')?.localHash).toBeUndefined()
    expect(out.find((f) => f.relativePath === 'A/Hashed.SLDPRT')?.localHash).toBe('known')
    expect(out).toHaveLength(files.length)
  })

  it('matches the tracked path case-insensitively', async () => {
    const checkedOut = new Map([['h', server('A/Old.SLDPRT')]])
    const pdmMap = new Map([['a/tracked.sldprt', server('A/Tracked.SLDPRT')]])
    const compute = hasher()
    await hashRenameCandidates(
      [local('A/TRACKED.sldprt'), local('A/New.SLDPRT')],
      pdmMap,
      new Set(),
      checkedOut,
      compute,
    )
    expect(requested(compute)).toEqual(['A/New.SLDPRT'])
  })

  it('skips the size filter when no missing checkout has a server size', async () => {
    const checkedOut = new Map([['h', server('A/Old.SLDPRT', { file_size: undefined })]])
    const compute = hasher()
    await hashRenameCandidates(
      [local('A/One.SLDPRT', { size: 1 }), local('A/Two.SLDPRT', { size: 2 })],
      new Map(),
      new Set(),
      checkedOut,
      compute,
    )
    expect(requested(compute)).toEqual(['A/One.SLDPRT', 'A/Two.SLDPRT'])
  })

  it('takes sizes only from checkouts that are missing locally', async () => {
    const checkedOut = new Map([
      ['h1', server('A/Present.SLDPRT', { file_size: 5 })],
      ['h2', server('A/Gone.SLDPRT', { file_size: 7 })],
    ])
    const compute = hasher()
    await hashRenameCandidates(
      [local('A/Five.SLDPRT', { size: 5 }), local('A/Seven.SLDPRT', { size: 7 })],
      new Map(),
      new Set(['a/present.sldprt']),
      checkedOut,
      compute,
    )
    expect(requested(compute)).toEqual(['A/Seven.SLDPRT'])
  })

  it('hashes nothing when every checked-out file is still at its path', async () => {
    const checkedOut = new Map([['h', server('A/Old.SLDPRT')]])
    const files = [local('A/New.SLDPRT')]
    const compute = hasher()
    const out = await hashRenameCandidates(
      files,
      new Map(),
      new Set(['a/old.sldprt']),
      checkedOut,
      compute,
    )
    expect(compute).not.toHaveBeenCalled()
    expect(out).toBe(files)
  })

  it('hashes nothing when no local file is a candidate', async () => {
    const checkedOut = new Map([['h', server('A/Old.SLDPRT', { file_size: 100 })]])
    const files = [local('A/New.SLDPRT', { size: 99 })]
    const compute = hasher()
    const out = await hashRenameCandidates(files, new Map(), new Set(), checkedOut, compute)
    expect(compute).not.toHaveBeenCalled()
    expect(out).toBe(files)
  })

  it('returns the input unchanged when hashing yields nothing or fails', async () => {
    const checkedOut = new Map([['h', server('A/Old.SLDPRT')]])
    const files = [local('A/New.SLDPRT')]
    const empty = vi.fn<ComputeFileHashes>(async () => ({ results: [] }))
    expect(await hashRenameCandidates(files, new Map(), new Set(), checkedOut, empty)).toBe(files)
    const missing = vi.fn<ComputeFileHashes>(async () => ({}))
    expect(await hashRenameCandidates(files, new Map(), new Set(), checkedOut, missing)).toBe(files)
    const failing = vi.fn<ComputeFileHashes>(async () => {
      throw new Error('ipc down')
    })
    expect(await hashRenameCandidates(files, new Map(), new Set(), checkedOut, failing)).toBe(files)
  })
})

describe('detectInodeRenames', () => {
  it('maps a new local file to the missing server row that held its inode', () => {
    const old = server('A/Old.SLDPRT', { checked_out_by: 'u1' })
    const pdmMap = new Map([['a/old.sldprt', old]])
    const saved = new Map([[42, ['a/old.sldprt']]])
    const out = detectInodeRenames([local('A/New.SLDPRT', { ino: 42 })], pdmMap, new Set(), saved)
    expect([...out.inodeRenameMap]).toEqual([['a/new.sldprt', old]])
    expect([...out.inodeMatchedServerPaths]).toEqual(['a/old.sldprt'])
    expect([...out.inodeMatchedServerPathToLocalPath]).toEqual([['a/old.sldprt', 'A/New.SLDPRT']])
  })

  it('tries every saved path for an inode and takes the first missing one', () => {
    const stale = server('A/Stale.SLDPRT')
    const old = server('A/Old.SLDPRT')
    const pdmMap = new Map([
      ['a/stale.sldprt', stale],
      ['a/old.sldprt', old],
    ])
    const saved = new Map([[7, ['a/unknown.sldprt', 'a/stale.sldprt', 'a/old.sldprt']]])
    // The stale path is still on disk, so it is not the rename source.
    const out = detectInodeRenames(
      [local('A/New.SLDPRT', { ino: 7 })],
      pdmMap,
      new Set(['a/stale.sldprt']),
      saved,
    )
    expect(out.inodeRenameMap.get('a/new.sldprt')).toBe(old)
  })

  it('ignores folders, files without an inode and files the server already tracks', () => {
    const old = server('A/Old.SLDPRT')
    const tracked = server('A/Tracked.SLDPRT')
    const pdmMap = new Map([
      ['a/old.sldprt', old],
      ['a/tracked.sldprt', tracked],
    ])
    const saved = new Map([[3, ['a/old.sldprt']]])
    const out = detectInodeRenames(
      [
        local('A/Folder', { ino: 3, isDirectory: true }),
        local('A/NoIno.SLDPRT'),
        local('A/Zero.SLDPRT', { ino: 0 }),
        local('A/TRACKED.sldprt', { ino: 3 }),
      ],
      pdmMap,
      new Set(),
      saved,
    )
    expect(out.inodeRenameMap.size).toBe(0)
    expect(out.inodeMatchedServerPaths.size).toBe(0)
  })

  it('lets one server row be claimed by one local file only', () => {
    const old = server('A/Old.SLDPRT')
    const pdmMap = new Map([['a/old.sldprt', old]])
    const saved = new Map([[9, ['a/old.sldprt']]])
    const out = detectInodeRenames(
      [local('A/First.SLDPRT', { ino: 9 }), local('A/Second.SLDPRT', { ino: 9 })],
      pdmMap,
      new Set(),
      saved,
    )
    expect([...out.inodeRenameMap.keys()]).toEqual(['a/first.sldprt'])
  })

  it('finds nothing without saved inodes or when every saved path is still present', () => {
    const old = server('A/Old.SLDPRT')
    const pdmMap = new Map([['a/old.sldprt', old]])
    const files = [local('A/New.SLDPRT', { ino: 1 })]
    expect(detectInodeRenames(files, pdmMap, new Set(), new Map()).inodeRenameMap.size).toBe(0)
    const present = detectInodeRenames(
      files,
      pdmMap,
      new Set(['a/old.sldprt']),
      new Map([[1, ['a/old.sldprt']]]),
    )
    expect(present.inodeRenameMap.size).toBe(0)
  })
})

describe('rename detection logs', () => {
  function logCalls() {
    const log = (window as unknown as { electronAPI: { log: ReturnType<typeof vi.fn> } })
      .electronAPI.log
    return log.mock.calls
  }

  it('reports what it hashed and how many hashes matched a checkout', async () => {
    const checkedOut = new Map([['hash-old', server('A/Old.SLDPRT')]])
    const compute = hasher({ 'A/New.SLDPRT': 'hash-old' })
    await hashRenameCandidates(
      [local('A/New.SLDPRT'), local('A/Other.SLDPRT')],
      new Map(),
      new Set(),
      checkedOut,
      compute,
    )
    expect(logCalls()).toEqual([
      [
        'info',
        '[LoadFiles] Rename detection: computing hashes for unmatched local files',
        {
          unmatchedLocal: 2,
          missingServer: 1,
          sizeFiltered: true,
          unmatchedSamples: ['A/New.SLDPRT', 'A/Other.SLDPRT'],
          missingSamples: ['a/old.sldprt'],
        },
      ],
      [
        'info',
        '[LoadFiles] Rename detection: hashes computed',
        { hashesComputed: 2, renameMatchesFound: 1 },
      ],
    ])
  })

  it('warns when hashing fails', async () => {
    const checkedOut = new Map([['h', server('A/Old.SLDPRT')]])
    const failing = vi.fn<ComputeFileHashes>(async () => {
      throw new Error('ipc down')
    })
    await hashRenameCandidates([local('A/New.SLDPRT')], new Map(), new Set(), checkedOut, failing)
    expect(logCalls().at(-1)).toEqual([
      'warn',
      '[LoadFiles] Rename detection: hash computation failed',
      { error: 'Error: ipc down' },
    ])
  })

  it('logs one inode summary with checked-out and unresolved counts', () => {
    const pdmMap = new Map([
      ['a/mine.sldprt', server('A/Mine.SLDPRT', { checked_out_by: 'u1' })],
      ['a/free.sldprt', server('A/Free.SLDPRT')],
      ['a/lost.sldprt', server('A/Lost.SLDPRT')],
    ])
    const saved = new Map([
      [1, ['a/mine.sldprt']],
      [2, ['a/free.sldprt']],
      [3, ['a/lost.sldprt']],
    ])
    detectInodeRenames(
      [local('B/Mine.SLDPRT', { ino: 1 }), local('B/Free.SLDPRT', { ino: 2 })],
      pdmMap,
      new Set(),
      saved,
    )
    expect(logCalls()).toEqual([
      [
        'info',
        '[LoadFiles] Inode rename summary',
        {
          matches: 2,
          checkedOut: 1,
          remainingUnresolved: 1,
          samples: ['A/Mine.SLDPRT -> b/mine.sldprt', 'A/Free.SLDPRT -> b/free.sldprt'],
        },
      ],
    ])
  })

  it('logs nothing when no inode matched', () => {
    const pdmMap = new Map([['a/old.sldprt', server('A/Old.SLDPRT')]])
    detectInodeRenames(
      [local('A/New.SLDPRT', { ino: 5 })],
      pdmMap,
      new Set(),
      new Map([[4, ['a/old.sldprt']]]),
    )
    expect(logCalls()).toEqual([])
  })
})

describe('without the desktop bridge', () => {
  it('still detects renames when there is nothing to log through', async () => {
    vi.stubGlobal('window', {})
    const checkedOut = new Map([['hash-old', server('A/Old.SLDPRT')]])
    const ok = await hashRenameCandidates(
      [local('A/New.SLDPRT')],
      new Map(),
      new Set(),
      checkedOut,
      hasher({ 'A/New.SLDPRT': 'hash-old' }),
    )
    expect(ok[0].localHash).toBe('hash-old')
    const failing = vi.fn<ComputeFileHashes>(async () => {
      throw new Error('ipc down')
    })
    const files = [local('A/New.SLDPRT')]
    expect(await hashRenameCandidates(files, new Map(), new Set(), checkedOut, failing)).toBe(files)
  })
})
