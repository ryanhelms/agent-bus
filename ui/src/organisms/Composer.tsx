import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Marker } from '../atoms/Marker';
import { StatusLight } from '../atoms/StatusLight';
import { longestSentenceWords, priorityOf } from '../domain/selectors';
import type { EnvelopeRecord, EnvelopeNeeds } from '../domain/types';
import { Disclosure } from '../molecules/Disclosure';

/** What the composer holds for one place. Kept per room so moving away keeps the text. */
export interface ComposerDraftValue {
  readonly body: string;
  /** null means "not chosen yet": the composer picks a marker that exists on the bus. */
  readonly marker: string | null;
  /** null means "the place's own address". */
  readonly to: string | null;
  readonly subject: string;
  readonly needs: 'none' | 'answer';
  readonly ttl: string;
}

export const EMPTY_DRAFT: ComposerDraftValue = {
  body: '',
  marker: null,
  to: null,
  subject: '',
  needs: 'none',
  ttl: '',
};

export type ComposerSubmitPayload =
  | {
      readonly kind: 'reply';
      readonly replyTo: string;
      readonly marker: string;
      readonly body: string;
    }
  | {
      readonly kind: 'send';
      readonly to: string;
      readonly room: string | null;
      readonly marker: string;
      readonly subject: string;
      readonly body: string;
      readonly needs: 'none' | 'answer';
      readonly ttl: string;
    };

export interface ComposerOutcome {
  readonly ok: boolean;
  readonly error: string | null;
}

export interface ComposerReplyTarget {
  readonly envelope: EnvelopeRecord;
  readonly displayName: string;
  readonly waiting: boolean;
}

export interface ComposerProps {
  /** Changes when the place changes; the composer then shows that place's draft. */
  readonly scopeKey: string;
  readonly placeholder: string;
  readonly defaultTo: string;
  readonly room: string | null;
  readonly markers: readonly string[];
  readonly draft: ComposerDraftValue;
  readonly replyingTo: ComposerReplyTarget | null;
  readonly sentenceLimit: number;
  /** True when the limit was read from this bus's config, false when it is the bus default. */
  readonly sentenceLimitFromConfig: boolean;
  readonly notices?: readonly string[];
  readonly isMac?: boolean;
  readonly onDraftChange: (draft: ComposerDraftValue) => void;
  readonly onClearReply: () => void;
  readonly onSubmit: (payload: ComposerSubmitPayload) => Promise<ComposerOutcome>;
}

const FALLBACK_MARKERS = ['PROGRESS', 'QUESTION', 'ANSWER', 'HANDOFF'] as const;

/** The marker the composer starts with: what the writer chose, else a sensible one that exists on this bus. */
export function resolveComposerMarker(
  chosen: string | null,
  markers: readonly string[],
  replyWaiting: boolean,
): string {
  const list = markers.length > 0 ? markers : FALLBACK_MARKERS;
  if (chosen && list.includes(chosen)) return chosen;
  if (replyWaiting && list.includes('ANSWER')) return 'ANSWER';
  if (list.includes('PROGRESS')) return 'PROGRESS';
  return list[0]!;
}

/**
 * Writes an envelope. It starts with the marker, because the marker says what
 * the envelope is for. It counts the longest sentence against the bus's limit.
 * A reply goes to its thread, so the fields a reply cannot carry are switched
 * off, with the reason in words.
 */
