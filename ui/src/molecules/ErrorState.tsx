import { Button } from '../atoms/Button';

export interface ErrorStateProps {
  readonly title?: string;
  readonly message: string;
  readonly onRetry?: () => void;
}

export function ErrorState({ title = 'Unable to read from bus', message, onRetry }: ErrorStateProps) {
  return (
    <div className="ck-empty" data-tone="err" role="alert">
      <h2>{title}</h2>
      {message.trim() ? <p>{message}</p> : null}
      {onRetry ? (
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}
