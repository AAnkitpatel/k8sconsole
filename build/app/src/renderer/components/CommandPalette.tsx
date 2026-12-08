import { useEffect, useMemo, useRef, useState } from 'react';
import { call } from '../lib/api';
import { Modal } from './Dialogs';

export interface PaletteCommand {
  id: string;
  label: string;
  group: string;
  /** Shortcut shown next to the command. */
  keys?: string;
  run: () => void;
}

export interface ObjectHit {
  apiVersion: string;
  kind: string;
  namespace?: string;
  name: string;
}

/** Fuzzy-ish match: every query word must appear in the label; earlier and prefix matches rank higher. */
export function rankCommands(commands: PaletteCommand[], query: string): PaletteCommand[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return commands;
  const scored: Array<[number, PaletteCommand]> = [];
  for (const c of commands) {
    const text = `${c.label} ${c.group}`.toLowerCase();
    if (!words.every((w) => text.includes(w))) continue;
    const label = c.label.toLowerCase();
    const score = (label.startsWith(words[0]) ? 0 : label.includes(` ${words[0]}`) ? 1 : 2) * 1000 + label.length;
    scored.push([score, c]);
  }
  return scored.sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

/** True when a key press is aimed at a text field, so global shortcuts must ignore it. */
export function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable || !!t.closest?.('.xterm, .cm-editor, .monaco-editor');
}

export function CommandPalette({ open, onClose, commands, namespace, connected, onOpenObject }: { open: boolean; onClose: () => void; commands: PaletteCommand[]; namespace: string; connected: boolean; onOpenObject: (h: ObjectHit) => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [hits, setHits] = useState<ObjectHit[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    setHits([]);
    setTimeout(() => input.current?.focus(), 0);
  }, [open]);

  // Object names are searched in the cluster after a short pause in typing.
  useEffect(() => {
    if (!open || !connected || query.trim().length < 2) return setHits([]);
    let live = true;
    const t = setTimeout(() => {
      call('search:objects', query.trim(), namespace || undefined)
        .then((h) => live && setHits(h))
        .catch(() => live && setHits([]));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query, open, connected, namespace]);

  const ranked = useMemo(() => rankCommands(commands, query).slice(0, 50), [commands, query]);
  const rows: Array<{ key: string; label: string; group: string; keys?: string; run: () => void }> = useMemo(
    () => [
      ...ranked.map((c) => ({ key: c.id, label: c.label, group: c.group, keys: c.keys, run: c.run })),
      ...hits.map((h) => ({ key: `obj:${h.kind}/${h.namespace ?? ''}/${h.name}`, label: `${h.name}`, group: `${h.kind}${h.namespace ? ` · ${h.namespace}` : ''}`, run: () => onOpenObject(h) })),
    ],
    [ranked, hits, onOpenObject],
  );

  useEffect(() => setActive((a) => Math.min(a, Math.max(0, rows.length - 1))), [rows.length]);
  useEffect(() => {
    void (list.current?.querySelector(`[data-index="${active}"]`) as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  if (!open) return null;
  const choose = (i: number) => {
    const r = rows[i];
    if (!r) return;
    onClose();
    r.run();
  };
  return (
    <div className="palette-backdrop" onMouseDown={onClose}>
      <div className="palette" role="dialog" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()} data-testid="command-palette">
        <input
          ref={input}
          className="palette-input"
          placeholder={connected ? 'Go to a view, run a command or find an object by name…' : 'Go to a view or run a command…'}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, rows.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              choose(active);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            }
          }}
          aria-label="Command"
          data-testid="palette-input"
        />
        <div className="palette-list" ref={list} role="listbox">
          {rows.map((r, i) => (
            <button key={r.key} data-index={i} role="option" aria-selected={i === active} className={`palette-item ${i === active ? 'active' : ''}`} onMouseEnter={() => setActive(i)} onClick={() => choose(i)} data-testid="palette-item">
              <span className="palette-label">{r.label}</span>
              <span className="palette-group muted">{r.group}</span>
              {r.keys && <kbd>{r.keys}</kbd>}
            </button>
          ))}
          {rows.length === 0 && <div className="palette-empty muted">No matches.</div>}
        </div>
        <div className="palette-foot muted">
          <kbd>↑</kbd>
          <kbd>↓</kbd> move · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close · <kbd>?</kbd> all shortcuts
        </div>
      </div>
    </div>
  );
}

export const SHORTCUTS: Array<[string, string]> = [
  ['Ctrl/⌘ K', 'Command palette: views, commands and objects by name'],
  ['?', 'This list of shortcuts'],
  ['/', 'Focus the filter box of the current view'],
  ['g then o', 'Overview'],
  ['g then i', 'Issues'],
  ['g then m', 'Monitor'],
  ['g then p', 'Pods'],
  ['g then d', 'Deployments'],
  ['g then s', 'Services'],
  ['g then c', 'Change History'],
  ['g then a', 'Cluster Audit'],
  ['g then t', 'Event Timeline'],
  ['g then h', 'Helm Releases'],
  ['g then x', 'Certificates'],
  ['g then u', 'Upgrade Impact'],
  ['g then n', 'Network Path'],
  ['g then r', 'Traffic'],
  ['g then e', 'Add-ons'],
  ['Ctrl `', 'Toggle the terminal'],
  ['Alt 1…9', 'Switch to a pinned cluster'],
  ['Esc', 'Close a dialog'],
];

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <table className="kv-table shortcuts" data-testid="shortcut-help">
        <tbody>
          {SHORTCUTS.map(([k, d]) => (
            <tr key={k}>
              <td>
                <kbd>{k}</kbd>
              </td>
              <td>{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}
