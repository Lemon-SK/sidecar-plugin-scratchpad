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
const PALETTE: Readonly<Record<ColorId, { label: string; surface: string; border: string; accent: string }>> = {
    yellow: { label: 'Yellow', surface: '#fef3c7', border: '#fcd34d', accent: '#b45309' },
    blue: { label: 'Blue', surface: '#dbeafe', border: '#93c5fd', accent: '#1d4ed8' },
    green: { label: 'Green', surface: '#dcfce7', border: '#86efac', accent: '#15803d' },
    pink: { label: 'Pink', surface: '#fce7f3', border: '#f9a8d4', accent: '#be185d' },
    purple: { label: 'Purple', surface: '#ede9fe', border: '#c4b5fd', accent: '#6d28d9' },
    neutral: { label: 'Neutral', surface: '#e4e4e7', border: '#a1a1aa', accent: '#3f3f46' },
};

const NOTE_INK = '#27272a';
const NOTE_INK_SOFT = '#52525b';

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

type IconProps = { className?: string; style?: { color?: string } };

const NoteIcon = ({ className = 'h-4 w-4' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M5 3.5h14a1.5 1.5 0 0 1 1.5 1.5v9.2L15.7 20.5H5A1.5 1.5 0 0 1 3.5 19V5A1.5 1.5 0 0 1 5 3.5Z" />
        <path d="M20.5 14.2h-3.3a1.5 1.5 0 0 0-1.5 1.5v4.8" />
    </svg>
);

const PinIcon = ({ className = 'h-4 w-4', filled = false }: IconProps & { filled?: boolean }) => (
    <svg viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M9 3h6l-1 6 3.5 3.5V15H6.5v-2.5L10 9 9 3Z" />
        <path d="M12 15v6" fill="none" />
    </svg>
);

const PencilIcon = ({ className = 'h-4 w-4' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M4 20h4l10-10a2.1 2.1 0 0 0-3-3L5 17v3Z" />
        <path d="m13.5 5.5 3 3" />
    </svg>
);

const TrashIcon = ({ className = 'h-4 w-4' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M4 7h16M10 4h4l.6 3H9.4L10 4Z" />
        <path d="M6.5 7l.8 12.1A1.9 1.9 0 0 0 9.2 21h5.6a1.9 1.9 0 0 0 1.9-1.9L17.5 7" />
        <path d="M10 11v6M14 11v6" />
    </svg>
);

const CheckIcon = ({ className = 'h-3.5 w-3.5' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="m5 12.5 4.5 4.5L19 7" />
    </svg>
);

const CloseIcon = ({ className = 'h-3.5 w-3.5' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="m6 6 12 12M18 6 6 18" />
    </svg>
);

const SearchIcon = ({ className = 'h-4 w-4' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <circle cx="11" cy="11" r="6.5" />
        <path d="m16 16 4.5 4.5" />
    </svg>
);

const DownloadIcon = ({ className = 'h-4 w-4' }: IconProps) => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
        <path d="M12 4v10" />
        <path d="m7.5 10 4.5 4.5 4.5-4.5" />
        <path d="M5 19.5h14" />
    </svg>
);

/* -------------------------------------------------------------------------- */
/* Shared pieces                                                              */
/* -------------------------------------------------------------------------- */

const ColorPicker = ({ value, onChange, disabled = false, label = 'Note color' }: {
    value: ColorId;
    onChange: (color: ColorId) => void;
    disabled?: boolean;
    label?: string;
}) => (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={label}>
        {COLORS.map(color => {
            const palette = PALETTE[color];
            const selected = value === color;
            return (
                <button
                    key={color}
                    type="button"
                    onClick={() => onChange(color)}
                    disabled={disabled}
                    aria-label={palette.label}
                    aria-pressed={selected}
                    title={palette.label}
                    data-scratchpad-color={color}
                    className="flex h-5 w-5 items-center justify-center rounded-full border transition disabled:opacity-50"
                    style={{
                        backgroundColor: palette.surface,
                        borderColor: palette.border,
                        color: palette.accent,
                        boxShadow: selected ? `0 0 0 2px ${palette.accent}` : undefined,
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

    const saveDraft = useCallback(async (content: string, color: ColorId) => {
        setDraftState('saving');
        try {
            const body = await call(`${base}/draft`, {
                method: 'PUT',
                body: JSON.stringify({ content: content.slice(0, MAX_CONTENT), color }),
            });
            const record = isRecord(body) ? body : {};
            setDraftState(typeof record.error === 'string' ? 'error' : 'saved');
        } catch {
            setDraftState('error');
        }
    }, [base]);

    // Auto-save: 700 ms after the last keystroke (or colour change) the draft is written to the plugin's own KV store.
    useEffect(() => {
        if (!draftDirty) return undefined;
        const timer = setTimeout(() => {
            setDraftDirty(false);
            void saveDraft(draft, draftColor);
        }, 700);
        return () => clearTimeout(timer);
    }, [draft, draftColor, draftDirty, saveDraft]);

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
            if (updated) setNotes(current => sortNotes(current.map(entry => (entry.id === updated.id ? updated : entry))));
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
            if (created) setNotes(current => sortNotes([created, ...current.filter(entry => entry.id !== created.id)]));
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
    const draftStatus = draftState === 'saving'
        ? 'Saving draft…'
        : draftState === 'saved'
            ? 'Draft saved'
            : draftState === 'error'
                ? 'Draft not saved'
                : '';

    return (
        <section className="app-panel flex flex-col gap-4 p-4 sm:p-5" data-plugin-extension="scratchpad-home" data-scratchpad-subpath={subpathLabel}>
            <header className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex flex-col gap-1">
                    <p className="app-eyebrow">Scratchpad</p>
                    <h2 className="app-title">Sticky notes and quick drafts</h2>
                    <p className="app-subtitle">
                        Personal notes, stored in this plugin’s own schema and served by its own <code className="font-mono">server.ts</code>.
                        Only you can read them.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => { void importLegacy(); }}
                    disabled={importing}
                    className="app-secondary-button inline-flex shrink-0 items-center gap-1.5 text-xs"
                    data-scratchpad-import
                >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    {importing ? 'Importing…' : 'Import legacy data'}
                </button>
            </header>

            {/* Composer ------------------------------------------------------ */}
            <div className="flex flex-col gap-2" data-scratchpad-composer>
                <div className="flex items-center justify-between gap-2">
                    <label htmlFor="scratchpad-composer-input" className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                        New note
                    </label>
                    <span
                        className={`text-[11px] ${draftState === 'error' ? 'text-red-600 dark:text-red-400' : 'text-zinc-500'}`}
                        data-scratchpad-draft-status={draftState}
                        aria-live="polite"
                    >
                        {draftStatus}
                    </span>
                </div>
                <div className="rounded-xl border p-3 shadow-sm" style={{ backgroundColor: PALETTE[draftColor].surface, borderColor: PALETTE[draftColor].border }}>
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
                        onFocus={() => { composerTouched.current = true; }}
                        className="w-full resize-y bg-transparent text-sm leading-6 outline-none placeholder:opacity-60"
                        style={{ color: NOTE_INK }}
                        data-scratchpad-draft-input
                    />
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                        <ColorPicker
                            value={draftColor}
                            label="New note color"
                            onChange={color => {
                                composerTouched.current = true;
                                setDraftColor(color);
                                setDraftDirty(true);
                            }}
                        />
                        <div className="flex items-center gap-2">
                            <span className="text-[11px] tabular-nums" style={{ color: NOTE_INK_SOFT }}>
                                {draft.length}/{MAX_CONTENT}
                            </span>
                            <button
                                type="button"
                                onClick={() => { void addNote(); }}
                                disabled={pending === 'create' || draft.trim().length === 0}
                                className="app-primary-button inline-flex items-center gap-1.5 text-xs"
                                data-scratchpad-add
                            >
                                <NoteIcon className="h-3.5 w-3.5" />
                                {pending === 'create' ? 'Adding…' : 'Add note'}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* Search + counts ------------------------------------------------ */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative w-full sm:max-w-xs">
                    <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400">
                        <SearchIcon />
                    </span>
                    <input
                        type="search"
                        value={query}
                        onChange={event => setQuery(event.target.value)}
                        placeholder="Search notes"
                        aria-label="Search notes"
                        className="app-control h-9 w-full pl-8 pr-3 text-sm"
                        data-scratchpad-search
                    />
                </div>
                <p className="text-[11px] text-zinc-500" data-scratchpad-counts>
                    {notes.length === 1 ? '1 note' : `${notes.length} notes`}
                    {pinnedCount > 0 ? ` · ${pinnedCount} pinned` : ''}
                    {query.trim().length > 0 ? ` · ${visible.length} matching` : ''}
                </p>
            </div>

            {error && (
                <p role="alert" data-scratchpad-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                    {error}
                </p>
            )}
            {notice && (
                <p data-scratchpad-notice className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                    {notice}
                </p>
            )}

            {/* Notes ---------------------------------------------------------- */}
            {loading ? (
                <p className="text-xs leading-5 text-zinc-500" data-scratchpad-loading>Loading notes…</p>
            ) : visible.length === 0 ? (
                <p className="text-xs leading-5 text-zinc-500" data-scratchpad-empty>
                    {notes.length === 0
                        ? 'No notes yet. Type above and add the first one.'
                        : 'No notes match that search.'}
                </p>
            ) : (
                <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" data-scratchpad-list>
                    {visible.map(note => {
                        const palette = PALETTE[note.color];
                        const editing = editingId === note.id;
                        const busy = pending === note.id;
                        return (
                            <li
                                key={note.id}
                                data-scratchpad-note={note.id}
                                data-scratchpad-pinned={note.is_pinned ? 'true' : 'false'}
                                className="flex flex-col gap-2 rounded-xl border p-3 shadow-sm"
                                style={{ backgroundColor: palette.surface, borderColor: palette.border }}
                            >
                                <div className="flex items-start justify-between gap-2">
                                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide" style={{ color: palette.accent }}>
                                        {note.is_pinned ? <><PinIcon className="h-3 w-3" filled /> Pinned</> : palette.label}
                                    </span>
                                    <div className="flex items-center gap-1">
                                        <button
                                            type="button"
                                            onClick={() => { void patchNote(note, { isPinned: !note.is_pinned }); }}
                                            disabled={busy}
                                            aria-pressed={note.is_pinned}
                                            title={note.is_pinned ? 'Unpin note' : 'Pin note'}
                                            aria-label={note.is_pinned ? 'Unpin note' : 'Pin note'}
                                            className="rounded-md p-1 transition hover:bg-black/10 disabled:opacity-50"
                                            style={{ color: palette.accent }}
                                            data-scratchpad-pin={note.id}
                                        >
                                            <PinIcon filled={note.is_pinned} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => (editing ? setEditingId(null) : startEdit(note))}
                                            disabled={busy}
                                            title={editing ? 'Cancel editing' : 'Edit note'}
                                            aria-label={editing ? 'Cancel editing' : 'Edit note'}
                                            className="rounded-md p-1 transition hover:bg-black/10 disabled:opacity-50"
                                            style={{ color: palette.accent }}
                                            data-scratchpad-edit={note.id}
                                        >
                                            {editing ? <CloseIcon /> : <PencilIcon />}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => { void removeNote(note); }}
                                            disabled={busy}
                                            title="Delete note"
                                            aria-label="Delete note"
                                            className="rounded-md p-1 transition hover:bg-black/10 disabled:opacity-50"
                                            style={{ color: palette.accent }}
                                            data-scratchpad-delete={note.id}
                                        >
                                            <TrashIcon />
                                        </button>
                                    </div>
                                </div>

                                {editing ? (
                                    <div className="flex flex-col gap-2">
                                        <textarea
                                            value={editContent}
                                            maxLength={MAX_CONTENT}
                                            rows={5}
                                            onChange={event => setEditContent(event.target.value)}
                                            aria-label="Note text"
                                            className="w-full resize-y rounded-lg border border-black/15 bg-white/70 p-2 text-sm leading-6 outline-none"
                                            style={{ color: NOTE_INK }}
                                            data-scratchpad-editor={note.id}
                                        />
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <ColorPicker value={editColor} onChange={setEditColor} label="Note color" />
                                            <div className="flex items-center gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => setEditingId(null)}
                                                    className="app-secondary-button text-xs"
                                                >
                                                    Cancel
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => { void commitEdit(note); }}
                                                    disabled={busy || editContent.trim().length === 0}
                                                    className="app-primary-button inline-flex items-center gap-1.5 text-xs"
                                                    data-scratchpad-save={note.id}
                                                >
                                                    <CheckIcon />
                                                    {busy ? 'Saving…' : 'Save'}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                ) : (
                                    <p className="whitespace-pre-wrap break-words text-sm leading-6" style={{ color: NOTE_INK }}>
                                        {note.content}
                                    </p>
                                )}

                                <p className="mt-auto pt-1 text-[11px]" style={{ color: NOTE_INK_SOFT }}>
                                    {note.updated_at ? `Updated ${relativeTime(note.updated_at)}` : 'Saved'}
                                </p>
                            </li>
                        );
                    })}
                </ul>
            )}
        </section>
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
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="scratchpad-summary">
            <header className="flex flex-col gap-0.5">
                <p className="app-eyebrow">Scratchpad</p>
                <h3 className="app-title">Notes and drafts</h3>
            </header>

            {state === 'failed' ? (
                <p className="app-subtitle">The scratchpad is unavailable right now.</p>
            ) : state === 'loading' ? (
                <p className="app-subtitle" data-scratchpad-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="app-subtitle" data-scratchpad-summary-count={notes.length}>
                        {notes.length === 1 ? '1 note' : `${notes.length} notes`}
                        {pinnedCount > 0 ? ` · ${pinnedCount} pinned` : ''} for {who}.
                    </p>

                    {notes.length === 0 ? (
                        <p className="text-xs leading-5 text-zinc-500">No notes yet.</p>
                    ) : (
                        <ul className="flex flex-col gap-1.5" data-scratchpad-summary-list>
                            {previews.map(note => {
                                const palette = PALETTE[note.color];
                                return (
                                    <li key={note.id} className="flex items-start gap-2">
                                        <span
                                            aria-hidden="true"
                                            className="mt-1.5 h-2 w-2 shrink-0 rounded-full border"
                                            style={{ backgroundColor: palette.surface, borderColor: palette.border }}
                                        />
                                        <span className="min-w-0 flex-1 truncate text-xs text-zinc-700 dark:text-zinc-300">
                                            {note.is_pinned ? '★ ' : ''}{preview(note.content)}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                    )}

                    {draftPreview.length > 0 && (
                        <p className="truncate text-[11px] text-zinc-500" data-scratchpad-summary-draft>
                            Draft: {preview(draftPreview)}
                        </p>
                    )}
                </>
            )}

            <a href={PAGE_HREF} className="mt-auto text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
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
