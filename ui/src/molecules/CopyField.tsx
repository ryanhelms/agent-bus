import { useState } from 'preact/hooks';
import { IconButton } from '../atoms/IconButton';
import { Mono } from '../atoms/Mono';

export interface CopyFieldProps {
  readonly value: string;
  readonly label?: string;
  readonly truncate?: number;
  readonly block?: boolean;
}

export function CopyField({ value, label = 'Copy value', truncate, block = false }: CopyFieldProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = (): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    }
  };

  return (
    <span className={block ? 'copy-field copy-field--block' : 'copy-field'}>
      <Mono
        value={value}
        {...(truncate ? { truncate } : {})}
        className={truncate ? 'copy-field__value' : 'copy-field__value--wrap'}
      />
      <IconButton
        icon={copied ? 'check' : 'copy'}
        label={copied ? 'Copied' : label}
        onClick={(e) => {
          e.stopPropagation();
          handleCopy();
        }}
      />
    </span>
  );
}
