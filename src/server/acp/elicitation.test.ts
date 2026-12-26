// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { ElicitationTracker, askUserRequestedSchema, elicitationContentToAnswer } from './elicitation.js'

describe('askUserRequestedSchema', () => {
  it('maps choice to a string enum with oneOf const/title/description entries', () => {
    const schema = askUserRequestedSchema('choice', [
      { value: 'a', label: 'Option A', description: 'First' },
      { value: 'b', label: 'Option B' },
    ])
    expect(schema).toEqual({
      type: 'object',
      properties: {
        answer: {
          type: 'string',
          oneOf: [
            { const: 'a', title: 'Option A', description: 'First' },
            { const: 'b', title: 'Option B' },
          ],
        },
      },
      required: ['answer'],
    })
  })

  it('maps confirm to a boolean answer', () => {
    expect(askUserRequestedSchema('confirm')).toEqual({
      type: 'object',
      properties: { answer: { type: 'boolean' } },
      required: ['answer'],
    })
  })

  it('maps text to a string answer', () => {
    expect(askUserRequestedSchema('text')).toEqual({
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    })
  })
})

describe('elicitationContentToAnswer', () => {
  it('maps confirm booleans to yes/no', () => {
    expect(elicitationContentToAnswer('confirm', { answer: true })).toBe('yes')
    expect(elicitationContentToAnswer('confirm', { answer: false })).toBe('no')
  })

  it('passes string answers through for choice and text', () => {
    expect(elicitationContentToAnswer('choice', { answer: 'b' })).toBe('b')
    expect(elicitationContentToAnswer('text', { answer: 'free text' })).toBe('free text')
  })

  it('returns null when the content carries no usable answer', () => {
    expect(elicitationContentToAnswer('confirm', { answer: 'yes' })).toBeNull()
    expect(elicitationContentToAnswer('text', {})).toBeNull()
    expect(elicitationContentToAnswer('text', null)).toBeNull()
  })
})

