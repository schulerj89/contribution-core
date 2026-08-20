/**
 * Typed failures.
 *
 * Invalid operations throw rather than clamping. A clamped operation produces a
 * plausible-but-wrong document, which for an offline system is the worst
 * outcome available: the corruption replays, persists, and syncs silently. A
 * throw surfaces it while it is still one draft on one device.
 */

export type OperationErrorCode =
  | 'UNKNOWN_BLOCK'
  | 'OFFSET_OUT_OF_RANGE'
  | 'INVALID_RANGE'
  | 'BLOCK_TYPE_MISMATCH'
  | 'NOT_ADJACENT'
  | 'INDEX_OUT_OF_RANGE'
  | 'UNSUPPORTED_OPERATION';

export class OperationError extends Error {
  readonly code: OperationErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: OperationErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(`[${code}] ${message}`);
    this.name = 'OperationError';
    this.code = code;
    this.details = details;
  }
}

export type SchemaErrorCode =
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'MALFORMED_DOCUMENT'
  | 'MALFORMED_OPERATION';

export class SchemaError extends Error {
  readonly code: SchemaErrorCode;

  constructor(code: SchemaErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SchemaError';
    this.code = code;
  }
}
