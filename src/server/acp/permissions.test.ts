// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  PermissionTracker,
  buildPermissionOptions,
  permissionOutcomeToDecision,
  confirmationTitle,
} from './permissions.js'

const makeTracker = () => {
  let nextId = 100
  const writes: string[] = []
  const tracker = new PermissionTracker({ idAllocator: () => ++nextId })
  return { tracker, writes: (line: string) => writes.push(line), parse: () => writes.map((w) => JSON.parse(w)) }
}

describe('buildPermissionOptions', () => {
  it('offers allow once, always allow and reject options', () => {
    expect(buildPermissionOptions()).toEqual([
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
    ])
  })
})

describe('permissionOutcomeToDecision', () => {
  it('maps allow_once to a one-time approval', () => {
    expect(permissionOutcomeToDecision('allow_once')).toEqual({ approved: true, alwaysAllow: false })
  })

  it('maps allow_always to a persistent approval', () => {
    expect(permissionOutcomeToDecision('allow_always')).toEqual({ approved: true, alwaysAllow: true })
  })

  it('maps reject outcomes and unknown ids to a denial', () => {
    for (const outcome of ['reject_once', 'reject_always', 'something_else', '']) {
      expect(permissionOutcomeToDecision(outcome)).toEqual({ approved: false, alwaysAllow: false })
    }
  })
})

describe('confirmationTitle', () => {
  it('labels dangerous commands with the tool and matched paths', () => {
    expect(confirmationTitle('run_command', ['/tmp/test'], 'dangerous_command')).toBe(
      'run_command: dangerous command (/tmp/test)',
    )
  })

  it('labels git --no-verify without listing paths', () => {
    expect(confirmationTitle('run_command', ['/tmp/test'], 'git_no_verify')).toBe(
      'run_command: git --no-verify detected',
    )
  })

  it('labels sensitive access requests with the paths', () => {
    expect(confirmationTitle('read_file', ['/etc/shadow'], 'sensitive_file')).toBe(
      'read_file: sensitive file access: /etc/shadow',
    )
    expect(confirmationTitle('read_file', ['/etc/shadow', '/x'], 'both')).toBe(
      'read_file: sensitive files outside project: /etc/shadow, /x',
    )
    expect(confirmationTitle('write_file', ['/other'], 'outside_workdir')).toBe('write_file: access request: /other')
  })
})

describe('PermissionTracker.requestPermission', () => {
  it('writes a session/request_permission frame and returns a pending promise', async () => {
    const { tracker, writes, parse } = makeTracker()
    const promise = tracker.requestPermission(writes, {
      sessionId: 's1',
      callId: 'call-1',
      title: 'read_file: access request: /etc/shadow',
      kind: 'read',
    })

    expect(parse()).toEqual([
      {
        jsonrpc: '2.0',
        id: 101,
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'call-1', title: 'read_file: access request: /etc/shadow', kind: 'read' },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      },
    ])

    let settled = false
    void promise.then(() => {
      settled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
  })
})

describe('PermissionTracker.handleResponse', () => {
  const startRequest = () => {
    const { tracker, writes, parse } = makeTracker()
    const promise = tracker.requestPermission(writes, {
      sessionId: 's1',
      callId: 'call-1',
      title: 't',
      kind: 'other',
    })
    const requestId = (parse()[0] as { id: number }).id
    return { tracker, writes, parse, promise, requestId }
  }

  it('resolves the selected option as a decision', async () => {
    const { tracker, promise, requestId } = startRequest()
    expect(
      tracker.handleResponse({ id: requestId, result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } }),
    ).toBe(true)
    await expect(promise).resolves.toEqual({ approved: true, alwaysAllow: true })
  })

  it('settles a cancelled outcome as a denial', async () => {
    const { tracker, promise, requestId } = startRequest()
    expect(tracker.handleResponse({ id: requestId, result: { outcome: { outcome: 'cancelled' } } })).toBe(true)
    await expect(promise).resolves.toEqual({ approved: false, alwaysAllow: false })
  })

  it('settles a JSON-RPC error as a denial', async () => {
    const { tracker, promise, requestId } = startRequest()
    expect(tracker.handleResponse({ id: requestId, error: { code: -32601, message: 'nope' } })).toBe(true)
    await expect(promise).resolves.toEqual({ approved: false, alwaysAllow: false })
  })

  it('settles an unknown option id as a denial', async () => {
    const { tracker, promise, requestId } = startRequest()
    expect(
      tracker.handleResponse({ id: requestId, result: { outcome: { outcome: 'selected', optionId: 'weird' } } }),
    ).toBe(true)
    await expect(promise).resolves.toEqual({ approved: false, alwaysAllow: false })
  })

  it('returns false for unknown or non-numeric ids', () => {
    const { tracker } = startRequest()
    expect(
      tracker.handleResponse({ id: 999, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } }),
    ).toBe(false)
    expect(
      tracker.handleResponse({ id: 'str', result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } }),
    ).toBe(false)
    expect(tracker.handleResponse({})).toBe(false)
  })
})

