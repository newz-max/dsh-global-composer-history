/**
 * Composer history recall.
 *
 * Adds ArrowUp / ArrowDown recall of previously sent user messages to the DSH
 * composer input box. The behavior is scoped to the composer's own
 * contenteditable (`[data-composer-input]` inside the `[data-composer-card]`
 * that owns this entry), so no other region or control is affected. The
 * composer's existing input, submit, and command-menu logic is left untouched:
 * recall only runs when the trigger menu is closed and the input is in its
 * normal editable phase, and it only rewrites the draft text.
 *
 * The recall list is layered from two sources:
 *
 *  - Session history: the current session's own direct user prompts, derived
 *    live from the retained Session binding's event window (`user/message`
 *    events whose `source.kind === 'user'`).
 *  - Cross-session history: direct user prompts from recent *other* sessions,
 *    loaded through the Client session controller's Remote surface
 *    (`session.list` to enumerate candidates, then paged `session.events`
 *    reads for each). By default the candidates are restricted to the current
 *    Session's Workspace, so a workspace only recalls prompts sent in that
 *    same workspace; `scope: 'global'` restores the older cross-workspace
 *    behavior. Global and session records are merged by durable message time,
 *    so the newest prompt is recalled first. The cache refreshes when another
 *    Session reports new user activity or the Workspace membership changes.
 *    Cross-session history is a supplement: when it is unavailable, empty, or
 *    disabled, recall falls back to the session-only behavior.
 *
 * The Client module registers one entry into the existing
 * `conversation.input.overlay` slot. That slot already lives inside the
 * composer card and is session-scoped, so the entry receives the standard
 * `useInput` / `inputActions` seats and the session id. From the session id it
 * resolves the retained Session binding's event window and derives the
 * chronological list of direct user prompts, resolves the input-trigger
 * controller's menu store to stay out of the way while a candidate menu is
 * open, and starts the bounded cross-session history load.
 *
 * Cross-session history bounds are built into this module (`GLOBAL_DEFAULTS`):
 * `enabled`, `scope`, `maxSessions`, `maxMessagesPerSession`, `maxTotal`, and
 * `windowDays`. A composition that supplies the plugin's `config.global` may
 * override them, but the Client boot graph carries no patch config, so the
 * built-in values are the effective ones; edit `GLOBAL_DEFAULTS` to change the
 * bounds.
 */
