import { ConflictException, GoneException, NotFoundException } from '@nestjs/common';

/** Machine-readable error codes so clients can branch without parsing messages. */
export type ErrorCode =
  | 'EMAIL_TAKEN'
  | 'EVENT_NOT_FOUND'
  | 'HOLD_NOT_FOUND'
  | 'ORDER_NOT_FOUND'
  | 'SEATS_UNAVAILABLE'
  | 'HOLD_NOT_ACTIVE'
  | 'HOLD_EXPIRED'
  | 'HOLD_ALREADY_CHECKED_OUT';

const body = (statusCode: number, code: ErrorCode, message: string, extra: object = {}) => ({
  statusCode,
  code,
  message,
  ...extra,
});

export const notFound = (code: ErrorCode, message: string) => new NotFoundException(body(404, code, message));
export const conflict = (code: ErrorCode, message: string, extra?: object) =>
  new ConflictException(body(409, code, message, extra));
export const gone = (code: ErrorCode, message: string) => new GoneException(body(410, code, message));
