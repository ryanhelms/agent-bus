import { Time } from '../atoms/Time';
import type { EnrollRequest } from '../domain/types';
import { CopyField } from '../molecules/CopyField';
import { Fingerprint } from '../molecules/Fingerprint';
import { KeyValueList } from '../molecules/KeyValueList';

export interface EnrollDetailProps {
  readonly request: EnrollRequest;
  readonly approveTemplate: string;
}

export function EnrollDetail({ request, approveTemplate }: EnrollDetailProps) {
  return (
    <>
      <section className="ck-sec">
        <h3 className="ck-sec-t">{request.requester}</h3>
        <KeyValueList
          items={[
            { term: 'Request', value: <CopyField value={request.id} label="Copy request id" truncate={16} /> },
            { term: 'Host', value: request.host },
            { term: 'Adapters', value: request.adapters.length > 0 ? request.adapters.join(', ') : null, mono: true },
            { term: 'Requested', value: request.requestedAt ? <Time iso={request.requestedAt} /> : null },
            { term: 'Expires', value: request.expiresAt ? <Time iso={request.expiresAt} /> : null },
          ]}
        />
      </section>
      <section className="ck-sec">
        <h3 className="label">Fingerprint</h3>
        <Fingerprint fingerprint={request.fingerprint} />
        <p className="muted">Ask the requester to read the words to you. Approve only when every word matches.</p>
      </section>
      <section className="ck-sec">
        <h3 className="label">Approve from the CLI</h3>
        <CopyField block value={approveTemplate} label="Copy the approve command" />
      </section>
    </>
  );
}
