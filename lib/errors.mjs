// One error type for every refusal, so callers (and the CLI) can branch on `code`.
export class BusError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BusError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
