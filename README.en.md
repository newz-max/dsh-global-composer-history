# DSH Global Composer History

![Arrow-key recall of earlier messages](docs/preview.svg)

Press **↑ / ↓** in the DSH composer to recall messages you have already sent. Besides the current session, prompts from your **recent other sessions** are merged into the same list, so a previous instruction is still reachable after switching sessions or topics.

> This is a DSH plugin (bundle). It only adds arrow-key recall to the composer; input, submit, and the command menu keep their existing behavior.

## What it does

- **↑** on a draft pulls back the most recent sent message and stashes the draft you were typing
- Keep pressing **↑** to walk backwards; it stops at the oldest record
- **↓** walks forward; going past the newest record restores the stashed draft
- Typing any other key, switching sessions, opening the `/` menu, or composing with an IME hands the arrow keys back untouched

## Install

**Market**: DSH Desktop → Plugins → Discover → Add catalog source, point it at any catalog that indexes this package (for example `https://cdn.dsh.so/market/index.json`), then search for `dsh-global-composer-history`.

**CLI**:

```bash
dsh plugin --profile desktop add dsh-global-composer-history
```

bundle composition happens at startup, so fully quit DSH and start it again; reloading the page is not enough.

**Local development**: add the package name to `dsh.profile.bundles` in your profile and point the dependency at the local directory (`link:D:/path/to/composer-history`).

## Where the list comes from

Two layers are merged in chronological order:

| Layer | Source | Notes |
| --- | --- | --- |
| Session history | The current session's event window (`user/message` with `source.kind === 'user'`) | Derived live; the newest part, recalled first |
| Global history | Recent **other** sessions | Loaded once per session bind through `remote.session`: `session.list` enumerates candidates, `session.events` reads each one |

Global records are ordered oldest-session-first and placed before the current session's records. Duplicate text keeps the current-session copy. Global history is a supplement: when it is unavailable, empty, or disabled, recall falls back to session-only behavior.

## Limits

The bounds live in `GLOBAL_DEFAULTS` inside `client.js`, because the Client boot graph carries only `id`/`inject`/`immediately` — `config` from `cordis.patch.yml` never reaches the Client half:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set to `false` for session-only recall |
| `maxSessions` | `5` | Candidate sessions, newest activity first (current and subagent sessions excluded) |
| `maxMessagesPerSession` | `40` | Prompts read per candidate session |
| `maxTotal` | `50` | Global records kept after de-duplication |
| `windowDays` | `30` | Only sessions active within this many days |

Edit `GLOBAL_DEFAULTS` to change them. `normalizeGlobalOptions` still reads a supplied `config.global`, so a future host-side channel can override them without code changes.

## Compatibility

- DSH Desktop / DSH CLI, DSH 0.2.x
- Node.js ≥ 20
- The Client half uses the `conversation.input.overlay` slot from `@deepseek-ai/dsh-client-ui-conversation` and menu state from `@deepseek-ai/dsh-client-ui-input-trigger`; if either is missing it degrades gracefully

## Development

```bash
npm test          # runs the real client.js inside a stubbed module system
node --check client.js
```

## License

MIT
