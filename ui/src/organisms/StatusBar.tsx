import { useEffect, useState } from 'preact/hooks';

export interface StatusBarProps {
  /** live, reconnecting, disconnected, connecting or paused: the kit colours the word by it. */
  readonly busState: string;
  readonly busWord: string;
  readonly modeWord: string;
  /** Agents with an active lease, from the roster. */
  readonly activeAgents: number;
  readonly transport: string | null;
  readonly last: string | null;
}

/** The status line along the bottom. Every number here is read from the bus. */
export function StatusBar({ busState, busWord, modeWord, activeAgents, transport, last }: StatusBarProps) {
  const [clock, setClock] = useState(() => new Date().toTimeString().slice(0, 8));
  useEffect(() => {
    const id = window.setInterval(() => setClock(new Date().toTimeString().slice(0, 8)), 1000);
    return () => window.clearInterval(id);
  }, []);

  return (
    <footer className="status ck-status" aria-label="Bus status">
      <div className="wrap">
        <span className="run" data-state={busState}>
          // bus <b>{busWord}</b>
        </span>
        <span className="opt">
          mode <b>{modeWord}</b>
        </span>
        <span className="opt" title="Agents that hold a lease now">
          agents <b>{activeAgents}</b>
        </span>
        {transport ? (
          <span className="opt">
            transport <b>{transport}</b>
          </span>
        ) : null}
        <span className="clock" aria-hidden="true">
          {clock}
        </span>
        {last ? (
          <span className="last">
            last <b>{last}</b>
          </span>
        ) : null}
      </div>
    </footer>
  );
}
