export interface FingerprintProps {
  readonly fingerprint: string;
}

/** The numbered words of an enrollment fingerprint, made to be read aloud and checked. */
export function Fingerprint({ fingerprint }: FingerprintProps) {
  const words = fingerprint.split(/[\s-]+/).filter(Boolean);
  if (words.length < 2) {
    return <code className="mono">{fingerprint}</code>;
  }
  return (
    <ol className="ck-words" aria-label="Fingerprint words">
      {words.map((word, idx) => (
        <li key={`${idx}-${word}`}>{word}</li>
      ))}
    </ol>
  );
}
