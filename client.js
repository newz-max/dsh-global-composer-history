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
 *  - Global history: direct user prompts from recent *other* sessions, loaded
 *    once per session bind through the Client session controller's Remote
 *    surface (`session.list` to enumerate candidates, then `session.events`
 *    for each). Global records are placed *before* the current session's
 *    records, so the merged list stays chronological and the current session's
 *    prompts (the newest) are recalled first. Global history is a supplement:
 *    when it is unavailable, empty, or disabled, recall falls back to the
 *    session-only behavior.
 *
 * The Client module registers one entry into the existing
 * `conversation.input.overlay` slot. That slot already lives inside the
 * composer card and is session-scoped, so the entry receives the standard
 * `useInput` / `inputActions` seats and the session id. From the session id it
 * resolves the retained Session binding's event window and derives the
 * chronological list of direct user prompts, resolves the input-trigger
 * controller's menu store to stay out of the way while a candidate menu is
 * open, and starts the bounded global-history load.
 *
 * Global-history bounds are built into this module (`GLOBAL_DEFAULTS`):
 * `enabled`, `maxSessions`, `maxMessagesPerSession`, `maxTotal`, and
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
        if (text !== '') list.push(text);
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
      maxSessions: 5,
      maxMessagesPerSession: 40,
      maxTotal: 50,
      windowDays: 30,
    };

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
      return {
        enabled: source.enabled !== false,
        maxSessions: intOf(source.maxSessions, GLOBAL_DEFAULTS.maxSessions, 1, 50),
        maxMessagesPerSession: intOf(source.maxMessagesPerSession, GLOBAL_DEFAULTS.maxMessagesPerSession, 1, 200),
        maxTotal: intOf(source.maxTotal, GLOBAL_DEFAULTS.maxTotal, 1, 200),
        windowDays: intOf(source.windowDays, GLOBAL_DEFAULTS.windowDays, 1, 3650),
      };
    }

    /**
     * Load the bounded, chronological list of direct user prompts from recent
     * other sessions. `session.list` enumerates candidates (newest activity
     * first); each candidate is read with one `session.events` page. Every step
     * degrades to an empty list on failure so recall never blocks on global
     * history.
     */
    function loadGlobalHistory(sessionId, options, remoteSession) {
      return (async () => {
        const now = Date.now();
        const windowStart = now - options.windowDays * 86400000;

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
          const updatedAt = typeof summary.updatedAt === 'number' ? summary.updatedAt : 0;
          if (updatedAt < windowStart) continue;
          candidates.push(id);
          if (candidates.length >= options.maxSessions) break;
        }
        if (candidates.length === 0) return GLOBAL_EMPTY;

        // `session.list` orders by newest activity. The cap above keeps the most
        // recent sessions; walking them oldest-first here makes the concatenated
        // global list chronological, so the merged recall list stays chronological
        // as well (global first, current session last).
        candidates.reverse();

        const collected = [];
        for (const id of candidates) {
          let page;
          try {
            const read = await remoteSession.events({
              address: { kind: 'session', sessionId: id },
              maxMessages: options.maxMessagesPerSession,
            });
            page = read !== null && read !== undefined && read.ok ? read.value : undefined;
          } catch (_error) {
            page = undefined;
          }
          if (page === undefined || !Array.isArray(page.records)) continue;
          for (const text of extractHistory(page.records)) {
            if (collected.length >= options.maxTotal) break;
            collected.push(text);
          }
          if (collected.length >= options.maxTotal) break;
        }

        // Deduplicate by exact text, preserving first-seen order.
        const seen = new Set();
        const unique = [];
        for (const text of collected) {
          if (seen.has(text)) continue;
          seen.add(text);
          unique.push(text);
        }
        if (unique.length > options.maxTotal) return unique.slice(unique.length - options.maxTotal);
        return unique;
      })();
    }

    /**
     * Return a stable snapshot source for one session's global history, loading
     * it once and caching the result by session id. When global history is
     * disabled or the Remote surface is absent, an always-empty source is
     * returned. The cache is bounded so a long session-switch history cannot
     * grow without limit.
     */
    function globalHistorySourceFor(sessionId, options, remoteSession) {
      if (options.enabled === false || remoteSession === undefined || sessionId === undefined) {
        return GLOBAL_ABSENT;
      }
      const cached = globalLoadCache.get(sessionId);
      if (cached !== undefined) return cached;

      const listeners = new Set();
      let published = GLOBAL_EMPTY;
      const source = {
        getSnapshot: () => published,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
      void loadGlobalHistory(sessionId, options, remoteSession).then(
        (list) => {
          published = list;
          for (const listener of listeners) listener();
        },
        () => {
          // Global history is a best-effort supplement; leave it empty.
        },
      );
      globalLoadCache.set(sessionId, source);
      if (globalLoadCache.size > GLOBAL_CACHE_LIMIT) {
        const oldest = globalLoadCache.keys().next().value;
        if (oldest !== undefined) globalLoadCache.delete(oldest);
      }
      return source;
    }

    /**
     * Merge global history (older) with the current session's history (newer)
     * into one chronological list. The session copy of a repeated prompt is the
     * newer occurrence, so the global copy is dropped and the session copy keeps
     * its place at the end of the list. An empty side returns the other side's
     * reference unchanged so the snapshot stays stable.
     */
    function mergeHistory(globalList, sessionList) {
      if (globalList.length === 0) return sessionList;
      if (sessionList.length === 0) return globalList;
      const sessionTexts = new Set(sessionList);
      const remaining = globalList.filter((text) => !sessionTexts.has(text));
      if (remaining.length === 0) return sessionList;
      return remaining.concat(sessionList);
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
            event.preventDefault();
            event.stopPropagation();
            if (indexRef.current !== next || draftRef.current !== list[next]) {
              indexRef.current = next;
              inputActions.setDraft(list[next]);
            }
          } else {
            if (indexRef.current === -1) return;
            if (indexRef.current < list.length - 1) {
              const next = indexRef.current + 1;
              event.preventDefault();
              event.stopPropagation();
              indexRef.current = next;
              inputActions.setDraft(list[next]);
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
        if (indexRef.current !== -1 && draft !== recallList[indexRef.current]) {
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
      inject: ['slots', 'sessions', 'remote', 'remote.session'],
      apply(ctx, config) {
        const sessions = ctx.sessions;
        const inputTriggers = ctx.get('inputTriggers');
        const remoteSession = ctx.get('remote.session');
        const options = normalizeGlobalOptions(config && config.global);

        // Drop cached global loads when the plugin unloads.
        ctx.effect(() => () => { globalLoadCache.clear(); });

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
              globalHistory: globalHistorySourceFor(sessionId, options, remoteSession),
              menuStore: menuStoreOf(controller),
            };
          },
        }, ComposerHistory));
      },
    };
  },
});
