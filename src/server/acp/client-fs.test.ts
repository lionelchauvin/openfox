// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ClientFsTracker, createOutboundIdAllocator, CLIENT_FS_TIMEOUT_MS } from './client-fs.js'

describe('createOutboundIdAllocator', () => {
  it('starts at 1 and increments monotonically', () => {
    const allocate = createOutboundIdAllocator()
    expect(allocate()).toBe(1)
    expect(allocate()).toBe(2)
    expect(allocate()).toBe(3)
  })

  it('never collides across trackers sharing one allocator', () => {
    const allocate = createOutboundIdAllocator()
    const first = new ClientFsTracker({ idAllocator: allocate })
    const second = new ClientFsTracker({ idAllocator: allocate })

    const writeA = vi.fn()
    const writeB = vi.fn()
    first.readTextFile(writeA, { sessionId: 's', path: '/a.txt' })
    second.writeTextFile(writeB, { sessionId: 's', path: '/b.txt', content: 'x' })

    const idA = JSON.parse((writeA.mock.calls as Array<[string]>)[0][0]).id
    const idB = JSON.parse((writeB.mock.calls as Array<[string]>)[0][0]).id
    expect(idA).not.toBe(idB)
  })
})

describe('ClientFsTracker', () => {
  let tracker: ClientFsTracker

  beforeEach(() => {
    tracker = new ClientFsTracker()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('fs/read_text_file', () => {
    it('writes a request frame and resolves with the response content', async () => {
      const write = vi.fn()
      const promise = tracker.readTextFile(write, { sessionId: 'sess-1', path: '/work/a.txt' })

      expect(write).toHaveBeenCalledTimes(1)
      const frame = JSON.parse((write.mock.calls as Array<[string]>)[0][0])
      expect(frame).toEqual({
        jsonrpc: '2.0',
        id: 1,
        method: 'fs/read_text_file',
        params: { sessionId: 'sess-1', path: '/work/a.txt' },
      })
      expect((write.mock.calls as Array<[string]>)[0][0].endsWith('\n')).toBe(true)

      tracker.handleResponse({ id: 1, result: { content: 'file body' } })
      await expect(promise).resolves.toBe('file body')
    })

    it('includes line and limit only when provided', () => {
      const write = vi.fn()
      tracker.readTextFile(write, { sessionId: 's', path: '/a.txt', line: 5, limit: 10 })
      const params = JSON.parse((write.mock.calls as Array<[string]>)[0][0]).params
      expect(params).toEqual({ sessionId: 's', path: '/a.txt', line: 5, limit: 10 })

      const write2 = vi.fn()
      tracker.readTextFile(write2, { sessionId: 's', path: '/b.txt' })
      const params2 = JSON.parse((write2.mock.calls as Array<[string]>)[0][0]).params
      expect(params2).not.toHaveProperty('line')
      expect(params2).not.toHaveProperty('limit')
    })

    it('rejects with the error message on an error response', async () => {
      const promise = tracker.readTextFile(vi.fn(), { sessionId: 's', path: '/a.txt' })
      tracker.handleResponse({ id: 1, error: { code: -32602, message: 'File not found' } })
      await expect(promise).rejects.toThrow('File not found')
    })

    it('rejects when the result is missing a string content field', async () => {
      const promise = tracker.readTextFile(vi.fn(), { sessionId: 's', path: '/a.txt' })
      tracker.handleResponse({ id: 1, result: {} })
      await expect(promise).rejects.toThrow(/content/)
    })
  })

  describe('fs/write_text_file', () => {
    it('writes a request frame and resolves on an empty result', async () => {
      const write = vi.fn()
      const promise = tracker.writeTextFile(write, {
        sessionId: 'sess-1',
        path: '/work/a.txt',
        content: 'new body',
      })

      const frame = JSON.parse((write.mock.calls as Array<[string]>)[0][0])
      expect(frame).toEqual({
        jsonrpc: '2.0',
        id: 1,
        method: 'fs/write_text_file',
        params: { sessionId: 'sess-1', path: '/work/a.txt', content: 'new body' },
      })

      tracker.handleResponse({ id: 1, result: {} })
      await expect(promise).resolves.toBeUndefined()
    })

    it('rejects with the error message on an error response', async () => {
      const promise = tracker.writeTextFile(vi.fn(), { sessionId: 's', path: '/a.txt', content: 'x' })
      tracker.handleResponse({ id: 1, error: { code: -32603, message: 'Write failed' } })
      await expect(promise).rejects.toThrow('Write failed')
    })
  })

  describe('response routing', () => {
    it('ignores responses for unknown or non-numeric ids', () => {
      const promise = tracker.readTextFile(vi.fn(), { sessionId: 's', path: '/a.txt' })
      expect(tracker.handleResponse({ id: 99, result: { content: 'x' } })).toBe(false)
      expect(tracker.handleResponse({ id: '1', result: { content: 'x' } })).toBe(false)
      expect(tracker.handleResponse({ result: { content: 'x' } })).toBe(false)
      tracker.handleResponse({ id: 1, result: { content: 'ok' } })
      void promise
    })

    it('settles each pending request exactly once', () => {
      const promise = tracker.readTextFile(vi.fn(), { sessionId: 's', path: '/a.txt' })
      expect(tracker.handleResponse({ id: 1, result: { content: 'first' } })).toBe(true)
      expect(tracker.handleResponse({ id: 1, result: { content: 'second' } })).toBe(false)
      void promise
    })
  })

  describe('cancellation', () => {
    it('cancelByRequestId writes -32800, rejects, and is a no-op for unknown ids', async () => {
      const write = vi.fn()
      const promise = tracker.readTextFile(write, { sessionId: 's', path: '/a.txt' })
      const callsAfterRequest = write.mock.calls.length

      expect(tracker.cancelByRequestId(42)).toBe(false)
      expect(write.mock.calls.length).toBe(callsAfterRequest)

      expect(tracker.cancelByRequestId(1)).toBe(true)
      expect(write.mock.calls.map((call) => JSON.parse((call as [string])[0]))).toEqual([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'fs/read_text_file',
          params: { sessionId: 's', path: '/a.txt' },
        },
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32800, message: 'Request cancelled' },
        },
      ])
      await expect(promise).rejects.toThrow('Request cancelled')
    })

    it('cancelForSession settles only the matching sessions and returns the count', async () => {
      const write = vi.fn()
      const inSession = tracker.readTextFile(write, { sessionId: 's1', path: '/a.txt' })
      const otherSession = tracker.writeTextFile(write, { sessionId: 's2', path: '/b.txt', content: 'x' })

      expect(tracker.cancelForSession('s1')).toBe(1)
      await expect(inSession).rejects.toThrow('Request cancelled')
      expect(tracker.cancelForSession('s1')).toBe(0)

      const frames = write.mock.calls.map((call) => JSON.parse((call as [string])[0]))
      expect(frames).toHaveLength(3)
      expect(frames[2]).toEqual({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32800, message: 'Request cancelled' },
      })

      // The other session's request is still pending
      tracker.handleResponse({ id: 2, result: {} })
      await expect(otherSession).resolves.toBeUndefined()
    })
  })

  describe('timeout', () => {
    it('settles with -32800 and rejects when the client never responds', async () => {
      vi.useFakeTimers()
      const write = vi.fn()
      const promise = tracker.readTextFile(write, { sessionId: 's', path: '/a.txt' })
      const rejection = expect(promise).rejects.toThrow(/timed out/i)

      await vi.advanceTimersByTimeAsync(CLIENT_FS_TIMEOUT_MS)

      expect(write.mock.calls.map((call) => JSON.parse((call as [string])[0]))).toEqual([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'fs/read_text_file',
          params: { sessionId: 's', path: '/a.txt' },
        },
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32800, message: `Request timed out after ${CLIENT_FS_TIMEOUT_MS}ms` },
        },
      ])
      await rejection

      // A late response after the timeout is ignored
      expect(tracker.handleResponse({ id: 1, result: { content: 'late' } })).toBe(false)
    })

    it('does not time out a request that was settled before the deadline', async () => {
      vi.useFakeTimers()
      const promise = tracker.readTextFile(vi.fn(), { sessionId: 's', path: '/a.txt' })
      tracker.handleResponse({ id: 1, result: { content: 'ok' } })
      await expect(promise).resolves.toBe('ok')
      await vi.advanceTimersByTimeAsync(CLIENT_FS_TIMEOUT_MS * 2)
    })
  })
})
