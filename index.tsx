/**
 * CLIENT HALF — "Scratchpad" (`index.tsx`).
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from this app's own
 * `/api/plugins/plugin.scratchpad/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so
 * these components share the host's single React instance — but the bundle may import ONLY `react` and its own relative
 * files: no app modules, no `node:*`, no npm packages, no icon library. Icons below are inline SVG.
 *
 * Two contributions:
 *  - `pages`: the full-screen scratchpad mounted at `/p/plugin.scratchpad` (it receives `{ subpath, apiBase }`);
 *  - `dashboardWidgets`: a compact `scratchpad-summary` card (it receives `{ accountDisplayName }`).
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.scratchpad/...`, i.e. this plugin's own `server.ts` behind
 * the host's permission gate (`requiresPermission` in the manifest). Notes are personal: the server scopes every row to the
 * signed-in account, so nothing here ever sends a user id.
 *
 * Sticky-note colours are applied as inline styles on purpose: the six palette values are data, not layout, and a runtime
 * bundle cannot rely on arbitrary Tailwind colour utilities being present in the host's compiled stylesheet.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

const DEFAULT_API_BASE = '/api/p/plugin.scratchpad';
const PAGE_HREF = '/p/plugin.scratchpad';
const MAX_CONTENT = 5000;
const PREVIEW_LENGTH = 96;

const COLORS = ['yellow', 'blue', 'green', 'pink', 'purple', 'neutral'] as const;
type ColorId = (typeof COLORS)[number];

type Note = {
    id: string;
    content: string;
    color: ColorId;
    is_pinned: boolean;
    created_at: string;
    updated_at: string;
};

type Draft = { content: string; color: ColorId; updatedAt: string | null };

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { accountDisplayName?: string };

/** Surfaces are inline styles so the sticky-note look survives whatever the host's stylesheet happens to contain. */
const PALETTE: Readonly<Record<ColorId, { label: string; surface: string; border: string; stripe: string }>> = {
    yellow: { label: 'Yellow', surface: '#18160f', border: 'rgba(120, 53, 15, 0.7)', stripe: '#f59e0b' },
    blue: { label: 'Blue', surface: '#10151c', border: 'rgba(30, 58, 138, 0.7)', stripe: '#3b82f6' },
    green: { label: 'Green', surface: '#101813', border: 'rgba(20, 83, 45, 0.7)', stripe: '#22c55e' },
    pink: { label: 'Pink', surface: '#1a1117', border: 'rgba(131, 24, 67, 0.7)', stripe: '#ec4899' },
    purple: { label: 'Purple', surface: '#16121c', border: 'rgba(88, 28, 135, 0.7)', stripe: '#a855f7' },
    neutral: { label: 'Neutral', surface: '#141416', border: 'rgb(63, 63, 70)', stripe: '#71717a' },
};

/** Ink on the tinted notes: primary body text and de-emphasised metadata. */
const NOTE_INK = '#e4e4e7';
const NOTE_INK_SOFT = '#a1a1aa';

const asColor = (value: unknown): ColorId =>
    typeof value === 'string' && (COLORS as readonly string[]).includes(value) ? (value as ColorId) : 'yellow';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Defensive reads: an unexpected shape yields an empty value, never a crash. */
const parseNote = (value: unknown): Note | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
    if (typeof value.content !== 'string') return null;
    return {
        id: value.id,
        content: value.content,
        color: asColor(value.color),
        is_pinned: value.is_pinned === true,
        created_at: typeof value.created_at === 'string' ? value.created_at : '',
        updated_at: typeof value.updated_at === 'string' ? value.updated_at : '',
    };
};

const parseDraft = (value: unknown): Draft => {
    if (!isRecord(value)) return { content: '', color: 'yellow', updatedAt: null };
    return {
        content: typeof value.content === 'string' ? value.content : '',
        color: asColor(value.color),
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    };
};

