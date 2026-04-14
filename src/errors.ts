export class PenguinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PenguinError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class APIRequestError extends PenguinError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'APIRequestError';
  }
}

export class NetworkError extends PenguinError {
  constructor(message: string, cause?: Error) {
    super(message);
    this.name = 'NetworkError';
    if (cause) this.cause = cause;
  }
}

export class TimeoutError extends PenguinError {
  constructor(public readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

export class ValidationError extends PenguinError {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}
