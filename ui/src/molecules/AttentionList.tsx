import { StatusLight } from '../atoms/StatusLight';
import type { AttentionItem } from '../domain/selectors';

export interface AttentionListProps {
  readonly items: readonly AttentionItem[];
  readonly onFollow?: () => void;
}

/** What on the bus needs a person now. Each line goes to the place that deals with it. */
export function AttentionList({ items, onFollow }: AttentionListProps) {
  if (items.length === 0) {
    return <p className="ab-attn-none">Nothing on the bus needs a person right now.</p>;
  }
  return (
    <ul className="ck-attn">
      {items.map((item) => (
        <li key={item.id}>
          <a href={item.href} data-tone={item.tone} onClick={() => onFollow?.()}>
            <StatusLight state={item.tone} />
            <span>{item.text}</span>
            <span className="ck-go" aria-hidden="true">
              →
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}