const parseNotes = (body: unknown): { items: Note[]; draft: Draft; error: string | null } => {
    if (!isRecord(body)) return { items: [], draft: parseDraft(null), error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    const items = Array.isArray(body.items)
        ? body.items.map(parseNote).filter((item): item is Note => item !== null)
        : [];
    return { items, draft: parseDraft(body.draft), error };
};

/** Pinned first, newest first — the same order the server applies, re-applied to local updates. */
const sortNotes = (items: readonly Note[]): Note[] =>
    [...items].sort((a, b) => {
        if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
        return (b.updated_at || '').localeCompare(a.updated_at || '');
    });

/** Same-origin JSON call with `credentials: 'same-origin'`; the session cookie is what authorises the request. */
const call = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    return response.json().catch(() => null) as Promise<unknown>;
};

const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
    unavailable: 'The scratchpad is unavailable right now.',
    invalid_request: 'That note was rejected. Check the text and try again.',
    not_found: 'That note no longer exists. Refresh the page.',
    forbidden: 'You do not have permission to change notes.',
    unauthorized: 'Your session expired. Sign in again.',
});

const errorCopy = (code: string | null): string | null => (code ? ERROR_COPY[code] ?? 'The request failed. Try again.' : null);

const relativeTime = (iso: string): string => {
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return '';
    const diff = Date.now() - then;
    if (diff < 45_000) return 'just now';
    const minutes = Math.round(diff / 60_000);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.round(hours / 24);
    if (days < 7) return `${days}d ago`;
    return new Date(then).toISOString().slice(0, 10);
};

const preview = (content: string): string => {
    const flat = content.replace(/\s+/g, ' ').trim();
    return flat.length > PREVIEW_LENGTH ? `${flat.slice(0, PREVIEW_LENGTH - 1)}…` : flat;
};

/* -------------------------------------------------------------------------- */
/* Icons (inline SVG only: a runtime bundle may not import an icon library)    */
/* -------------------------------------------------------------------------- */

type IconProps = { className?: string; width?: number; height?: number };

/** Every inline `<svg>` carries explicit `width`/`height` attributes: SDK v1.1 rejects icon fonts and icon packages. */
const NoteIcon = ({ className, width = 16, height = 16 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M5 3.5h14a1.5 1.5 0 0 1 1.5 1.5v9.2L15.7 20.5H5A1.5 1.5 0 0 1 3.5 19V5A1.5 1.5 0 0 1 5 3.5Z" />
        <path d="M20.5 14.2h-3.3a1.5 1.5 0 0 0-1.5 1.5v4.8" />
    </svg>
);

const PinIcon = ({ className, width = 12, height = 12, filled = false }: IconProps & { filled?: boolean }) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M9 3h6l-1 6 3.5 3.5V15H6.5v-2.5L10 9 9 3Z" />
        <path d="M12 15v6" fill="none" />
    </svg>
);

