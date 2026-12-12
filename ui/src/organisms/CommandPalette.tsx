import { useEffect, useRef, useState } from 'preact/hooks';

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

const MAX_SHOWN = 24;

/** Find a room, an agent, an envelope or a command, and go there. */
export function CommandPalette({ open, items, onClose }: CommandPaletteProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const chosenRef = useRef(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (open) {
      openerRef.current =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null;
      chosenRef.current = false;
      setQuery('');
      setActiveIdx(0);
      inputRef.current?.focus();
    } else if (!chosenRef.current && openerRef.current?.isConnected) {
      openerRef.current.focus();
      openerRef.current = null;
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
  const shown = filtered.slice(0, MAX_SHOWN);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIdx, q]);

  if (!open) return null;

  const choose = (item: PaletteItem): void => {
    chosenRef.current = true;
    onClose();
    item.onSelect();
  };

  return (
    <div
      className="pal-back"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pal"
        role="dialog"
        aria-modal="true"
        aria-label="Find a room, an agent or a command"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === 'Tab') {
            // The dialog holds focus: its only stops are the search and the close button.
            const stops = [inputRef.current, e.currentTarget.querySelector<HTMLElement>('.pal-in button')].filter(
              Boolean,
            ) as HTMLElement[];
            const idx = stops.indexOf(document.activeElement as HTMLElement);
            e.preventDefault();
            stops[(idx + (e.shiftKey ? stops.length - 1 : 1)) % stops.length]?.focus();
          }
        }}
      >
        <div className="pal-in">
          <span aria-hidden="true">&gt;</span>
          <input
            ref={inputRef}
            id="pal-q"
            type="text"
            autoComplete="off"
            spellcheck={false}
            placeholder="Type a room, an agent or a command"
            aria-label="Search"
            role="combobox"
            aria-expanded="true"
            aria-controls="pal-list"
            aria-autocomplete="list"
            aria-activedescendant={shown[activeIdx] ? `pal-o-${activeIdx}` : undefined}
            value={query}
            onInput={(e) => {
              setQuery((e.currentTarget as HTMLInputElement).value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const len = shown.length;
                if (len) setActiveIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : len - 1)) % len);
              } else if (e.key === 'Enter' && shown[activeIdx]) {
                e.preventDefault();
                choose(shown[activeIdx]!);
              }
            }}
          />
          <button type="button" onClick={onClose}>
            Esc
          </button>
        </div>
        <ul id="pal-list" role="listbox" aria-label="Results" ref={listRef}>
          {shown.map((item, idx) => (
            <li
              key={item.id}
              id={`pal-o-${idx}`}
              role="option"
              aria-selected={idx === activeIdx ? 'true' : 'false'}
              onClick={() => choose(item)}
              onMouseMove={() => {
                if (idx !== activeIdx) setActiveIdx(idx);
              }}
            >
              <span className="pl">{item.label}</span>
              <span className="pk">{item.group}</span>
            </li>
          ))}
          {shown.length === 0 ? (
            <li className="none" role="presentation">
              Nothing matches. Try a room name, an agent or a view.
            </li>
          ) : null}
        </ul>
        <div className="pal-f">
          <span className="label">↑ ↓ move</span>
          <span className="label">Enter open</span>
          <span className="label pal-n" aria-live="polite">
            {filtered.length === 1 ? '1 result' : `${filtered.length} results`}
          </span>
        </div>
      </div>
    </div>
  );
}
