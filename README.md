# Sidecar plugin — "Scratchpad" (`plugin.scratchpad`)

A standalone **SDK 1.1 full-stack runtime plugin**: personal sticky notes and one auto-saved quick draft, stored in the
plugin's own database schema and key/value store. Nothing is read from, or written to, the host's `public.*` tables.

Install it with **Settings → Modules → Install Plugin → Local folder**, pointing at this directory. The folder name does not
have to match the plugin id; the manifest `id` is what identifies it. The plugin is seeded **disabled** and does nothing
until an administrator enables it.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id, version, `sidecarCompat: ^1.1.0`, `permissions`, `storage`, `pages`, `apiRoutes` and the declarative `extensions` metadata (`nav`, `dashboardWidgets`). |
| `index.tsx` | Client half, bundled to `dist/client.mjs` at install time. May import only `react` (icons are inline SVG). |
| `server.ts` | Server half, bundled to `dist/server.mjs`. May import only `zod`. |
| `migrations/0001_init.sql` | The plugin's own schema, applied inside `plg_scratchpad_<hash>` — never in `public`. |

## What it contributes

| Surface | Id | Behaviour |
| --- | --- | --- |
| Navigation | `scratchpad-nav` | **Scratchpad** in the nav, linking to `/p/plugin.scratchpad`. |
| Page | `scratchpad-home` (`/p/plugin.scratchpad`) | Colour-coded sticky-note composer with an auto-saving draft, pinned notes first, search, inline edit, colour picker, pin/unpin, delete and an **Import legacy data** button. |
| Dashboard widget | `scratchpad-summary` (main, span 1) | Note/pinned counts, previews of the pinned and most recent notes, and the current draft. |
| AI context | `scratchpad-context` (scope `notes`) | Up to 15 pinned/recent notes of the calling user, with a total count. |
| API | `GET/POST /notes`, `PATCH/DELETE /notes/:id`, `PUT /draft`, `POST /import-legacy` | Under `/api/p/plugin.scratchpad/...`, behind the host's permission gate. |

## Data model and scoping

`migrations/0001_init.sql` creates one unqualified table plus its index:

```sql
scratchpad_notes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, content TEXT NOT NULL,
                  color TEXT NOT NULL DEFAULT 'yellow', is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
                  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())
INDEX scratchpad_notes_user_updated_idx ON (user_id, updated_at)
```

There is no foreign key to `app_users` and no `CREATE EXTENSION`: a plugin schema must stand on its own.

Every note statement in `server.ts` is scoped to `ctx.actor.userId` in SQL itself
(`WHERE id = $1 AND user_id = $2`, `WHERE user_id = $1`), so another account's id cannot read, change or delete a note —
it answers `404`. The acting user comes from the host-established `ctx.actor`, never from the body, the query string or a
path parameter. Successful responses never include `user_id`.

The auto-saved draft is a **personal** `ctx.store` record (`collection: 'scratchpad'`, `key: 'draft'`,
`{ personal: true }`), so it needs no migration: `PUT /draft` writes it, `GET /notes` returns it alongside the notes.

Colours are limited to the classic palette: `yellow`, `blue`, `green`, `pink`, `purple`, `neutral`.

## Legacy import

`POST /import-legacy` calls `ctx.host.legacy.readScratchpad()` — the host's own read-only export, already filtered to the
calling user — and copies those rows into this plugin:

- notes are inserted in batches with `ON CONFLICT (id) DO NOTHING`, so re-running the import is safe and never overwrites a
  note that already exists (imported earlier or edited since);
- the legacy draft is saved to `ctx.store` **only** when the caller has no draft here yet, so a draft typed in this plugin is
  never clobbered;
- an empty or unreadable legacy export imports nothing and reports `{ "imported": 0 }`.

The import is additive: the host's `public.scratchpad_*` tables stay untouched.

## Permissions

`permissions: ["read", "write_personal"]` is review metadata, not a sandbox. The host enforces the per-route
`requiresPermission` before a handler runs: `read` for `GET /notes`, `write_personal` for every write route.

## AI context

`scratchpad-context` is declared in `extensionPoints.aiContextProviders` and implemented in `server.ts`. The host calls it as
`read(actor, input, { db, store, host })` after running the migrations, validates `inputSchema` first
(`{ limit?: 1..15 }`), and pairs the declaration with the implementation lazily — a disabled plugin executes zero provider
code. The provider authorises from `actor.userId`, returns a bounded projection (ids, up to 500 characters of text, colour,
pin flag, `updated_at` and the total count) and degrades to a fixed reason instead of leaking driver text.

## Development notes

- **Server bundle rules:** only relative files and `zod`. No `node:*`, no npm packages, no `import()`, no `require`.
- **Client bundle rules:** only relative files and `react` / the JSX runtimes. No icon library and no arbitrary npm
  packages; the sticky-note palette is applied as inline styles so it does not depend on the host's compiled stylesheet.
- **SQL:** one statement per `ctx.db.query` call, parameterized, unqualified table names (`scratchpad_notes`, never
  `public.scratchpad_notes`).
- **Changing it:** edit in place and reinstall the folder; bump `version` when behaviour changes. Add a `0002_*.sql` rather
  than editing an applied migration — the host refuses a migration whose bytes changed after it was applied.
- **Removing it:** *Remove from disk* keeps the data by default; the explicit "also permanently delete this plugin's
  database schema & records" option purges `plg_scratchpad_<hash>` and its stored drafts. That is irreversible.

## Honest limits

- A plugin is trusted code: the server half runs in the Sidecar process with the application's own database role.
- `permissions` and the SQL deny-list stop mistakes, not a hostile author.
- Notes are personal by design: there is no sharing, no history and no cross-user view. Note text is stored as plain text
  and rendered as text (never as HTML).
