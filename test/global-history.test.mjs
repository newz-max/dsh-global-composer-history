/**
 * Smoke tests for the global-history layer of `client.js`.
 *
 * The real bundle text runs behind a stubbed module system: `window.__ModuleLoader__`
 * captures the registration, `react` is a hook stand-in, and the slot registry is a
 * two-function fake. Rendering the component with those stubs exercises the same
 * `mergeHistory` the composer uses, because `useMemo` captures the memoized list.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

const DAY = 86400000

let lastMemo = []

const React = {
  createElement: () => null,
  useEffect: () => {},
  useMemo: (compute) => {
    lastMemo = compute()
    return lastMemo
  },
  useRef: (value) => ({ current: value }),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

/** Evaluate `client.js` and return the plugin object it registers. */
function loadPlugin() {
  let registration
  const window = {
    __ModuleLoader__: {
      load(value) {
        registration = value
      },
    },
  }
  const require = (specifier) => {
    if (specifier === 'react') return React
    throw new Error(`unexpected require: ${specifier}`)
  }
  new Function('window', 'require', source)(window, require)
  assert.equal(registration?.id, 'dsh-global-composer-history')
  return registration.factory(require)
}

/** One direct user prompt as a history-page record. */
function userEvent(text) {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 0,
      time: 0,
      data: { content: [{ type: 'text', text }], source: { kind: 'user' } },
    },
  }
}

/** A non-user record that recall must ignore. */
function otherEvent() {
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq: 1,
      time: 0,
      data: { content: [{ type: 'text', text: 'injected context' }], source: { kind: 'goal' } },
    },
  }
}

/** A Session list row. */
function summary(sessionId, updatedAt, extra) {
  return { sessionId, updatedAt, blank: false, running: false, agentAvailable: false, ...extra }
}

/** Mount the plugin against a fake Remote namespace and return its slot entry. */
function mount(remote, options = {}) {
  const sessionId = options.sessionId ?? 'session-current'
  let registerSlot
  let registered
  const disposers = []
  const ctx = {
    sessions: {
      binding: () => options.binding,
      scope: () => ({}),
    },
    get: (name) => {
      if (name === 'remote.session') return remote
      if (name === 'inputTriggers') {
        return { sessionOf: () => ({ menu: { getSnapshot: () => ({ open: false }) } }) }
      }
      return undefined
    },
    effect: (callback) => {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    slots: {
      inject: (_name, callback) => {
        registerSlot = callback
      },
      register: (config, component) => {
        registered = { config, component }
      },
    },
  }

  loadPlugin().apply(ctx, options.config)
  assert.ok(registerSlot, 'apply must inject into conversation.input.overlay')
  registerSlot()
  assert.ok(registered, 'the slot callback must register the overlay entry')

  return {
    props: registered.config.inject(sessionId),
    registered,
    dispose: () => disposers.forEach((fn) => fn()),
  }
}

/** Render the overlay once and return the recall list it memoized. */
function recallOf(registered, props) {
  lastMemo = []
  registered.component({
    ...props,
    useInput: () => ({ draft: '', phase: 'plain' }),
    inputActions: { setDraft: () => {} },
  })
  return lastMemo
}

/** Let the asynchronous global load settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function remoteOf({ summaries, records, calls = [] }) {
  return {
    async list() {
      calls.push({ method: 'list' })
      return { ok: true, value: { items: summaries } }
    },
    async events(request) {
      calls.push({ method: 'events', request })
      return { ok: true, value: { cursor: 0, hasMore: false, records: records[request.address.sessionId] ?? [] } }
    },
  }
}

async function globalHistoryLoads() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now - DAY),
    summary('session-late', now - 2 * DAY),
    summary('session-sub', now - 3 * DAY, { origin: 'subagent' }),
    summary('session-early', now - 4 * DAY),
    summary('session-ancient', now - 40 * DAY),
  ]
  const records = {
    'session-late': [userEvent('late one'), otherEvent(), userEvent('late two')],
    'session-early': [userEvent('early one')],
    'session-sub': [userEvent('sub prompt')],
    'session-ancient': [userEvent('ancient prompt')],
  }
  const calls = []
  const remote = remoteOf({ summaries, records, calls })
  const { props, registered } = mount(remote)

  assert.deepEqual(props.globalHistory.getSnapshot(), [], 'the load starts empty')
  await settle()

  assert.deepEqual(
    props.globalHistory.getSnapshot(),
    ['early one', 'late one', 'late two'],
    'other sessions only, oldest session first, non-user records skipped',
  )
  const eventCalls = calls.filter((call) => call.method === 'events')
  assert.equal(eventCalls.length, 2, 'the current, subagent, and out-of-window sessions are never read')
  for (const call of eventCalls) {
    assert.equal(call.request.address.kind, 'session')
    assert.equal(call.request.maxMessages, 40)
  }

  const binding = {
    eventSource: {
      revision: 1,
      getSnapshot: () => ({ revision: 1, entries: [userEvent('late two'), userEvent('current one')] }),
      subscribe: () => () => {},
    },
  }
  const current = mount(remoteOf({ summaries, records, calls: [] }), { binding })
  await settle()
  assert.deepEqual(
    recallOf(current.registered, current.props),
    ['early one', 'late one', 'late two', 'current one'],
    'the merged list stays chronological and keeps the session copy of a repeated prompt last',
  )
}

async function disabledAndFailures() {
  const now = Date.now()
  const summaries = [summary('session-current', now), summary('session-other', now - DAY)]
  const records = { 'session-other': [userEvent('other prompt')] }

  const disabled = mount(remoteOf({ summaries, records }), { config: { global: { enabled: false } } })
  await settle()
  assert.deepEqual(disabled.props.globalHistory.getSnapshot(), [], 'enabled: false disables the layer')

  const failingList = mount({
    async list() {
      throw new Error('boom')
    },
    async events() {
      throw new Error('unreachable')
    },
  })
  await settle()
  assert.deepEqual(failingList.props.globalHistory.getSnapshot(), [], 'a list failure degrades to no global history')

  const failingEvents = mount({
    async list() {
      return { ok: true, value: { items: summaries } }
    },
    async events() {
      throw new Error('boom')
    },
  })
  await settle()
  assert.deepEqual(failingEvents.props.globalHistory.getSnapshot(), [], 'an events failure leaves the layer empty')

  const noRemote = mount(undefined)
  assert.deepEqual(noRemote.props.globalHistory.getSnapshot(), [], 'a missing Remote surface leaves the layer empty')
}

async function loadIsCachedPerSession() {
  const now = Date.now()
  const calls = []
  const remote = remoteOf({
    summaries: [summary('session-current', now), summary('session-other', now - DAY)],
    records: { 'session-other': [userEvent('cached prompt')] },
    calls,
  })
  const { registered, props } = mount(remote)
  await settle()

  assert.deepEqual(props.globalHistory.getSnapshot(), ['cached prompt'])
  assert.equal(calls.filter((call) => call.method === 'list').length, 1)

  const again = registered.config.inject('session-current')
  assert.equal(again.globalHistory, props.globalHistory, 'one bind reuses the cached source')
  await settle()
  assert.equal(calls.filter((call) => call.method === 'list').length, 1, 'no second load for the same session')
}

await globalHistoryLoads()
await disabledAndFailures()
await loadIsCachedPerSession()
console.log('composer-history: global history tests passed')