export function Composer({
  scopeKey,
  placeholder,
  defaultTo,
  room,
  markers,
  draft,
  replyingTo,
  sentenceLimit,
  sentenceLimitFromConfig,
  notices = [],
  isMac = false,
  onDraftChange,
  onClearReply,
  onSubmit,
}: ComposerProps) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const markerList = markers.length > 0 ? markers : FALLBACK_MARKERS;
  const marker = resolveComposerMarker(draft.marker, markers, replyingTo?.waiting ?? false);
  const replying = replyingTo !== null;
  const to = draft.to ?? defaultTo;

  useEffect(() => {
    setError(null);
  }, [scopeKey, replyingTo?.envelope.id]);

  useEffect(() => {
    if (replyingTo) bodyRef.current?.focus();
  }, [replyingTo?.envelope.id]);

  useLayoutEffect(() => {
    const ta = bodyRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, [draft.body, scopeKey]);

  const update = (patch: Partial<ComposerDraftValue>): void => {
    onDraftChange({ ...draft, ...patch });
  };

  const text = draft.body;
  const trimmed = text.trim();
  const longest = longestSentenceWords(text);
  const over = longest > sentenceLimit;
  const limitWord = sentenceLimitFromConfig ? `${sentenceLimit}` : `${sentenceLimit} (the bus default)`;
  const plainLine = !trimmed
    ? `Plain language: keep each sentence to ${limitWord} words.`
    : over
      ? `Longest sentence: ${longest} words. The bus accepts ${limitWord}.`
      : `Longest sentence: ${longest} of ${sentenceLimit} words.`;

  const handleSend = async (): Promise<void> => {
    if (!trimmed || sending) return;
    setSending(true);
    setError(null);
    const payload: ComposerSubmitPayload = replyingTo
      ? { kind: 'reply', replyTo: replyingTo.envelope.id, marker, body: trimmed }
      : {
          kind: 'send',
          to: to.trim() || defaultTo,
          room,
          marker,
          subject: draft.subject.trim() || 'Update',
          body: trimmed,
          needs: draft.needs,
          ttl: draft.ttl.trim(),
        };
    const outcome = await onSubmit(payload);
    setSending(false);
    if (outcome.ok) {
      onDraftChange({ ...EMPTY_DRAFT, marker: draft.marker, to: draft.to });
      if (replyingTo) onClearReply();
      bodyRef.current?.focus();
    } else {
      setError(outcome.error ?? 'The bus did not accept the envelope.');
    }
  };

  const off = replying;
  const replyNeeds: EnvelopeNeeds | null = replyingTo ? replyingTo.envelope.needs : null;

  return (
    <form
      className="ck-composer"
      aria-label="Send envelope"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void handleSend();
      }}
    >
      {replyingTo ? (
        <p className="ck-replying">
          <span>
            {replyingTo.waiting ? 'Answering' : 'Replying to'} <b>{replyingTo.displayName}</b>
          </span>
          <Marker marker={replyingTo.envelope.marker} priority={priorityOf(replyingTo.envelope)} />
          {replyNeeds === 'answer' && !replyingTo.waiting ? <span className="ck-meta">already answered</span> : null}
          <button type="button" className="ck-mini" onClick={onClearReply}>
            Cancel reply
          </button>
        </p>
      ) : null}

      <div className="ck-box">
        <label className="sr-only" htmlFor="c-marker">
          Marker
        </label>
        <select
          className="ck-pickm"
          id="c-marker"
          name="marker"
          value={marker}
          onChange={(e) => update({ marker: (e.currentTarget as HTMLSelectElement).value })}
        >
          {markerList.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <textarea
          ref={bodyRef}
          id="c-body"
          name="body"
          rows={1}
          aria-label="Envelope body"
          aria-describedby="c-plain"
          aria-invalid={error ? 'true' : undefined}
          placeholder={placeholder}
          value={text}
          onInput={(e) => update({ body: (e.currentTarget as HTMLTextAreaElement).value })}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <button
          className="btn primary sm ck-send"
          type="submit"
          disabled={!trimmed || sending}
          aria-busy={sending ? 'true' : undefined}
        >
          {sending ? 'Sending' : 'Send'}{' '}
          <span className="kw" aria-hidden="true">{isMac ? "⌘ ↵" : "Ctrl ↵"}</span>
        </button>
      </div>

      {error ? (
        <p className="help err ab-send-err" role="alert">
          {error} Your text is still here.
        </p>
      ) : null}
      {notices.length > 0 ? (
        <div className="ab-notice" role="status">
          {notices.map((line, idx) => (
            <p key={idx}>{line}</p>
          ))}
        </div>
      ) : null}

      <div className="ck-foot">
        <p className="ck-plain" id="c-plain" data-state={!trimmed ? undefined : over ? 'warn' : 'ok'}>
          <StatusLight state={!trimmed ? 'idle' : over ? 'warn' : 'ok'} />
          <span>{plainLine}</span>
        </p>
        <Disclosure summary="Envelope options" className="ck-opts">
          {replying ? (
            <p className="ck-gap">A reply goes to its thread. To, Subject, Needs and TTL do not apply.</p>
          ) : null}
          <div className="ck-opts-g">
            <div className="field">
              <label htmlFor="c-to">To</label>
              <input
                className="input sm"
                id="c-to"
                name="to"
                autoComplete="off"
                value={replying ? replyingTo!.displayName : to}
                disabled={off}
                onInput={(e) => update({ to: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div className="field">
              <label htmlFor="c-subject">Subject</label>
              <input
                className="input sm"
                id="c-subject"
                name="subject"
                autoComplete="off"
                placeholder="Short summary"
                value={replying ? '' : draft.subject}
                disabled={off}
                onInput={(e) => update({ subject: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div className="field">
              <label htmlFor="c-needs">Needs</label>
              <select
                className="input sm"
                id="c-needs"
                name="needs"
                value={replying ? 'none' : draft.needs}
                disabled={off}
                onChange={(e) =>
                  update({ needs: (e.currentTarget as HTMLSelectElement).value === 'answer' ? 'answer' : 'none' })
                }
              >
                <option value="none">none</option>
                <option value="answer">answer</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="c-ttl">TTL (seconds)</label>
              <input
                className="input sm"
                id="c-ttl"
                name="ttl"
                inputMode="numeric"
                autoComplete="off"
                placeholder="Optional"
                value={replying ? '' : draft.ttl}
                disabled={off}
                onInput={(e) => update({ ttl: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>
          </div>
        </Disclosure>
      </div>
    </form>
  );
}
