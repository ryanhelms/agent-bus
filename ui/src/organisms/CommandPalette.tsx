import { useEffect, useRef, useState } from 'preact/hooks';
import { Input } from '../atoms/Input';

export interface PaletteItem {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly keywords?: string;
  readonly onSelect: () => void;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly items: readonly PaletteItem[];
  readonly onClose: () => void;
}

export function CommandPalette({ open, items, onClose }: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const selectedRef = useRef(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      openerRef.current =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      selectedRef.current = false;
      setQuery('');
      setActiveIdx(0);
      el.showModal();
    } else if (!open && el.open) {
      el.close();
      if (!selectedRef.current && openerRef.current && openerRef.current.isConnected) {
        openerRef.current.focus();
      }
    }
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = q
    ? items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.group.toLowerCase().includes(q) ||
          (item.keywords?.toLowerCase().includes(q) ?? false),
      )
    : items;

  const choose = (item: PaletteItem): void => {
    selectedRef.current = true;
    onClose();
    item.onSelect();
  };

  return (
    <dialog
      ref={dialogRef}
      className="cmd-dialog"
      aria-label="Command palette"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="cmd-dialog__head">
        <Input
          id="cmd-palette-input"
          aria-label="Jump to view, room, or envelope id"
          value={query}
          placeholder="Jump to view, room, or envelope id"
          onValueChange={(next) => {
            setQuery(next);
            setActiveIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActiveIdx((i) => Math.min(filtered.length - 1, i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIdx((i) => Math.max(0, i - 1));
            } else if (e.key === 'Enter' && filtered[activeIdx]) {
              e.preventDefault();
              choose(filtered[activeIdx]!);
            }
          }}
        />
      </div>
      <ul className="cmd-dialog__list" role="listbox">
        {filtered.slice(0, 24).map((item, idx) => (
          <li key={item.id}>
            <button
              type="button"
              role="option"
              className="cmd-dialog__item"
              aria-selected={idx === activeIdx ? 'true' : 'false'}
              onClick={() => choose(item)}
            >
              <span>{item.label}</span>
              <span className="cmd-dialog__group">{item.group}</span>
            </button>
          </li>
        ))}
        {filtered.length === 0 ? (
          <li className="page-note">No matching views, rooms, or envelopes.</li>
        ) : null}
      </ul>
    </dialog>
  );
}
