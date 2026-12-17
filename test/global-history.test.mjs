/**
 * Tests for the global-history layer of `client.js`.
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
const PAGE_MESSAGES = 500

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

/** Build one session history record with a deterministic sequence. */
function recordOf(kind, text, time, seq) {
  if (kind === 'assistant') {
    return {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq,
        time,
        data: { content: [{ type: 'text', text }] },
      },
    }
  }
  const source = kind === 'user' ? { kind: 'user' } : { kind: 'runtime-context', form: 'snapshot' }
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq,
      time,
      data: { content: [{ type: 'text', text }], source },
    },
  }
}

/** Build one session's records from `{ kind, text, time }` entries. */
function recordsOf(entries) {
  return entries.map((entry, index) => recordOf(entry.kind ?? 'user', entry.text, entry.time ?? 0, index))
}

/** A direct user prompt as a history-page record. */
function userEvent(text, time = 0, seq = 0) {
  return recordOf('user', text, time, seq)
}

/** A non-user record that recall must ignore. */
function otherEvent(time = 0, seq = 0) {
  return recordOf('injected', 'injected context', time, seq)
}

/** A Session list row. */
function summary(sessionId, updatedAt, extra) {
  return { sessionId, updatedAt, blank: false, running: false, agentAvailable: false, ...extra }
}

/** A mutable stand-in for `ctx.sessions.list`. */
function sessionListStore(rows = {}) {
  let snapshot = {
    ids: Object.keys(rows),
    byId: { ...rows },
  }
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update(nextRows) {
      snapshot = { ids: Object.keys(nextRows), byId: { ...nextRows } }
      for (const listener of listeners) listener()
    },
  }
}

/** One Workspace row with an authoritative Session membership list. */
function workspaceOf(workspaceId, sessionIds) {
  return {
    workspaceId,
    path: `C:/workspaces/${workspaceId}`,
    title: workspaceId,
    sessionIds,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** A mutable stand-in for `ctx.workspaces.list`. */
function workspaceStore(items = []) {
  let snapshot = {
    items,
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
  const listeners = new Set()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update(nextItems) {
      snapshot = { ...snapshot, items: nextItems }
      for (const listener of listeners) listener()
    },
  }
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
      ...(options.sessionsList === undefined ? {} : { list: options.sessionsList }),
    },
    get: (name) => {
      if (name === 'remote.session') return remote
      if (name === 'workspaces') return options.workspaces === undefined ? undefined : { list: options.workspaces }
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

/** Map a history source snapshot to plain text for assertions. */
function textsOf(list) {
  return list.map((record) => record.text)
}

/** Let the asynchronous global load settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * Cut one message-aligned backwards page the way DSH's `paginate` does.
 * `maxMessages` counts user and assistant message events, not only prompts.
 */
function pageOf(records, maxMessages, beforeSeq) {
  const end = beforeSeq === undefined ? records.length : Math.min(records.length, beforeSeq)
  let count = 0
  let cut = 0
  for (let index = end - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record.type !== 'event') continue
    const type = record.event.type
    if (type !== 'user/message' && type !== 'assistant/message') continue
    count += 1
    if (count >= maxMessages) {
      cut = index
      break
    }
  }
  return { records: records.slice(cut, end), hasMore: cut > 0 }
}

function remoteOf({ summaries, records, calls = [] }) {
  return {
    async list() {
      calls.push({ method: 'list' })
      return { ok: true, value: { items: summaries } }
    },
    async events(request) {
      calls.push({ method: 'events', request })
      const page = pageOf(records[request.address.sessionId] ?? [], request.maxMessages, request.beforeSeq)
      return { ok: true, value: { cursor: 0, hasMore: page.hasMore, records: page.records } }
    },
  }
}

async function globalHistoryLoads() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now - DAY),
    summary('session-late', now - 2 * DAY),
    summary('session-sub', now - 3 * DAY, { origin: 'subagent' }),
    summary('session-blank', now - 3 * DAY, { blank: true }),
    summary('session-early', now - 4 * DAY),
    summary('session-ancient', now - 40 * DAY),
  ]
  const records = {
    'session-late': recordsOf([
      { text: 'late one', time: now - 2 * DAY },
      { kind: 'assistant', text: 'working', time: now - 2 * DAY + 1 },
      { text: 'late two', time: now - 2 * DAY + 2 },
    ]),
    'session-early': [userEvent('early one', now - 4 * DAY)],
    'session-sub': [userEvent('sub prompt', now - 3 * DAY)],
    'session-blank': [userEvent('blank prompt', now - 3 * DAY)],
    'session-ancient': [userEvent('ancient prompt', now - 40 * DAY)],
  }
  const calls = []
  const remote = remoteOf({ summaries, records, calls })
  const { props, registered } = mount(remote)

  assert.deepEqual(props.globalHistory.getSnapshot(), [], 'the load starts empty')
  await settle()

  assert.deepEqual(
    textsOf(props.globalHistory.getSnapshot()),
    ['early one', 'late one', 'late two'],
    'other sessions only, chronological, blank/subagent/out-of-window skipped, non-user records skipped',
  )
  const eventCalls = calls.filter((call) => call.method === 'events')
  assert.equal(eventCalls.length, 2, 'the current, subagent, blank, and out-of-window sessions are never read')
  for (const call of eventCalls) {
    assert.equal(call.request.address.kind, 'session')
    assert.equal(call.request.maxMessages, PAGE_MESSAGES)
  }

  const binding = {
    eventSource: {
      revision: 1,
      getSnapshot: () => ({
        revision: 1,
        entries: [
          userEvent('late two', now - 2 * DAY + 2, 0),
          userEvent('current one', now, 1),
        ],
      }),
      subscribe: () => () => {},
    },
  }
  const current = mount(remoteOf({ summaries, records, calls: [] }), { binding })
  await settle()
  assert.deepEqual(
    textsOf(recallOf(current.registered, current.props)),
    ['early one', 'late one', 'late two', 'current one'],
    'the merged list stays chronological and keeps the session copy of a repeated prompt last',
  )
}

