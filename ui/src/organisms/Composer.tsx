import { useEffect, useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import { Icon } from '../atoms/Icon';
import { Input } from '../atoms/Input';
import { Select } from '../atoms/Select';
import { Textarea } from '../atoms/Textarea';
import type { EnvelopeRecord } from '../domain/types';
import { Disclosure } from '../molecules/Disclosure';
import { Field } from '../molecules/Field';

export interface ComposerSubmitPayload {
  readonly to: string;
  readonly room: string | null;
  readonly marker: string;
  readonly subject: string;
  readonly body: string;
  readonly needs: 'none' | 'answer';
  readonly ttl: string;
  readonly replyTo: string | null;
}

export interface ComposerProps {
  readonly defaultTo: string;
  readonly defaultRoom: string | null;
  readonly markers: readonly string[];
  readonly replyingTo: EnvelopeRecord | null;
  readonly error: string | null;
  readonly notices?: readonly string[];
  readonly onClearReply: () => void;
  readonly onSubmit: (payload: ComposerSubmitPayload) => Promise<boolean>;
}

export function Composer({
  defaultTo,
  defaultRoom,
  markers,
  replyingTo,
  error,
  notices = [],
  onClearReply,
  onSubmit,
}: ComposerProps) {
  const [body, setBody] = useState('');
  const [to, setTo] = useState(defaultTo);
  const [marker, setMarker] = useState(markers[0] ?? 'PROGRESS');
  const [subject, setSubject] = useState('');
  const [needs, setNeeds] = useState<'none' | 'answer'>('none');
  const [ttl, setTtl] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    setTo(defaultTo);
  }, [defaultTo]);

  const markerOptions = (markers.length > 0 ? markers : ['PROGRESS', 'QUESTION', 'ANSWER', 'HANDOFF']).map((m) => ({
    value: m,
    label: m,
  }));

  const handleSend = async (): Promise<void> => {
    const trimmed = body.trim();
    if (!trimmed) return;
    setSending(true);
    const ok = await onSubmit({
      to: to.trim() || defaultTo,
      room: defaultRoom,
      marker,
      subject: subject.trim() || (replyingTo ? replyingTo.subject : 'Update'),
      body: trimmed,
      needs,
      ttl: ttl.trim(),
      replyTo: replyingTo?.id ?? null,
    });
    setSending(false);
    if (ok) {
      setBody('');
      setSubject('');
      if (replyingTo) onClearReply();
    }
  };

  return (
    <form
      className="composer"
      aria-label="Send envelope"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSend();
      }}
    >
      {replyingTo ? (
        <div className="composer__replying">
          <span>Replying to {replyingTo.subject || replyingTo.id.slice(0, 8)}</span>
          <Button variant="quiet" size="sm" onClick={onClearReply}>
            Clear
          </Button>
        </div>
      ) : null}

      {error ? (
        <span className="field__error" role="alert">
          {error}
        </span>
      ) : notices.length > 0 ? (
        <div className="composer__notice" role="status">
          {notices.map((line, idx) => (
            <div key={idx}>{line}</div>
          ))}
        </div>
      ) : null}

      <div className="composer__row">
        <Textarea
          id="composer-body"
          aria-label="Envelope body"
          value={body}
          placeholder={defaultRoom ? `Send to #${defaultRoom}` : 'Write an envelope'}
          rows={2}
          onValueChange={setBody}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <Button type="submit" variant="primary" loading={sending} disabled={!body.trim()}>
          <Icon name="send" />
          <span>Send</span>
        </Button>
      </div>

      <Disclosure summary="Envelope options">
        <div className="composer__options">
          <Field id="composer-to" label="To">
            <Input id="composer-to" value={to} onValueChange={setTo} />
          </Field>
          <Field id="composer-marker" label="Marker">
            <Select id="composer-marker" value={marker} options={markerOptions} onValueChange={setMarker} />
          </Field>
          <Field id="composer-subject" label="Subject">
            <Input id="composer-subject" value={subject} placeholder="Short summary" onValueChange={setSubject} />
          </Field>
          <Field id="composer-needs" label="Needs">
            <Select
              id="composer-needs"
              value={needs}
              options={[
                { value: 'none', label: 'none' },
                { value: 'answer', label: 'answer' },
              ]}
              onValueChange={setNeeds}
            />
          </Field>
          <Field id="composer-ttl" label="TTL (seconds)">
            <Input id="composer-ttl" value={ttl} placeholder="Optional" onValueChange={setTtl} />
          </Field>
        </div>
      </Disclosure>
    </form>
  );
}
