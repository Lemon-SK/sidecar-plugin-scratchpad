/**
 * SERVER HALF — "Scratchpad" (`server.ts`).
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while this
 * plugin's persisted lifecycle row is `enabled`. It runs in the Sidecar process with the application's own privileges: it
 * is trusted code, not a sandbox.
 *
 * SDK 1.1 runtime server contract, as used here:
 *  - `ctx.db.query(text, params)` — parameterized, single-statement, UNQUALIFIED SQL against this plugin's private schema
 *    (`plg_scratchpad_<hash>`, set as `search_path` by the host inside a transaction that holds the plugin's lifecycle
 *    row). The `scratchpad_notes` table is created by `migrations/0001_init.sql` BEFORE the first handler call.
 *  - `ctx.store.get/set(collection, key, value, { personal: true })` — the zero-DDL key/value store, scoped per user. Used
 *    for the auto-saved draft, so no migration is needed for it.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`, established by the HOST — never by request input).
 *  - `ctx.host.legacy.readScratchpad()` — read-only export of the classic Scratchpad module: personal notes plus the single
 *    draft of the calling user. The host already filters by `actor.userId`; nothing here can widen that.
 *  - `ctx.params` (`notes/:id`), `ctx.query`, `ctx.body` (write methods only), `ctx.method`, `ctx.path`.
 *
 * Every note query and mutation below is scoped to `ctx.actor.userId` in SQL itself (`WHERE user_id = $n`), so a note
 * cannot be read, changed or deleted by another account even with a guessed id. Content is never echoed back as HTML and
 * failures return a fixed `{ error: '<code>' }` — never SQL text, driver text or row dumps.
 *
 * The runtime server bundler allows only RELATIVE imports and `zod`: no `node:*`, no npm packages, no `import()`, no
 * `require`.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlDatabase = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

type StoreRecord<T> = { data: T };

type PluginStore = {
    get<T = unknown>(collection: string, key: string, options?: { personal?: boolean }): Promise<StoreRecord<T> | null>;
    set<T = unknown>(collection: string, key: string, data: T, options?: { personal?: boolean }): Promise<StoreRecord<T>>;
};

/** The read-only legacy export: `{ notes: [...], draft: {...} | null }`, already scoped to the caller by the host. */
type LegacyHost = {
    legacy?: {
        readScratchpad?: () => Promise<unknown>;
    };
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly store?: PluginStore;
    readonly host?: LegacyHost;
};

/** A handler may answer with plain JSON (200) or with `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

/** The acting user as the HOST established it. Never accepted from the body, the query string or a path parameter. */
const actorUserId = (actor: Actor): string | null => {
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
};

/* -------------------------------------------------------------------------- */
/* Shapes                                                                    */
/* -------------------------------------------------------------------------- */

/** The classic Scratchpad palette; the same six values the legacy module accepts. */
const COLORS = ['yellow', 'blue', 'green', 'pink', 'purple', 'neutral'] as const;
type NoteColor = (typeof COLORS)[number];

const asColor = (value: unknown, fallback: NoteColor = 'yellow'): NoteColor =>
    typeof value === 'string' && (COLORS as readonly string[]).includes(value) ? (value as NoteColor) : fallback;

const MAX_CONTENT = 5000;
const MAX_DRAFT = 5000;
/** Imported legacy notes never exceed this in one call (the host export is already capped). */
const MAX_IMPORT = 2000;
const IMPORT_BATCH = 200;
const MAX_LIST = 200;