async function buriedPromptsAreStillLoaded() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now),
    summary('session-buried', now - DAY),
  ]
  // One real prompt followed by a long assistant turn: a 40-message page
  // contains only assistant messages. The loader must page back past them.
  const entries = [{ text: 'buried prompt', time: now - DAY }]
  for (let index = 0; index < 520; index += 1) {
    entries.push({ kind: 'assistant', text: `work ${String(index)}`, time: now - DAY + 1 + index })
  }
  const records = { 'session-buried': recordsOf(entries) }
  const calls = []
  const remote = remoteOf({ summaries, records, calls })
  const { props } = mount(remote)
  await settle()

  assert.deepEqual(textsOf(props.globalHistory.getSnapshot()), ['buried prompt'])
  const eventCalls = calls.filter((call) => call.method === 'events')
  assert.equal(eventCalls.length, 2, 'the loader pages back when a page contains no user prompt')
  assert.ok(eventCalls[1].request.beforeSeq !== undefined, 'the older page pins its exclusive upper seq')
}

async function maxTotalKeepsNewestPrompts() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now),
    summary('session-old', now - 3 * DAY),
    summary('session-mid', now - 2 * DAY),
    summary('session-new', now - DAY),
  ]
  const records = {
    'session-old': [userEvent('old 1', now - 3 * DAY), userEvent('old 2', now - 3 * DAY + 1)],
    'session-mid': [userEvent('mid 1', now - 2 * DAY), userEvent('mid 2', now - 2 * DAY + 1)],
    'session-new': [userEvent('new 1', now - DAY), userEvent('new 2', now - DAY + 1)],
  }
  const { props } = mount(remoteOf({ summaries, records }), {
    config: { global: { maxTotal: 3 } },
  })
  await settle()

  assert.deepEqual(
    textsOf(props.globalHistory.getSnapshot()),
    ['mid 2', 'new 1', 'new 2'],
    'the newest prompts survive the total cap; old sessions cannot consume it first',
  )
}