describe('PermissionTracker.hasPendingCallId', () => {
  it('tracks pending requests by confirmation call id', async () => {
    const { tracker, writes } = makeTracker()
    tracker.requestPermission(writes, { sessionId: 's1', callId: 'call-1', title: 't', kind: 'other' })
    expect(tracker.hasPendingCallId('call-1')).toBe(true)
    expect(tracker.hasPendingCallId('call-2')).toBe(false)
  })
})

describe('PermissionTracker cancellation', () => {
  it('cancelByCallId settles the request and writes -32800 when a writer is given', async () => {
    const { tracker, writes, parse } = makeTracker()
    const promise = tracker.requestPermission(writes, { sessionId: 's1', callId: 'call-1', title: 't', kind: 'other' })
    expect(tracker.cancelByCallId('call-1', writes)).toBe(true)
    expect(tracker.cancelByCallId('call-1', writes)).toBe(false)
    expect(parse().at(-1)).toEqual({ jsonrpc: '2.0', id: 101, error: { code: -32800, message: 'Request cancelled' } })
    await expect(promise).resolves.toEqual({ approved: false, alwaysAllow: false })
    expect(tracker.hasPendingCallId('call-1')).toBe(false)
  })

  it('cancelByCallId without a writer settles silently', async () => {
    const { tracker, writes, parse } = makeTracker()
    const promise = tracker.requestPermission(writes, { sessionId: 's1', callId: 'call-1', title: 't', kind: 'other' })
    expect(tracker.cancelByCallId('call-1')).toBe(true)
    expect(parse()).toHaveLength(1)
    await expect(promise).resolves.toEqual({ approved: false, alwaysAllow: false })
  })

  it('cancelByRequestId settles a single request', async () => {
    const { tracker, writes, parse } = makeTracker()
    const promise = tracker.requestPermission(writes, { sessionId: 's1', callId: 'call-1', title: 't', kind: 'other' })
    expect(tracker.cancelByRequestId(101, writes)).toBe(true)
    expect(tracker.cancelByRequestId(101, writes)).toBe(false)
    expect(parse().at(-1)).toEqual({ jsonrpc: '2.0', id: 101, error: { code: -32800, message: 'Request cancelled' } })
    await expect(promise).resolves.toEqual({ approved: false, alwaysAllow: false })
  })

  it('cancelForSession settles only the matching session and returns the count', async () => {
    const { tracker, writes, parse } = makeTracker()
    const p1 = tracker.requestPermission(writes, { sessionId: 's1', callId: 'c1', title: 't', kind: 'other' })
    const p2 = tracker.requestPermission(writes, { sessionId: 's2', callId: 'c2', title: 't', kind: 'other' })
    expect(tracker.cancelForSession('s1', writes)).toBe(1)
    await expect(p1).resolves.toEqual({ approved: false, alwaysAllow: false })
    expect(tracker.hasPendingCallId('c1')).toBe(false)
    expect(tracker.hasPendingCallId('c2')).toBe(true)
    expect(parse().filter((line) => (line as { error?: { code?: number } }).error?.code === -32800)).toHaveLength(1)
    expect(tracker.cancelForSession('s2')).toBe(1)
    await expect(p2).resolves.toEqual({ approved: false, alwaysAllow: false })
  })
})