/** `id` is TEXT in this plugin's own schema: a UUID copied from the legacy module, or a generated one. */
const NOTE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const COLUMNS = `id, content, color, is_pinned,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

/* ------------------------------- the draft -------------------------------- */

/** A personal `ctx.store` record: one auto-saved draft per user, so no table and no migration are involved. */
const DRAFT_COLLECTION = 'scratchpad';
const DRAFT_KEY = 'draft';

type SavedDraft = { content: string; color: NoteColor; updatedAt: string | null };

const EMPTY_DRAFT: SavedDraft = { content: '', color: 'yellow', updatedAt: null };

const normalizeDraft = (value: unknown): SavedDraft => {
    if (!isRecord(value)) return EMPTY_DRAFT;
    return {
        content: typeof value.content === 'string' ? value.content.slice(0, MAX_DRAFT) : '',
        color: asColor(value.color),
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    };
};

/** A draft is a convenience: an unreadable store record must never fail the note list. */
const readDraft = async (ctx: RouteContext): Promise<SavedDraft> => {
    try {
        const saved = await ctx.store?.get<unknown>(DRAFT_COLLECTION, DRAFT_KEY, { personal: true });
        return normalizeDraft(saved?.data);
    } catch {
        return EMPTY_DRAFT;
    }
};

/* -------------------------------------------------------------------------- */
/* Validation                                                                */
/* -------------------------------------------------------------------------- */

const createNoteSchema = z.object({
    content: z.string().trim().min(1).max(MAX_CONTENT),
    color: z.enum(COLORS).optional(),
}).strict();

const updateNoteSchema = z.object({
    content: z.string().trim().min(1).max(MAX_CONTENT).optional(),
    color: z.enum(COLORS).optional(),
    isPinned: z.boolean().optional(),
}).strict();

/** An empty draft is legal: clearing the composer clears the saved draft. */
const saveDraftSchema = z.object({
    content: z.string().max(MAX_DRAFT),
    color: z.enum(COLORS).optional(),
}).strict();

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)        */
/* -------------------------------------------------------------------------- */

/** GET notes — the caller's own notes (pinned first, newest first) plus the saved draft. */
const listNotes = async (raw: unknown) => {
    const ctx = asContext(raw);
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    try {
        const items = await database.query(
            `SELECT ${COLUMNS} FROM scratchpad_notes
              WHERE user_id = $1
              ORDER BY is_pinned DESC, updated_at DESC
              LIMIT ${MAX_LIST}`,
            [userId],
        );
        return ok({ items, draft: await readDraft(ctx) });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST notes — create one note owned by the caller. */
const createNote = async (raw: unknown) => {
    const ctx = asContext(raw);
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const parsed = createNoteSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            `INSERT INTO scratchpad_notes (id, user_id, content, color)
             VALUES (gen_random_uuid()::text, $1, $2, $3)
             RETURNING ${COLUMNS}`,
            [userId, parsed.data.content, parsed.data.color ?? 'yellow'],
        );
        return ok({ item: rows[0] ?? null }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/** PATCH notes/:id — edit the text, recolor or pin one of the CALLER'S notes. */
const updateNote = async (raw: unknown) => {
    const ctx = asContext(raw);
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = ctx.params?.id;
    if (typeof id !== 'string' || !NOTE_ID.test(id)) return fail(400, 'invalid_request');
    const parsed = updateNoteSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    if (parsed.data.content === undefined && parsed.data.color === undefined && parsed.data.isPinned === undefined) {
        return fail(400, 'invalid_request');
    }

    try {
        const rows = await database.query(
            `UPDATE scratchpad_notes
                SET content = COALESCE($3, content),
                    color = COALESCE($4, color),
                    is_pinned = COALESCE($5::boolean, is_pinned),
                    updated_at = now()
              WHERE id = $1 AND user_id = $2
              RETURNING ${COLUMNS}`,
            [id, userId, parsed.data.content ?? null, parsed.data.color ?? null, parsed.data.isPinned ?? null],
        );
        return rows[0] ? ok({ item: rows[0] }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE notes/:id — remove one of the CALLER'S notes; another account's id answers `404`. */
const deleteNote = async (raw: unknown) => {
    const ctx = asContext(raw);
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = ctx.params?.id;
    if (typeof id !== 'string' || !NOTE_ID.test(id)) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            'DELETE FROM scratchpad_notes WHERE id = $1 AND user_id = $2 RETURNING id',
            [id, userId],
        );
        return rows[0] ? ok({ deleted: String(rows[0].id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** PUT draft — the auto-saved composer, a personal `ctx.store` record (no SQL, no migration). */
const saveDraft = async (raw: unknown) => {
    const ctx = asContext(raw);
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');
    if (!ctx.store) return fail(503, 'unavailable');

    const parsed = saveDraftSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    const draft: SavedDraft = {
        content: parsed.data.content,
        color: parsed.data.color ?? 'yellow',
        updatedAt: new Date().toISOString(),
    };

    try {
        await ctx.store.set(DRAFT_COLLECTION, DRAFT_KEY, draft, { personal: true });
        return ok({ draft });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* ------------------------------ legacy import ----------------------------- */

/** Legacy rows carry `Date` (or an ISO string) timestamps; anything unreadable falls back to "now". */
const toTimestamp = (value: unknown): string => {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
    if (typeof value === 'string' || typeof value === 'number') {
        const parsed = new Date(value);
        if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
    }
    return new Date().toISOString();
};

type ImportRow = { id: string; content: string; color: NoteColor; isPinned: boolean; createdAt: string; updatedAt: string };

const toImportRows = (value: unknown): ImportRow[] => {
    if (!Array.isArray(value)) return [];
    const rows: ImportRow[] = [];
    for (const entry of value) {
        if (rows.length >= MAX_IMPORT) break;
        if (!isRecord(entry)) continue;
        const id = typeof entry.id === 'string' ? entry.id : '';
        if (!NOTE_ID.test(id)) continue;
        const content = typeof entry.content === 'string' ? entry.content.trim().slice(0, MAX_CONTENT) : '';
        if (content.length === 0) continue;
        rows.push({
            id,
            content,
            color: asColor(entry.color),
            isPinned: entry.isPinned === true,
            createdAt: toTimestamp(entry.createdAt),
            updatedAt: toTimestamp(entry.updatedAt),
        });
    }
    return rows;
};

/** A host refusal (`PluginHostAccessError`) is a permissions answer, not an outage. */
const legacyFailure = (error: unknown) => {
    const name = isRecord(error) && typeof error.name === 'string' ? error.name : '';
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
    if (name === 'PluginHostAccessError' || code === 'forbidden') return fail(403, 'forbidden');
    return fail(503, 'unavailable');
};

/**
 * POST import-legacy — one-time, idempotent copy of THIS user's classic Scratchpad notes.
 *
 * `ON CONFLICT (id) DO NOTHING` keeps re-running safe: the imported note keeps its legacy id (TEXT here) and an existing
 * note — imported earlier or edited since — is never overwritten. The legacy draft is saved only when the caller has no
 * draft in `ctx.store`, so a draft typed in this plugin is never clobbered by an import.
 */
const importLegacy = async (raw: unknown) => {
    const ctx = asContext(raw);
    const userId = actorUserId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const legacy = ctx.host?.legacy;
    if (!legacy || typeof legacy.readScratchpad !== 'function') return fail(503, 'unavailable');

    let payload: unknown;
    try {
        payload = await legacy.readScratchpad();
    } catch (error) {
        return legacyFailure(error);
    }

    const rows = toImportRows(isRecord(payload) ? payload.notes : undefined);

    let imported = 0;
    try {
        for (let start = 0; start < rows.length; start += IMPORT_BATCH) {
            const batch = rows.slice(start, start + IMPORT_BATCH);
            // One statement per batch: seven parallel arrays unnested into the plugin's own table.
            const inserted = await database.query(
                `INSERT INTO scratchpad_notes (id, user_id, content, color, is_pinned, created_at, updated_at)
                 SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[], $6::timestamptz[], $7::timestamptz[])
                 ON CONFLICT (id) DO NOTHING
                 RETURNING id`,
                [
                    batch.map(row => row.id),
                    batch.map(() => userId),
                    batch.map(row => row.content),
                    batch.map(row => row.color),
                    batch.map(row => row.isPinned),
                    batch.map(row => row.createdAt),
                    batch.map(row => row.updatedAt),
                ],
            );
            imported += inserted.length;
        }
    } catch {
        return fail(503, 'unavailable');
    }

    // Optional legacy draft: only when nothing was auto-saved here yet.
    let draftSaved = false;
    const legacyDraft = isRecord(payload) && isRecord(payload.draft) ? payload.draft : null;
    if (legacyDraft && ctx.store) {
        const content = typeof legacyDraft.content === 'string' ? legacyDraft.content.slice(0, MAX_DRAFT) : '';
        if (content.trim().length > 0) {
            const existing = await readDraft(ctx);
            if (existing.content.trim().length === 0) {
                try {
                    await ctx.store.set(
                        DRAFT_COLLECTION,
                        DRAFT_KEY,
                        { content, color: asColor(legacyDraft.color), updatedAt: new Date().toISOString() } satisfies SavedDraft,
                        { personal: true },
                    );
                    draftSaved = true;
                } catch {
                    draftSaved = false;
                }
            }
        }
    }

    return ok({ imported, draftSaved });
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const scratchpadContextProvider = {
    id: 'scratchpad-context',
    label: 'Scratchpad',
    scope: 'notes' as const,
    description: 'The calling user’s pinned and most recent personal scratchpad notes.',
    /** Validated by the host BEFORE `read` runs; the default is the provider's own ceiling. */
    inputSchema: z.object({ limit: z.number().int().min(1).max(15).optional() }).strict(),
    /**
     * Bounded, non-secret projection: at most 15 notes of the acting user, pinned first. Authorisation is decided from the
     * host-established actor (`actor.userId`), never from input, and any failure degrades to a fixed reason.
     */
    async read(actor: Actor, input: unknown, ctx?: RouteContext) {
        const userId = actorUserId(actor);
        if (!userId) return { data: { available: false, reason: 'unauthenticated' } };
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };

        const requested = isRecord(input) && typeof input.limit === 'number' ? Math.trunc(input.limit) : 15;
        const limit = Math.max(1, Math.min(15, Number.isFinite(requested) ? requested : 15));

        try {
            const rows = await database.query(
                `SELECT id, content, color, is_pinned,
                        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
                        (count(*) OVER ())::int AS total
                   FROM scratchpad_notes
                  WHERE user_id = $1
                  ORDER BY is_pinned DESC, updated_at DESC
                  LIMIT $2::int`,
                [userId, limit],
            );
            return {
                data: {
                    available: true,
                    total: Number(rows[0]?.total ?? 0),
                    notes: rows.map(row => ({
                        id: String(row.id ?? '').slice(0, 64),
                        content: String(row.content ?? '').slice(0, 500),
                        color: asColor(row.color),
                        isPinned: row.is_pinned === true,
                        updatedAt: typeof row.updated_at === 'string' ? row.updated_at : '',
                    })),
                },
                sources: [{ type: 'plugin', label: 'Scratchpad', ref: 'plugin.scratchpad' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'list-notes', handler: listNotes },
    { id: 'create-note', handler: createNote },
    { id: 'update-note', handler: updateNote },
    { id: 'delete-note', handler: deleteNote },
    { id: 'save-draft', handler: saveDraft },
    { id: 'import-legacy', handler: importLegacy },
];

export const aiContextProviders = [scratchpadContextProvider];

export default { routes, aiContextProviders };