window.__ModuleLoader__.load({
  id: 'dsh-global-composer-history',
  factory(require) {
    const React = require('react');

    // ---- read-only sources -------------------------------------------------

    const EMPTY_HISTORY = [];
    const ABSENT_HISTORY = {
      getSnapshot: () => EMPTY_HISTORY,
      subscribe: () => () => {},
    };
    const GLOBAL_EMPTY = [];
    const GLOBAL_ABSENT = {
      getSnapshot: () => GLOBAL_EMPTY,
      subscribe: () => () => {},
    };

    /** Bound on the number of distinct session binds whose global load is cached. */
    const GLOBAL_CACHE_LIMIT = 16;
    const globalLoadCache = new Map();

    /**
     * Derive the ordered list of direct user prompts from one session event
     * window. Only `user/message` events produced by the user (source kind
     * `user`) are recalled; injected context, goal continuations, and other
     * producers keep their own source kinds and are skipped.
     *
     * Each record keeps the durable event time so histories from different
     * sessions can be merged chronologically instead of by layer.
     */
    function extractHistory(entries) {
      const list = [];
      if (!Array.isArray(entries)) return list;
      for (const entry of entries) {
        if (entry === null || entry === undefined) continue;
        const record = entry;
        if (record.type !== 'event' || record.event === null || record.event === undefined) continue;
        const event = record.event;
        if (event.type !== 'user/message') continue;
        const source = event.data && event.data.source;
        if (source === null || source === undefined || source.kind !== 'user') continue;
        const text = textOf(event.data && event.data.content);
        if (text !== '') {
          list.push({
            text,
            time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : 0,
          });
        }
      }
      return list;
    }

    /** Join the plain-text blocks of one message content list. */
    function textOf(content) {
      if (!Array.isArray(content)) return '';
      const parts = [];
      for (const block of content) {
        if (block === null || block === undefined) continue;
        if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
      return parts.join('\n');
    }

    /**
     * Wrap a session event source as a stable snapshot source of the derived
     * history list. The derived array is cached by the event window revision so
     * repeated `getSnapshot` calls return the same reference until the window
     * changes, which keeps `useSyncExternalStore` from re-rendering on every
     * read.
     */
    function historySourceOf(eventSource) {
      let cache = { revision: -1, value: EMPTY_HISTORY };
      return {
        getSnapshot: () => {
          const window = eventSource.getSnapshot();
          if (window.revision === cache.revision) return cache.value;
          cache = { revision: window.revision, value: extractHistory(window.entries) };
          return cache.value;
        },
        subscribe: (listener) => eventSource.subscribe(listener),
      };
    }

    /** Return the trigger controller's menu store, or undefined when absent. */
    function menuStoreOf(controller) {
      if (controller === undefined || controller === null) return undefined;
      return controller.menu;
    }

    // ---- global history -----------------------------------------------------

    /** Built-in global-history bounds; edit here when the defaults must change. */
    const GLOBAL_DEFAULTS = {
      enabled: true,
      scope: 'workspace',
      maxSessions: 5,
      maxMessagesPerSession: 40,
      maxTotal: 50,
      windowDays: 30,
    };

    /**
     * Message events read per `session.events` call. `maxMessages` counts every
     * user and assistant message in the Session log, not just the user prompts
     * this module keeps, so one page can contain no recallable prompt at all
     * (long assistant turns and injected context fill it). The loader pages
     * backwards until it collects enough prompts or reaches this safety bound.
     */
    const GLOBAL_PAGE_MESSAGES = 500;
    const GLOBAL_MAX_PAGES_PER_SESSION = 10;

    /**
     * Normalize the plugin's `config.global` object into a clamped, always-valid
     * bound set. Missing or malformed values fall back to `GLOBAL_DEFAULTS`, so a
     * bad config never breaks recall.
     */
    function normalizeGlobalOptions(raw) {
      const source = raw !== null && raw !== undefined && typeof raw === 'object' ? raw : {};
      const intOf = (value, fallback, min, max) => {
        const n = Number(value);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, Math.trunc(n)));
      };
      const defaultScope = GLOBAL_DEFAULTS.scope === 'global' ? 'global' : 'workspace';
      return {
        enabled: typeof source.enabled === 'boolean' ? source.enabled : GLOBAL_DEFAULTS.enabled !== false,
        scope: source.scope === 'workspace' || source.scope === 'global' ? source.scope : defaultScope,
        maxSessions: intOf(source.maxSessions, GLOBAL_DEFAULTS.maxSessions, 1, 50),
        maxMessagesPerSession: intOf(source.maxMessagesPerSession, GLOBAL_DEFAULTS.maxMessagesPerSession, 1, 200),
        maxTotal: intOf(source.maxTotal, GLOBAL_DEFAULTS.maxTotal, 1, 200),
        windowDays: intOf(source.windowDays, GLOBAL_DEFAULTS.windowDays, 1, 3650),
      };
    }

    /**
     * Read one Session's latest direct user prompts. `session.events` pages
     * backwards over message-aligned event windows, but `maxMessages` counts
     * assistant messages and injected `user/message` context too, so a single
     * page is often not enough to include even the latest real prompt. Keep
     * paging until enough prompts are collected or the safety bound is hit;
     * `beforeSeq` is the exclusive upper offset of the next older page.
     */
    async function loadSessionHistory(sessionId, options, remoteSession) {
      const collected = [];
      let beforeSeq;
      for (let pageIndex = 0; pageIndex < GLOBAL_MAX_PAGES_PER_SESSION; pageIndex += 1) {
        let page;
        try {
          const request = {
            address: { kind: 'session', sessionId },
            maxMessages: GLOBAL_PAGE_MESSAGES,
          };
          if (beforeSeq !== undefined) request.beforeSeq = beforeSeq;
          const read = await remoteSession.events(request);
          page = read !== null && read !== undefined && read.ok ? read.value : undefined;
        } catch (_error) {
          page = undefined;
        }
        if (page === undefined || !Array.isArray(page.records)) break;

        const records = extractHistory(page.records);
        if (records.length > 0) collected.unshift(...records);
        if (collected.length >= options.maxMessagesPerSession) break;
        if (page.hasMore !== true) break;

        const first = page.records[0];
        const firstEvent = first !== null && first !== undefined && first.type === 'event' ? first.event : undefined;
        const seq = firstEvent !== null && firstEvent !== undefined && typeof firstEvent.seq === 'number' ? firstEvent.seq : undefined;
        if (seq === undefined || seq <= 0) break;
        beforeSeq = seq;
      }
      return collected.slice(-options.maxMessagesPerSession);
    }

    /**
     * Load the bounded, chronological list of direct user prompts from recent
     * other sessions. `session.list` enumerates candidates ordered by latest
     * user-message activity; blank sessions are skipped because they can never
     * contribute a prompt and would otherwise consume the candidate budget.
     * Records are merged by durable event time, then trimmed to the newest
     * `maxTotal` entries; the previous implementation filled the budget from
     * the oldest session first, which could drop every recent prompt.
     */
    function loadGlobalHistory(sessionId, options, remoteSession, workspacesList) {
      return (async () => {
        const now = Date.now();
        const windowStart = now - options.windowDays * 86400000;
        const workspaceScope = options.scope === 'workspace'
          ? workspaceScopeOf(workspacesList, sessionId)
          : undefined;

        let summaries;
        try {
          const listed = await remoteSession.list({});
          summaries = listed !== null && listed !== undefined && listed.ok ? listed.value.items : undefined;
        } catch (_error) {
          summaries = undefined;
        }
        if (!Array.isArray(summaries)) return GLOBAL_EMPTY;

        const candidates = [];
        for (const summary of summaries) {
          if (summary === null || summary === undefined) continue;
          const id = summary.sessionId;
          if (typeof id !== 'string' || id === '' || id === sessionId) continue;
          if (summary.origin === 'subagent') continue;
          if (summary.blank === true) continue;
          if (workspaceScope !== undefined) {
            if (workspaceScope.kind === 'workspace' && !workspaceScope.memberIds.has(id)) continue;
            if (workspaceScope.kind === 'ungrouped' && workspaceScope.allMemberIds.has(id)) continue;
          }
          const updatedAt = typeof summary.updatedAt === 'number' ? summary.updatedAt : 0;
          if (updatedAt < windowStart) continue;
          candidates.push({ id, updatedAt });
        }
        if (candidates.length === 0) return GLOBAL_EMPTY;
        candidates.sort((left, right) => right.updatedAt - left.updatedAt);

        const selected = candidates.slice(0, options.maxSessions);
        // Read candidates concurrently: the sequential version delayed the
        // ready list by one round trip per Session, which is what made a new
        // prompt appear to reach global history only after a visible lag.
        const histories = await Promise.all(
          selected.map((candidate) => loadSessionHistory(candidate.id, options, remoteSession)),
        );
        const collected = [];
        for (const [index, records] of histories.entries()) {
          const candidate = selected[index];
          for (const record of records) {
            collected.push({
              text: record.text,
              // Event time is authoritative; a synthetic fallback keeps
              // older/offline records ordered by their Session activity.
              time: record.time > 0 ? record.time : candidate.updatedAt,
            });
          }
        }

        // Merge by durable time so the last entry is the newest prompt across
        // all selected Sessions, not merely the newest entry of one layer.
        collected.sort((left, right) => left.time - right.time);

        // Keep the latest occurrence of duplicated text.
        const latestByText = new Map();
        for (const record of collected) latestByText.set(record.text, record);
        let unique = [...latestByText.values()].sort((left, right) => left.time - right.time);
        if (unique.length > options.maxTotal) unique = unique.slice(unique.length - options.maxTotal);
        return unique.length === 0 ? GLOBAL_EMPTY : unique;
      })();
    }

    /**
     * Read the Workspace Controller snapshot, or undefined when the Workspace
     * projection is absent or not yet readable.
     */
    function workspaceSnapshotOf(workspacesList) {
      if (workspacesList === undefined || workspacesList === null
        || typeof workspacesList.getSnapshot !== 'function') return undefined;
      try {
        return workspacesList.getSnapshot();
      } catch (_error) {
        return undefined;
      }
    }

    /**
     * Resolve the Workspace group that owns one Session. A Session accounted by
     * a Workspace recalls only that Workspace's Sessions; a Session outside
     * every Workspace recalls only the other ungrouped Sessions. `undefined`
     * means the Workspace projection is unavailable or still loading, so the
     * loader keeps the historical cross-workspace behavior until it is ready.
     */
    function workspaceScopeOf(workspacesList, sessionId) {
      const snapshot = workspaceSnapshotOf(workspacesList);
      if (snapshot === undefined || snapshot.phase !== 'ready' || !Array.isArray(snapshot.items)) return undefined;
      const allMemberIds = new Set();
      let owner;
      for (const workspace of snapshot.items) {
        if (workspace === null || workspace === undefined || !Array.isArray(workspace.sessionIds)) continue;
        for (const id of workspace.sessionIds) allMemberIds.add(id);
        if (owner === undefined && workspace.sessionIds.includes(sessionId)) owner = workspace;
      }
      if (owner !== undefined) {
        return { kind: 'workspace', workspaceId: owner.workspaceId, memberIds: new Set(owner.sessionIds) };
      }
      return { kind: 'ungrouped', allMemberIds };
    }

    /**
     * Fingerprint the Workspace membership relevant to one Session. A Workspace
     * membership change must invalidate the cached cross-session list just as a
     * new prompt does, otherwise a move between Workspaces would keep serving
     * the previous scope.
     */
    function workspaceScopeSignature(workspacesList, sessionId) {
      const snapshot = workspaceSnapshotOf(workspacesList);
      if (snapshot === undefined) return '';
      const phase = typeof snapshot.phase === 'string' ? snapshot.phase : '';
      if (phase !== 'ready') return `phase:${phase}`;
      const scope = workspaceScopeOf(workspacesList, sessionId);
      if (scope === undefined) return `phase:${phase}`;
      if (scope.kind === 'workspace') {
        return `workspace:${scope.workspaceId}:${[...scope.memberIds].join(',')}`;
      }
      return `ungrouped:${[...scope.allMemberIds].join(',')}`;
    }

    /**
     * Fingerprint the activity of every Session except the current one. A new
     * user prompt changes its Session row's `updatedAt` (fed by the Host's
     * `api-session/activity` event), so comparing this signature tells a cached
     * global-history source when it must reload instead of serving records from
     * before the latest prompt.
     */
    function sessionListSignature(sessionsList, sessionId) {
      if (sessionsList === undefined || sessionsList === null || typeof sessionsList.getSnapshot !== 'function') return '';
      let snapshot;
      try {
        snapshot = sessionsList.getSnapshot();
      } catch (_error) {
        return '';
      }
      if (snapshot === null || snapshot === undefined || !Array.isArray(snapshot.ids)
        || snapshot.byId === null || typeof snapshot.byId !== 'object') return '';
      const parts = [];
      for (const id of snapshot.ids) {
        if (id === sessionId) continue;
        const row = snapshot.byId[id];
        if (row === null || row === undefined) continue;
        const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : 0;
        parts.push(`${id}:${updatedAt}:${row.blank === true ? 1 : 0}`);
      }
      return parts.join('|');
    }

    /**
     * Return a stable snapshot source for one session's global history. The
     * source loads on creation, reloads when the activity signature of the
     * other Sessions changes, and reloads on subscribe when its cached snapshot
     * predates the current list. When global history is disabled or the Remote
     * surface is absent, an always-empty source is returned. The cache is
     * bounded so a long session-switch history cannot grow without limit.
     */
    function globalHistorySourceFor(sessionId, options, remoteSession, sessionsList, workspacesList) {
      if (options.enabled === false || remoteSession === undefined || sessionId === undefined) {
        return GLOBAL_ABSENT;
      }
      const cached = globalLoadCache.get(sessionId);
      if (cached !== undefined) {
        cached.options = options;
        cached.remoteSession = remoteSession;
        cached.sessionsList = sessionsList;
        cached.workspacesList = workspacesList;
        return cached.source;
      }

      const entry = {
        sessionId,
        options,
        remoteSession,
        sessionsList,
        workspacesList,
        listeners: new Set(),
        published: GLOBAL_EMPTY,
        signature: sessionListSignature(sessionsList, sessionId),
        workspaceSignature: workspaceScopeSignature(workspacesList, sessionId),
        loading: false,
        rerun: false,
        loaded: false,
        source: undefined,
        refresh: undefined,
      };
      const refresh = () => {
        entry.signature = sessionListSignature(entry.sessionsList, sessionId);
        entry.workspaceSignature = workspaceScopeSignature(entry.workspacesList, sessionId);
        if (entry.loading) {
          entry.rerun = true;
          return;
        }
        entry.loading = true;
        void loadGlobalHistory(sessionId, entry.options, entry.remoteSession, entry.workspacesList).then(
          (list) => {
            entry.loading = false;
            entry.loaded = true;
            entry.published = list;
            for (const listener of entry.listeners) listener();
            if (entry.rerun) {
              entry.rerun = false;
              refresh();
            }
          },
          () => {
            // Global history is a best-effort supplement; keep any previous
            // snapshot and retry on the next activity change or subscribe.
            entry.loading = false;
            if (entry.rerun) {
              entry.rerun = false;
              refresh();
            }
          },
        );
      };
      entry.refresh = refresh;
      entry.source = {
        getSnapshot: () => entry.published,
        subscribe: (listener) => {
          entry.listeners.add(listener);
          const current = sessionListSignature(entry.sessionsList, sessionId);
          const currentWorkspace = workspaceScopeSignature(entry.workspacesList, sessionId);
          if ((!entry.loaded && !entry.loading)
            || (entry.loaded && (entry.signature !== current || entry.workspaceSignature !== currentWorkspace))) {
            refresh();
          }
          return () => { entry.listeners.delete(listener); };
        },
      };
      globalLoadCache.set(sessionId, entry);
      refresh();
      if (globalLoadCache.size > GLOBAL_CACHE_LIMIT) {
        for (const [key, value] of globalLoadCache) {
          if (key !== sessionId && value.listeners.size === 0) {
            globalLoadCache.delete(key);
            break;
          }
        }
      }
      return entry.source;
    }

    /**
     * Merge global history with the current session's history by durable time.
     * The current session is not necessarily the newest activity: after
     * switching workspaces, another Session may hold a prompt newer than every
     * local one, so a layer-concatenation merge would put the wrong entry last
     * (and recall it first). The session copy of a repeated prompt wins ties,
     * matching the previous behavior. An empty side returns the other side's
     * reference unchanged so the snapshot stays stable.
     */
    function mergeHistory(globalList, sessionList) {
      if (globalList.length === 0) return sessionList;
      if (sessionList.length === 0) return globalList;
      const merged = [];
      let globalIndex = 0;
      let sessionIndex = 0;
      while (globalIndex < globalList.length && sessionIndex < sessionList.length) {
        if (globalList[globalIndex].time <= sessionList[sessionIndex].time) {
          merged.push(globalList[globalIndex]);
          globalIndex += 1;
        } else {
          merged.push(sessionList[sessionIndex]);
          sessionIndex += 1;
        }
      }
      while (globalIndex < globalList.length) merged.push(globalList[globalIndex++]);
      while (sessionIndex < sessionList.length) merged.push(sessionList[sessionIndex++]);

      const latestByText = new Map();
      for (const record of merged) latestByText.set(record.text, record);
      if (latestByText.size === merged.length) return merged;
      return [...latestByText.values()].sort((left, right) => left.time - right.time);
    }

    // ---- component ---------------------------------------------------------

    function ComposerHistory(props) {
      const { useInput, inputActions, history, globalHistory, menuStore } = props;
      const anchorRef = React.useRef(null);
      const indexRef = React.useRef(-1);
      const savedDraftRef = React.useRef('');
      const draftRef = React.useRef('');

      const input = useInput((state) => state);
      const draft = input === undefined ? '' : input.draft;
      const editable = input !== undefined && input.phase === 'plain';
      draftRef.current = draft;

      const historyList = React.useSyncExternalStore(
        history.subscribe,
        history.getSnapshot,
        history.getSnapshot,
      );
      const globalList = React.useSyncExternalStore(
        globalHistory.subscribe,
        globalHistory.getSnapshot,
        globalHistory.getSnapshot,
      );
      const recallList = React.useMemo(
        () => mergeHistory(globalList, historyList),
        [globalList, historyList],
      );
      // Keep the latest history reachable from the once-attached listener without
      // re-attaching it on every history change. The trigger menu store is read
      // directly in the handler, so its open state is always current.
      const historyRef = React.useRef(recallList);
      historyRef.current = recallList;

      React.useEffect(() => {
        if (!editable || inputActions === undefined) return undefined;
        const anchor = anchorRef.current;
        if (anchor === null) return undefined;
        const card = anchor.closest('[data-composer-card]');
        if (!(card instanceof HTMLElement)) return undefined;

        const onKeyDown = (event) => {
          // Only keys typed into this composer's own input box.
          const target = event.target;
          if (!(target instanceof Element) || target.closest('[data-composer-input]') === null) return;

          // Any other key ends an active recall.
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
            indexRef.current = -1;
            return;
          }
          if (event.defaultPrevented) return;
          // IME composition owns the arrow keys while it is active.
          if (event.isComposing || event.keyCode === 229) return;
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          // Leave the arrow keys to the open candidate menu.
          if (menuStore !== undefined && menuStore.getSnapshot().open) return;

          const list = historyRef.current;
          if (list.length === 0) return;

          if (event.key === 'ArrowUp') {
            let next;
            if (indexRef.current === -1) {
              savedDraftRef.current = draftRef.current;
              next = list.length - 1;
            } else if (indexRef.current > 0) {
              next = indexRef.current - 1;
            } else {
              // Already at the oldest record: hold position, no caret move.
              next = indexRef.current;
            }
            const nextRecord = list[next];
            if (nextRecord === undefined) {
              indexRef.current = -1;
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (indexRef.current !== next || draftRef.current !== nextRecord.text) {
              indexRef.current = next;
              inputActions.setDraft(nextRecord.text);
            }
          } else {
            if (indexRef.current === -1) return;
            if (indexRef.current < list.length - 1) {
              const next = indexRef.current + 1;
              const nextRecord = list[next];
              if (nextRecord === undefined) {
                indexRef.current = -1;
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              indexRef.current = next;
              inputActions.setDraft(nextRecord.text);
            } else {
              event.preventDefault();
              event.stopPropagation();
              indexRef.current = -1;
              inputActions.setDraft(savedDraftRef.current);
            }
          }
        };

        card.addEventListener('keydown', onKeyDown, true);
        return () => card.removeEventListener('keydown', onKeyDown, true);
      }, [editable, inputActions]);

      // A draft that is not the recalled entry ends the recall.
      React.useEffect(() => {
        const current = indexRef.current === -1 ? undefined : recallList[indexRef.current];
        if (indexRef.current !== -1 && (current === undefined || draft !== current.text)) {
          indexRef.current = -1;
        }
      }, [draft, recallList]);

      return React.createElement('span', {
        ref: anchorRef,
        'aria-hidden': true,
        style: { display: 'none' },
      });
    }

    return {
      inject: ['slots', 'sessions', 'workspaces', 'remote', 'remote.session'],
      apply(ctx, config) {
        const sessions = ctx.sessions;
        const sessionsList = sessions === undefined || sessions === null ? undefined : sessions.list;
        const workspaces = ctx.get('workspaces');
        const workspacesList = workspaces === undefined || workspaces === null ? undefined : workspaces.list;
        const inputTriggers = ctx.get('inputTriggers');
        const remoteSession = ctx.get('remote.session');
        const options = normalizeGlobalOptions(config && config.global);

        // Drop cached global loads when the plugin unloads.
        ctx.effect(() => () => { globalLoadCache.clear(); });

        // Refresh any visible global-history source when another Session gets a
        // new user prompt. The Session list's `updatedAt` is advanced by the
        // Host's `api-session/activity` event, so this closes the stale-cache
        // window that previously persisted until a plugin reload.
        ctx.effect(() => {
          if (sessionsList === undefined || sessionsList === null || typeof sessionsList.subscribe !== 'function') {
            return () => {};
          }
          return sessionsList.subscribe(() => {
            for (const entry of globalLoadCache.values()) {
              if (entry.listeners.size === 0) continue;
              if (entry.signature !== sessionListSignature(sessionsList, entry.sessionId)) entry.refresh();
            }
          });
        });

        // Refresh visible sources when Workspace membership changes. The
        // Workspace projection can arrive after the first list load, and a
        // Session can be added to or removed from a Workspace at any time.
        ctx.effect(() => {
          if (workspacesList === undefined || workspacesList === null || typeof workspacesList.subscribe !== 'function') {
            return () => {};
          }
          return workspacesList.subscribe(() => {
            for (const entry of globalLoadCache.values()) {
              if (entry.listeners.size === 0) continue;
              if (entry.workspaceSignature !== workspaceScopeSignature(workspacesList, entry.sessionId)) entry.refresh();
            }
          });
        });

        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'composer-history',
          order: 0,
          inject: (sessionId) => {
            const actx = sessions.scope(sessionId);
            const binding = sessions.binding(sessionId);
            let controller;
            if (actx !== undefined && inputTriggers !== undefined) {
              try {
                controller = inputTriggers.sessionOf(actx);
              } catch (_error) {
                // The scope may have been disposed between the two lookups; a
                // missing controller only means no menu can be open, so the
                // recall still runs with the menu treated as closed.
                controller = undefined;
              }
            }
            return {
              history: binding !== undefined ? historySourceOf(binding.eventSource) : ABSENT_HISTORY,
              globalHistory: globalHistorySourceFor(sessionId, options, remoteSession, sessionsList, workspacesList),
              menuStore: menuStoreOf(controller),
            };
          },
        }, ComposerHistory));
      },
    };
  },
});