async function mergeUsesDurableTimeAcrossSessions() {
  const now = Date.now()
  const summaries = [summary('session-current', now - 10 * DAY), summary('session-other', now)]
  const records = { 'session-other': [userEvent('newest elsewhere', now)] }
  const binding = {
    eventSource: {
      revision: 1,
      getSnapshot: () => ({ revision: 1, entries: [userEvent('older local', now - 9 * DAY)] }),
      subscribe: () => () => {},
    },
  }
  const { props, registered } = mount(remoteOf({ summaries, records }), { binding })
  await settle()

  const recalled = textsOf(recallOf(registered, props))
  assert.deepEqual(recalled, ['older local', 'newest elsewhere'], 'global entries newer than local history sort last')
  assert.equal(recalled.at(-1), 'newest elsewhere', 'the newest prompt across sessions is recalled first')
}

async function cacheRefreshesWhenAnotherSessionGetsAPrompt() {
  const now = Date.now()
  const summaries = [summary('session-current', now), summary('session-other', now - DAY)]
  const records = { 'session-other': [userEvent('old other', now - DAY)] }
  const calls = []
  const sessionsList = sessionListStore({ 'session-other': { updatedAt: now - DAY, blank: false } })
  const remote = remoteOf({ summaries, records, calls })
  const { props } = mount(remote, { sessionsList })
  await settle()
  assert.deepEqual(textsOf(props.globalHistory.getSnapshot()), ['old other'])

  const unsubscribe = props.globalHistory.subscribe(() => {})
  records['session-other'].push(userEvent('fresh other', now + 1, 1))
  summaries[1].updatedAt = now + 1
  sessionsList.update({ 'session-other': { updatedAt: now + 1, blank: false } })
  await settle()

  assert.deepEqual(
    textsOf(props.globalHistory.getSnapshot()),
    ['old other', 'fresh other'],
    'a Session activity change refreshes the cached global source',
  )
  unsubscribe()
}

async function disabledAndFailures() {
  const now = Date.now()
  const summaries = [summary('session-current', now), summary('session-other', now - DAY)]
  const records = { 'session-other': [userEvent('other prompt', now - DAY)] }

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
    records: { 'session-other': [userEvent('cached prompt', now - DAY)] },
    calls,
  })
  const { registered, props } = mount(remote)
  props.globalHistory.subscribe(() => {})
  await settle()

  assert.deepEqual(textsOf(props.globalHistory.getSnapshot()), ['cached prompt'])
  assert.equal(calls.filter((call) => call.method === 'list').length, 1)

  const again = registered.config.inject('session-current')
  assert.equal(again.globalHistory, props.globalHistory, 'one bind reuses the cached source')
  await settle()
  assert.equal(calls.filter((call) => call.method === 'list').length, 1, 'no second load for the same session')
}

async function workspaceScopedHistory() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now),
    summary('session-same-workspace', now - DAY),
    summary('session-other-workspace', now - 2 * DAY),
    summary('session-ungrouped', now - 3 * DAY),
  ]
  const records = {
    'session-same-workspace': [userEvent('same workspace prompt', now - DAY)],
    'session-other-workspace': [userEvent('other workspace prompt', now - 2 * DAY)],
    'session-ungrouped': [userEvent('ungrouped prompt', now - 3 * DAY)],
  }
  const workspaces = workspaceStore([
    workspaceOf('workspace-a', ['session-current', 'session-same-workspace']),
    workspaceOf('workspace-b', ['session-other-workspace']),
  ])
  const { props } = mount(remoteOf({ summaries, records }), { workspaces })
  await settle()

  assert.deepEqual(
    textsOf(props.globalHistory.getSnapshot()),
    ['same workspace prompt'],
    'the default scope only recalls Sessions accounted by the current Workspace',
  )
}