const PencilIcon = ({ className, width = 14, height = 14 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M4 20h4l10-10a2.1 2.1 0 0 0-3-3L5 17v3Z" />
        <path d="m13.5 5.5 3 3" />
    </svg>
);

const TrashIcon = ({ className, width = 14, height = 14 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M4 7h16M10 4h4l.6 3H9.4L10 4Z" />
        <path d="M6.5 7l.8 12.1A1.9 1.9 0 0 0 9.2 21h5.6a1.9 1.9 0 0 0 1.9-1.9L17.5 7" />
        <path d="M10 11v6M14 11v6" />
    </svg>
);

const CheckIcon = ({ className, width = 12, height = 12 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
);

const CloseIcon = ({ className, width = 12, height = 12 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="m6 6 12 12M18 6 6 18" />
    </svg>
);

const SearchIcon = ({ className, width = 14, height = 14 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <circle cx="11" cy="11" r="6.5" />
        <path d="m16 16 4.5 4.5" />
    </svg>
);

const DownloadIcon = ({ className, width = 14, height = 14 }: IconProps) => (
    <svg width={width} height={height} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M12 4v10" />
        <path d="m7.5 10 4.5 4.5 4.5-4.5" />
        <path d="M5 19.5h14" />
    </svg>
);

/* -------------------------------------------------------------------------- */
/* Shared pieces                                                              */
/* -------------------------------------------------------------------------- */

const ColorPicker = ({ value, onChange, disabled = false, label = 'Note color', size = 'sm' }: {
    value: ColorId;
    onChange: (color: ColorId) => void;
    disabled?: boolean;
    label?: string;
    size?: 'sm' | 'md';
}) => (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={label}>
        {COLORS.map(color => {
            const palette = PALETTE[color];
            const selected = value === color;
            const dot = size === 'md' ? 'h-8 w-8' : 'h-7 w-7';
            return (
                <button
                    key={color}
                    type="button"
                    onClick={() => onChange(color)}
                    disabled={disabled}
                    aria-label={palette.label}
                    aria-pressed={selected}
                    title={palette.label}
                    data-requires-write
                    data-scratchpad-color={color}
                    className={`flex ${dot} items-center justify-center rounded-full border transition disabled:opacity-50`}
                    style={{
                        backgroundColor: palette.surface,
                        borderColor: palette.stripe,
                        color: palette.stripe,
                        boxShadow: selected ? `0 0 0 2px ${palette.stripe}` : undefined,
                    }}
                >
                    {selected ? <CheckIcon /> : null}
                </button>
            );
        })}
    </div>
);

/* -------------------------------------------------------------------------- */
/* pages — full-screen scratchpad                                             */
/* -------------------------------------------------------------------------- */

export const ScratchpadPage = ({ subpath, apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase : DEFAULT_API_BASE;

    const [notes, setNotes] = useState<Note[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const [draft, setDraft] = useState('');
    const [draftColor, setDraftColor] = useState<ColorId>('yellow');
    const [draftDirty, setDraftDirty] = useState(false);
    const [draftState, setDraftState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

    const [query, setQuery] = useState('');
    const [pending, setPending] = useState<string | null>(null);
    const [importing, setImporting] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editContent, setEditContent] = useState('');
    const [editColor, setEditColor] = useState<ColorId>('yellow');

    const composerTouched = useRef(false);
    const subpathLabel = typeof subpath === 'string' ? subpath : '';

    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const body = await call(`${base}/notes`);
            const parsed = parseNotes(body);
            setNotes(sortNotes(parsed.items));
            setError(errorCopy(parsed.error));
            // The stored draft only seeds the composer while the user has not typed here yet.
            if (!composerTouched.current) {
                setDraft(parsed.draft.content);
                setDraftColor(parsed.draft.color);
                setDraftState(parsed.draft.updatedAt ? 'saved' : 'idle');
            }
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setLoading(false);
        }
    }, [base]);

    useEffect(() => {
        void load();
    }, [load]);

    const draftVersion = useRef(0);
    const draftQueue = useRef(Promise.resolve());
    const saveDraft = useCallback((content: string, color: ColorId) => {
        const version = ++draftVersion.current;
        setDraftState('saving');
        draftQueue.current = draftQueue.current.then(async () => {
            try {
                const body = await call(`${base}/draft`, {
                    method: 'PUT',
                    body: JSON.stringify({ content: content.slice(0, MAX_CONTENT), color }),
                });
                if (version !== draftVersion.current) return;
                setDraftState(!isRecord(body) || typeof body.error === 'string' ? 'error' : 'saved');
            } catch {
                if (version === draftVersion.current) setDraftState('error');
            }
        });
    }, [base]);

    // Auto-save: 700 ms after the last keystroke (or colour change) the draft is written to the plugin's own KV store.
    useEffect(() => {
        if (!draftDirty || pending === 'create') return undefined;
        const timer = setTimeout(() => {
            setDraftDirty(false);
            void saveDraft(draft, draftColor);
        }, 700);
        return () => clearTimeout(timer);
    }, [draft, draftColor, draftDirty, pending, saveDraft]);

    const patchNote = useCallback(async (note: Note, patch: { content?: string; color?: ColorId; isPinned?: boolean }) => {
        setPending(note.id);
        setError(null);
        try {
            const body = await call(`${base}/notes/${encodeURIComponent(note.id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return false;
            }
            const updated = parseNote(record.item);
            if (!updated) throw new Error();
            setNotes(current => sortNotes(current.map(entry => (entry.id === updated.id ? updated : entry))));
            return true;
        } catch {
            setError(ERROR_COPY.unavailable);
            return false;
        } finally {
            setPending(null);
        }
    }, [base]);

    const addNote = async () => {
        const content = draft.trim();
        if (content.length === 0) return;
        setPending('create');
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/notes`, {
                method: 'POST',
                body: JSON.stringify({ content, color: draftColor }),
            });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const created = parseNote(record.item);
            if (!created) throw new Error();
            setNotes(current => sortNotes([created, ...current.filter(entry => entry.id !== created.id)]));
            composerTouched.current = true;
            setDraft('');
            setDraftColor('yellow');
            setDraftDirty(false);
            // Clearing the composer clears the saved draft too.
            void saveDraft('', 'yellow');
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const removeNote = async (note: Note) => {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
            && !window.confirm('Delete this note? This cannot be undone.')) return;
        setPending(note.id);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/notes/${encodeURIComponent(note.id)}`, { method: 'DELETE' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            setNotes(current => current.filter(entry => entry.id !== note.id));
            if (editingId === note.id) setEditingId(null);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const startEdit = (note: Note) => {
        setEditingId(note.id);
        setEditContent(note.content);
        setEditColor(note.color);
        setError(null);
    };

    const commitEdit = async (note: Note) => {
        const content = editContent.trim();
        if (content.length === 0) return;
        const saved = await patchNote(note, { content, color: editColor });
        if (saved) setEditingId(null);
    };

    const importLegacy = async () => {
        setImporting(true);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/import-legacy`, { method: 'POST', body: JSON.stringify({}) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const imported = typeof record.imported === 'number' && Number.isFinite(record.imported) ? record.imported : 0;
            setNotice(
                imported === 0
                    ? 'Nothing new to import — every classic note is already here.'
                    : imported === 1
                        ? 'Imported 1 note from the classic Scratchpad.'
                        : `Imported ${imported} notes from the classic Scratchpad.`,
            );
            await load();
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setImporting(false);
        }
    };

    const visible = useMemo(() => {
        const term = query.trim().toLowerCase();
        const filtered = term.length === 0 ? notes : notes.filter(note => note.content.toLowerCase().includes(term));
        return sortNotes(filtered);
    }, [notes, query]);

    const pinnedCount = useMemo(() => notes.filter(note => note.is_pinned).length, [notes]);
    const draftStatus = draftDirty ? 'Unsaved changes' : draftState === 'saving'
        ? 'Saving draft…'
        : draftState === 'saved'
            ? 'Draft saved'
            : draftState === 'error'
                ? 'Draft not saved'
                : '';

    return (
        <div className="app-page min-w-0 space-y-6" style={{ overflowWrap: 'anywhere' }} data-plugin-extension="scratchpad-home" data-scratchpad-subpath={subpathLabel}>
            {/* Compact toolbar: the host already renders the page header. */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative w-full sm:max-w-xs">
                    <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400">
                        <SearchIcon />
                    </span>
                    <label htmlFor="scratchpad-search" className="sr-only">Search notes</label>
                    <input
                        id="scratchpad-search"
                        type="search"
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        placeholder="Search notes"
                        className="app-control app-touch-target min-w-0 w-full pl-8 pr-3 text-sm"
                        disabled={editingId !== null}
                        data-scratchpad-search
                    />
                </div>
                <p className="text-xs text-zinc-400" data-scratchpad-counts>
                    {notes.length === 1 ? '1 note' : `${notes.length} notes`}
                    {pinnedCount > 0 ? ` · ${pinnedCount} pinned` : ''}
                    {query.trim().length > 0 ? ` · ${visible.length} matching` : ''}
                </p>
                <button
                    type="button"
                    onClick={() => { void importLegacy(); }}
                    disabled={importing || loading || pending !== null || editingId !== null}
                    className="app-secondary-button app-touch-target"
                    data-requires-write
                    data-scratchpad-import
                >
                    <DownloadIcon />
                    {importing ? 'Importing…' : 'Import legacy data'}
                </button>
            </div>

            {/* Composer ------------------------------------------------------ */}
            <section data-requires-write className="app-panel overflow-hidden" data-scratchpad-composer>
                <div className="flex items-start gap-3 border-b border-zinc-800 p-4 sm:p-5">
                    <span className="hidden h-9 w-9 sm:flex shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-400">
                        <NoteIcon />
                    </span>
                    <div className="min-w-0 flex-1">
                        <label htmlFor="scratchpad-composer-input" className="sr-only">New note</label>
                        <textarea
                            id="scratchpad-composer-input"
                            value={draft}
                            maxLength={MAX_CONTENT}
                            rows={4}
                            placeholder="Write a quick note… it is saved as you type."
                            onChange={event => {
                                composerTouched.current = true;
                                setDraft(event.target.value);
                                setDraftDirty(true);
                            }}
                            disabled={loading || pending === 'create'}
                            className="app-control block min-h-24 w-full resize-y p-3 text-[15px] leading-6"
                            data-scratchpad-draft-input
                        />
                    </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 bg-[#0d0d0f] px-4 py-3">
                    <div className="flex flex-wrap items-center gap-3">
                        <ColorPicker
                            value={draftColor}
                            size="md"
                            disabled={loading || pending === 'create'}
                            label="New note color"
                            onChange={color => {
                                composerTouched.current = true;
                                setDraftColor(color);
                                setDraftDirty(true);
                            }}
                        />
                        <span
                            className={`text-xs ${draftState === 'error' ? 'text-red-600 dark:text-red-400' : 'text-zinc-400'}`}
                            data-scratchpad-draft-status={draftState}
                            aria-live="polite"
                        >
                            {draftStatus}
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                        <span className="text-xs tabular-nums text-zinc-400">
                            {draft.length}/{MAX_CONTENT}
                        </span>
                        <button
                            type="button"
                            onClick={() => { void addNote(); }}
                            disabled={loading || pending !== null || draft.trim().length === 0}
                            className="app-primary-button app-touch-target"
                            data-requires-write
                            data-scratchpad-add
                        >
                            <NoteIcon width={14} height={14} />
                            {pending === 'create' ? 'Adding…' : 'Add to stack'}
                        </button>
                    </div>
                </div>
            </section>

            {error && (
                <p role="alert" data-scratchpad-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                    {error}
                </p>
            )}
            {notice && (
                <p role="status" data-scratchpad-notice className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                    {notice}
                </p>
            )}

            {/* Notes ---------------------------------------------------------- */}
            {loading ? (
                <p role="status" className="text-xs leading-5 text-zinc-400" data-scratchpad-loading>Loading notes…</p>
            ) : error && !notes.length ? (
                <button type="button" className="app-secondary-button app-touch-target" onClick={() => void load()}>Retry loading notes</button>
            ) : visible.length === 0 ? (
                <div className="app-empty-state px-4" style={{ color: '#a1a1aa' }} role="status" data-scratchpad-empty>
                    {notes.length === 0
                        ? 'No notes yet.'
                        : 'No notes match that search.'}
                </div>
            ) : (
                <ul className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-3" data-scratchpad-list>
                    {visible.map(note => {
                        const palette = PALETTE[note.color];
                        const editing = editingId === note.id;
                        const busy = pending !== null || importing;
                        return (
                            <li
                                key={note.id}
                                data-scratchpad-note={note.id}
                                data-scratchpad-pinned={note.is_pinned ? 'true' : 'false'}
                                className="relative overflow-hidden rounded-xl border"
                                style={{ backgroundColor: palette.surface, borderColor: palette.border }}
                            >
                                <span
                                    aria-hidden="true"
                                    className="absolute inset-y-0 left-0 w-1"
                                    style={{ backgroundColor: palette.stripe }}
                                />

                                <div className="flex flex-wrap items-center justify-between gap-1 border-b border-white/5 pr-3 py-2 pl-5">
                                    <span
                                        className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider"
                                        style={{ color: note.is_pinned ? palette.stripe : NOTE_INK_SOFT }}
                                    >
                                        <PinIcon filled={note.is_pinned} />
                                        {note.is_pinned ? 'Pinned' : palette.label}
                                    </span>
                                    <div data-requires-write className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => { void patchNote(note, { isPinned: !note.is_pinned }); }}
                                            disabled={busy || editing}
                                            aria-pressed={note.is_pinned}
                                            title={note.is_pinned ? 'Unpin note' : 'Pin note'}
                                            aria-label={note.is_pinned ? 'Unpin note' : 'Pin note'}
                                            className="app-touch-target flex w-11 items-center justify-center rounded-md transition hover:bg-white/5 disabled:opacity-50"
                                            style={{ color: note.is_pinned ? palette.stripe : NOTE_INK_SOFT }}
                                            data-requires-write
                                            data-scratchpad-pin={note.id}
                                        >
                                            <PinIcon filled={note.is_pinned} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => (editing ? setEditingId(null) : startEdit(note))}
                                            disabled={busy || (editingId !== null && !editing)}
                                            title={editing ? 'Cancel editing' : 'Edit note'}
                                            aria-label={editing ? 'Cancel editing' : 'Edit note'}
                                            className="app-touch-target flex w-11 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/5 disabled:opacity-50"
                                            data-requires-write
                                            data-scratchpad-edit={note.id}
                                        >
                                            {editing ? <CloseIcon /> : <PencilIcon />}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => { void removeNote(note); }}
                                            disabled={busy || editing}
                                            title="Delete note"
                                            aria-label="Delete note"
                                            className="app-touch-target flex w-11 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/5 hover:text-red-400 disabled:opacity-50"
                                            data-requires-write
                                            data-scratchpad-delete={note.id}
                                        >
                                            <TrashIcon />
                                        </button>
                                    </div>
                                </div>

                                {editing ? (
                                    <div className="flex flex-col gap-2 px-4 py-4 pl-5">
                                        <textarea
                                            autoFocus
                                            disabled={busy}
                                            value={editContent}
                                            maxLength={MAX_CONTENT}
                                            rows={5}
                                            onChange={event => setEditContent(event.target.value)}
                                            onKeyDown={event => {
                                                if (event.nativeEvent.isComposing) return;
                                                if (event.key === 'Escape') setEditingId(null);
                                                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) void commitEdit(note);
                                            }}
                                            aria-label="Note text"
                                            className="app-control w-full resize-y p-2 text-[15px] leading-6"
                                            data-requires-write
                                            data-scratchpad-editor={note.id}
                                        />
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <ColorPicker disabled={busy} value={editColor} onChange={setEditColor} label="Note color" />
                                            <div className="flex items-center gap-2">
                                                <button
                                                    type="button"
                                                    disabled={busy} onClick={() => setEditingId(null)}
                                                    className="app-secondary-button app-touch-target"
                                                >
                                                    Cancel
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => { void commitEdit(note); }}
                                                    disabled={busy || editContent.trim().length === 0}
                                                    className="app-primary-button app-touch-target"
                                                    data-requires-write
                                                    data-scratchpad-save={note.id}
                                                >
                                                    {busy ? 'Saving…' : 'Save'}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                ) : (
                                    <p tabIndex={0}
                                        className="max-h-[26rem] overflow-y-auto whitespace-pre-wrap break-words px-4 py-5 pl-5 text-[15px] leading-6 text-zinc-200"
                                        style={{ color: NOTE_INK }}
                                    >
                                        {note.content}
                                    </p>
                                )}

                                <div className="flex items-center justify-between gap-2 border-t border-white/5 px-4 py-2.5 pl-5 text-xs text-zinc-400">
                                    <span>{note.updated_at ? `Updated ${relativeTime(note.updated_at)}` : 'Saved'}</span>
                                    <span>{note.content.length} chars</span>
                                </div>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — compact summary card                                    */
/* -------------------------------------------------------------------------- */

export const ScratchpadSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [notes, setNotes] = useState<Note[]>([]);
    const [draft, setDraft] = useState<Draft>({ content: '', color: 'yellow', updatedAt: null });
    const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');

    useEffect(() => {
        let cancelled = false;
        void call(`${DEFAULT_API_BASE}/notes`)
            .then(body => {
                if (cancelled) return;
                const parsed = parseNotes(body);
                if (parsed.error) {
                    setState('failed');
                    return;
                }
                setNotes(sortNotes(parsed.items));
                setDraft(parsed.draft);
                setState('ready');
            })
            .catch(() => { if (!cancelled) setState('failed'); });
        return () => { cancelled = true; };
    }, []);

    const pinnedCount = notes.filter(note => note.is_pinned).length;
    const previews = notes.slice(0, 3);
    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';
    const draftPreview = draft.content.trim();

    return (
        <section className="app-panel flex h-full min-w-0 flex-col gap-3 p-4" style={{ overflowWrap: 'anywhere' }} data-plugin-extension="scratchpad-summary">
            <header className="flex flex-col gap-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Scratchpad</p>
                <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Notes and drafts</h3>
            </header>

            {state === 'failed' ? (
                <p role="alert" className="text-sm text-red-300">The scratchpad is unavailable right now.</p>
            ) : state === 'loading' ? (
                <p role="status" className="text-sm leading-5 text-zinc-400" data-scratchpad-summary-loading>Loading…</p>
            ) : (
                <>
                    <p role="status" className="text-sm leading-5 text-zinc-400" data-scratchpad-summary-count={notes.length}>
                        {notes.length === 1 ? '1 note' : `${notes.length} notes`}
                        {pinnedCount > 0 ? ` · ${pinnedCount} pinned` : ''} for {who}.
                    </p>

                    {notes.length === 0 ? (
                        <p className="text-xs leading-5 text-zinc-400">No notes yet.</p>
                    ) : (
                        <ul className="flex flex-col gap-1.5" data-scratchpad-summary-list>
                            {previews.map(note => {
                                const palette = PALETTE[note.color];
                                return (
                                    <li key={note.id} className="flex items-start gap-2">
                                        <span
                                            aria-hidden="true"
                                            className="mt-1.5 h-2 w-2 shrink-0 rounded-full border"
                                            style={{ backgroundColor: palette.stripe, borderColor: palette.border }}
                                        />
                                        <span title={preview(note.content)} className="min-w-0 flex-1 truncate text-xs text-zinc-700 dark:text-zinc-300">
                                            {note.is_pinned ? '★ ' : ''}{preview(note.content)}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                    )}

                    {draftPreview.length > 0 && (
                        <p className="truncate text-xs text-zinc-400" data-scratchpad-summary-draft>
                            Draft: {preview(draftPreview)}
                        </p>
                    )}
                </>
            )}

            <a href={PAGE_HREF} className="app-touch-target mt-auto inline-flex items-center self-start text-sm font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                Open scratchpad
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component for the matched
 * id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'scratchpad-home', component: ScratchpadPage }],
    dashboardWidgets: [{ id: 'scratchpad-summary', component: ScratchpadSummaryWidget }],
};

export default { extensions };
