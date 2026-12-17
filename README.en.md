# DSH Composer History

Press **↑ / ↓** in the DSH composer to recall messages you have already sent. By default recall stays inside the **current workspace**, so prompts from other workspaces never leak in; a cross-workspace global mode is still available.

## Features

| Capability | What it does |
| --- | --- |
| **↑ steps back** | On an empty composer, **↑** refills the most recent sent message; keep pressing to walk further back and stop at the oldest record |
| **↓ restores the draft** | **↓** walks forward; passing the newest record restores the draft you were typing before recall started |
| **Workspace-scoped recall** | By default, prompts from up to 5 other sessions in the current workspace active within 30 days merge into the same list, so a previous instruction survives a topic switch without crossing workspaces |
| **Optional global mode** | Set `GLOBAL_DEFAULTS.scope = 'global'` to restore the old cross-workspace history |
| **Never fights input** | Typing, switching sessions, opening the `/` menu, or composing with an IME hands the arrow keys back untouched |
| **No change to existing behavior** | When cross-session history is unavailable, empty, or disabled, recall falls back to session-only and the composer behaves exactly as before |

## Usage

1. With an empty composer, press **↑** — the last sent message is refilled and your current draft is stashed.
2. Keep pressing **↑** to walk back; press **↓** to walk forward, and going past the newest record restores the draft.
3. Works out of the box — no configuration needed.

![Arrow-key recall of earlier messages](docs/preview.svg)

## Install

**Market**: DSH Desktop → Plugins → Discover → Add catalog source, point it at a catalog that indexes this package (for example `https://cdn.dsh.so/market/index.json`), then search for `dsh-global-composer-history`.

**CLI**:

```bash
dsh plugin --profile desktop add dsh-global-composer-history
```

Bundle composition happens at startup, so fully quit DSH and start it again; reloading the page is not enough.

## Where the list comes from

Two layers are merged in chronological order:

| Layer | Source | Notes |
| --- | --- | --- |
| Session history | The current session's event window (`user/message` with `source.kind === 'user'`) | Derived live |
| Cross-session history | Recent **other** sessions in the current Workspace | Loaded via `remote.session`: `session.list` enumerates candidates, `ctx.workspaces` `sessionIds` keeps only the current Workspace, and `session.events` pages backwards for user prompts; cached results refresh when another session reports new user activity or Workspace membership changes |

Both layers are merged into one timeline by durable message time, not by layer order. Duplicate text keeps the newest occurrence. Cross-session history is a supplement, not a replacement: losing any part only shortens the list. A Session outside every Workspace only merges other ungrouped Sessions.

## Limits

The bounds live in `GLOBAL_DEFAULTS` inside `client.js` — the Client boot graph carries only `id`/`inject`/`immediately`, so `config` from `cordis.patch.yml` never reaches the Client half:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set to `false` for session-only recall |
| `scope` | `'workspace'` | `'workspace'` merges only the current Workspace's other sessions; set `'global'` to restore cross-workspace history |
| `maxSessions` | `5` | Candidate sessions, newest activity first (current, subagent, and blank sessions excluded) |
| `maxMessagesPerSession` | `40` | User prompts kept per candidate session (reads page backwards until enough are found or a safety bound is reached) |
| `maxTotal` | `50` | Cross-session records kept after de-duplication |
| `windowDays` | `30` | Only sessions active within this many days |

Edit `GLOBAL_DEFAULTS` to change them. `normalizeGlobalOptions` still reads a supplied `config.global`, so a future host-side channel can override them without code changes.

## Compatibility

- DSH Desktop / DSH CLI, DSH 0.3.x; Node.js ≥ 20
- The Client half uses the `conversation.input.overlay` slot from `@deepseek-ai/dsh-client-ui-conversation`, menu state from `@deepseek-ai/dsh-client-ui-input-trigger`, and the Workspace list from `@deepseek-ai/dsh-api-workspace-controller`; a missing slot/menu module leaves the composer untouched

## Development

```bash
npm test          # runs the real client.js inside a stubbed module system
node --check client.js
```

Local debugging: add the package name to `dsh.profile.bundles` in your profile and point the dependency at the local directory (`link:D:/path/to/composer-history`).

| Path | Purpose |
| --- | --- |
| `index.js` | Host half, intentionally empty (behavior lives in the Client half) |
| `client.js` | Client half: slot registration, arrow-key handling, cross-session history loading |
| `cordis.patch.yml` | bundle insertion row |
| `locale/*.json` | plugin page title and description |
| `docs/DETAIL.md` | implementation details |
| `test/global-history.test.mjs` | tests for merge order and fallbacks |

## License

MIT