describe('ElicitationTracker', () => {
  it('writes an elicitation/create JSON-RPC request with mode form and an id', async () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()

    const promise = tracker.requestElicitation(write, {
      sessionId: 'sess-1',
      toolCallId: 'call-1',
      message: 'Approve this step?',
      requestedSchema: askUserRequestedSchema('confirm'),
    })

    expect(write).toHaveBeenCalledTimes(1)
    const frame = JSON.parse((write.mock.calls as Array<[string]>)[0][0])
    expect(frame).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'elicitation/create',
      params: {
        sessionId: 'sess-1',
        toolCallId: 'call-1',
        mode: 'form',
        message: 'Approve this step?',
        requestedSchema: {
          type: 'object',
          properties: { answer: { type: 'boolean' } },
          required: ['answer'],
        },
      },
    })
    expect((write.mock.calls as Array<[string]>)[0][0].endsWith('\n')).toBe(true)

    tracker.handleResponse({ id: 1, result: { action: 'accept', content: { answer: true } } })
    await expect(promise).resolves.toEqual({ kind: 'accept', content: { answer: true } })
  })

  it('omits toolCallId when it is not provided', () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()
    tracker.requestElicitation(write, { sessionId: 'sess-1', message: 'q', requestedSchema: {} })
    const frame = JSON.parse((write.mock.calls as Array<[string]>)[0][0]) as {
      params: Record<string, unknown>
    }
    expect(frame.params).not.toHaveProperty('toolCallId')
  })

  it('resolves accept with content', async () => {
    const tracker = new ElicitationTracker()
    const promise = tracker.requestElicitation(vi.fn(), { sessionId: 's', message: 'q', requestedSchema: {} })
    tracker.handleResponse({ id: 1, result: { action: 'accept', content: { answer: 'b' } } })
    await expect(promise).resolves.toEqual({ kind: 'accept', content: { answer: 'b' } })
  })

  it('resolves decline without content', async () => {
    const tracker = new ElicitationTracker()
    const promise = tracker.requestElicitation(vi.fn(), { sessionId: 's', message: 'q', requestedSchema: {} })
    tracker.handleResponse({ id: 1, result: { action: 'decline' } })
    await expect(promise).resolves.toEqual({ kind: 'decline' })
  })

  it('resolves cancel for the cancel action and for error responses', async () => {
    const tracker = new ElicitationTracker()
    const first = tracker.requestElicitation(vi.fn(), { sessionId: 's', message: 'q', requestedSchema: {} })
    const second = tracker.requestElicitation(vi.fn(), { sessionId: 's', message: 'q', requestedSchema: {} })
    tracker.handleResponse({ id: 1, result: { action: 'cancel' } })
    tracker.handleResponse({ id: 2, error: { code: -32800, message: 'Request cancelled' } })
    await expect(first).resolves.toEqual({ kind: 'cancel' })
    await expect(second).resolves.toEqual({ kind: 'cancel' })
  })

  it('ignores responses for unknown or non-numeric ids', () => {
    const tracker = new ElicitationTracker()
    const promise = tracker.requestElicitation(vi.fn(), { sessionId: 's', message: 'q', requestedSchema: {} })
    expect(tracker.handleResponse({ id: 99, result: { action: 'accept' } })).toBe(false)
    expect(tracker.handleResponse({ id: '1', result: { action: 'accept' } })).toBe(false)
    void promise
  })

  it('responds -32800 and resolves cancel for each pending request in a session', async () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()
    const inSession = tracker.requestElicitation(write, { sessionId: 's1', message: 'q', requestedSchema: {} })
    const otherSession = tracker.requestElicitation(write, { sessionId: 's2', message: 'q', requestedSchema: {} })

    expect(tracker.cancelForSession('s1', write)).toBe(1)

    const frames = write.mock.calls.map((call) => JSON.parse((call as [string])[0]))
    expect(frames.at(-1)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32800, message: 'Request cancelled' },
    })
    await expect(inSession).resolves.toEqual({ kind: 'cancel' })
    // The other session's request stays pending
    expect(tracker.cancelByRequestId(2, write)).toBe(true)
    await expect(otherSession).resolves.toEqual({ kind: 'cancel' })
  })

  it('cancelByRequestId is a no-op for unknown ids', () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()
    expect(tracker.cancelByRequestId(42, write)).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('responds -32800 for the request matching a toolCallId and leaves the others pending', async () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()
    const match = tracker.requestElicitation(write, {
      sessionId: 's1',
      toolCallId: 'call-9',
      message: 'q',
      requestedSchema: {},
    })
    const otherToolCall = tracker.requestElicitation(write, {
      sessionId: 's1',
      toolCallId: 'call-10',
      message: 'q',
      requestedSchema: {},
    })
    const noToolCall = tracker.requestElicitation(write, { sessionId: 's1', message: 'q', requestedSchema: {} })

    expect(tracker.cancelByToolCallId('call-9', write)).toBe(true)
    await expect(match).resolves.toEqual({ kind: 'cancel' })
    const frame = write.mock.calls.map((call) => JSON.parse((call as [string])[0])).at(-1)
    expect(frame).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32800, message: 'Request cancelled' },
    })

    // The unmatched requests stay pending
    expect(tracker.cancelByToolCallId('call-10', write)).toBe(true)
    await expect(otherToolCall).resolves.toEqual({ kind: 'cancel' })
    tracker.handleResponse({ id: 3, result: { action: 'accept' } })
    await expect(noToolCall).resolves.toEqual({ kind: 'accept', content: null })
  })

  it('cancelByToolCallId is a no-op for unknown toolCallIds', () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()
    tracker.requestElicitation(vi.fn(), { sessionId: 's', toolCallId: 'call-1', message: 'q', requestedSchema: {} })
    expect(tracker.cancelByToolCallId('other', write)).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('resolves pending elicitations silently when no write callback is given', async () => {
    const write = vi.fn()
    const tracker = new ElicitationTracker()
    const p1 = tracker.requestElicitation(write, {
      sessionId: 's1',
      toolCallId: 'call-1',
      message: 'q',
      requestedSchema: {},
    })
    const p2 = tracker.requestElicitation(write, { sessionId: 's2', message: 'q', requestedSchema: {} })

    // The create frames were written through the same callback — assert that
    // no -32800 error frame lands when the cancel is silent
    const errorFrames = () =>
      write.mock.calls
        .map((call) => JSON.parse((call as [string])[0]) as Record<string, unknown>)
        .filter((frame) => frame.error !== undefined)

    expect(tracker.cancelForSession('s1')).toBe(1)
    await expect(p1).resolves.toEqual({ kind: 'cancel' })
    expect(errorFrames()).toHaveLength(0)

    expect(tracker.cancelByToolCallId('call-2')).toBe(false)
    expect(tracker.cancelByRequestId(2)).toBe(true)
    await expect(p2).resolves.toEqual({ kind: 'cancel' })
    expect(errorFrames()).toHaveLength(0)
  })
})