async function workspaceScopeDoesNotLeakBetweenGroups() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now),
    summary('session-same-workspace', now - DAY),
    summary('session-other-workspace', now - 2 * DAY),
    summary('session-ungrouped', now - 3 * DAY),
  ]
  const records = {
    'session-same-workspace': [userEvent('same workspace prompt', now - DAY)],
    'session-other-workspace': [userEvent('other workspace prompt', now - 2 * DAY)],
    'session-ungrouped': [userEvent('ungrouped prompt', now - 3 * DAY)],
  }
  const workspaces = workspaceStore([
    workspaceOf('workspace-a', ['session-current', 'session-same-workspace']),
    workspaceOf('workspace-b', ['session-other-workspace']),
  ])
  const scoped = mount(remoteOf({ summaries, records }), { workspaces })
  await settle()
  assert.deepEqual(
    textsOf(scoped.props.globalHistory.getSnapshot()),
    ['same workspace prompt'],
  )

  const global = mount(remoteOf({ summaries, records }), {
    workspaces,
    config: { global: { scope: 'global' } },
  })
  await settle()
  assert.deepEqual(
    textsOf(global.props.globalHistory.getSnapshot()),
    ['ungrouped prompt', 'other workspace prompt', 'same workspace prompt'],
    'scope: global restores the cross-workspace list',
  )

  const ungroupedSummaries = [
    summary('session-current-ungrouped', now),
    summary('session-same-workspace', now - DAY),
    summary('session-ungrouped', now - 3 * DAY),
  ]
  const ungroupedRecords = {
    'session-same-workspace': [userEvent('same workspace prompt', now - DAY)],
    'session-ungrouped': [userEvent('ungrouped prompt', now - 3 * DAY)],
  }
  const ungrouped = mount(remoteOf({ summaries: ungroupedSummaries, records: ungroupedRecords }), {
    workspaces,
    sessionId: 'session-current-ungrouped',
  })
  await settle()
  assert.deepEqual(
    textsOf(ungrouped.props.globalHistory.getSnapshot()),
    ['ungrouped prompt'],
    'a Session outside every Workspace only recalls other ungrouped Sessions',
  )
}

async function workspaceMembershipChangeRefreshesCache() {
  const now = Date.now()
  const summaries = [
    summary('session-current', now),
    summary('session-other', now - DAY),
    summary('session-elsewhere', now - 2 * DAY),
  ]
  const records = {
    'session-other': [userEvent('moved prompt', now - DAY)],
    'session-elsewhere': [userEvent('elsewhere prompt', now - 2 * DAY)],
  }
  const workspaces = workspaceStore([
    workspaceOf('workspace-a', ['session-current']),
    workspaceOf('workspace-b', ['session-other', 'session-elsewhere']),
  ])
  const { props } = mount(remoteOf({ summaries, records }), { workspaces })
  const unsubscribe = props.globalHistory.subscribe(() => {})
  await settle()
  assert.deepEqual(textsOf(props.globalHistory.getSnapshot()), [], 'no same-Workspace history yet')

  workspaces.update([
    workspaceOf('workspace-a', ['session-current', 'session-other']),
    workspaceOf('workspace-b', ['session-elsewhere']),
  ])
  await settle()
  assert.deepEqual(
    textsOf(props.globalHistory.getSnapshot()),
    ['moved prompt'],
    'moving a Session into the current Workspace refreshes the cached list',
  )
  unsubscribe()
}

await globalHistoryLoads()
await buriedPromptsAreStillLoaded()
await maxTotalKeepsNewestPrompts()
await mergeUsesDurableTimeAcrossSessions()
await cacheRefreshesWhenAnotherSessionGetsAPrompt()
await disabledAndFailures()
await loadIsCachedPerSession()
await workspaceScopedHistory()
await workspaceScopeDoesNotLeakBetweenGroups()
await workspaceMembershipChangeRefreshesCache()
console.log('composer-history: global history tests passed')
