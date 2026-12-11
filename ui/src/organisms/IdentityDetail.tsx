import type { IdentityRecord } from '../domain/types';
import { CopyField } from '../molecules/CopyField';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface IdentityDetailProps {
  readonly identity: IdentityRecord;
}

export function IdentityDetail({ identity }: IdentityDetailProps) {
  const items: KeyValueItem[] = [
    { term: 'Address', value: <CopyField value={identity.address} label="Copy address" truncate={16} /> },
    { term: 'Collision policy', value: identity.collisionPolicy },
    { term: 'Repository', value: identity.repository, mono: Boolean(identity.repository) },
    {
      term: 'Session key',
      value: identity.sessionFingerprint ? (
        <CopyField value={identity.sessionFingerprint} label="Copy session fingerprint" truncate={16} />
      ) : null,
    },
  ];

  const metaItems: KeyValueItem[] = Object.entries(identity.metadata).map(([k, v]) => ({
    term: k,
    value: v,
    mono: true,
  }));

  return (
    <div className="inspector__section">
      <KeyValueList items={items} />
      {metaItems.length > 0 ? (
        <div className="inspector__section">
          <h3>Metadata</h3>
          <KeyValueList items={metaItems} />
        </div>
      ) : null}
    </div>
  );
}
