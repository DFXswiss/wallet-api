import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

type ExceptionBody = {
  statusCode?: number;
  code?: string;
  message?: string | string[];
  userMessage?: unknown;
  retryable?: unknown;
  prepareId?: unknown;
  openCryptoPayId?: unknown;
  min?: unknown;
  max?: unknown;
  packageFee?: unknown;
  replacedBy?: unknown;
  retryAfter?: unknown;
  sendId?: unknown;
  reason?: unknown;
  index?: unknown;
  contact?: unknown;
  assetId?: unknown;
  required?: unknown;
  available?: unknown;
  missing?: unknown;
};

/** A Bitcoin txid as the service stores and answers it: 64 lower-case hex digits. */
const TXID = /^[0-9a-f]{64}$/;

/** A UUID as the database answers it: lower-case hex digits in groups of 8, 4, 4, 4 and 12. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `retryAfter` of an error body when it is whole seconds (at least 1), else undefined. */
function retryAfterOf(body: ExceptionBody): number | undefined {
  const value = body.retryAfter;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/** `contact` of an error body as its id and name alone, or undefined when it has not both as strings. */
function contactOf(body: ExceptionBody): { id: string; name: string } | undefined {
  const { id, name } = (body.contact ?? {}) as { id?: unknown; name?: unknown };
  return typeof id === 'string' && typeof name === 'string' ? { id, name } : undefined;
}

/** A whole number in the smallest unit of an asset, decimal. */
const AMOUNT = /^[0-9]{1,79}$/;

/** What is missing of which asset, or nothing when the error body does not say all of it. */
function missingFundsOf({ assetId, ...body }: ExceptionBody): Record<string, string> {
  const amounts = [body.required, body.available, body.missing];
  return typeof assetId === 'string' && amounts.every((amount) => typeof amount === 'string' && AMOUNT.test(amount))
    ? ({ assetId, required: amounts[0], available: amounts[1], missing: amounts[2] } as Record<string, string>)
    : {};
}

/**
 * The answer of an error with a code: `message` is always the code, whatever text the exception carries (released
 * clients compare it). A code of the catalog (`walletError` set both) adds its `userMessage` and `retryable`;
 * `prepareId` and `openCryptoPayId` of `PaymentUnresolved`, the bounds `min` and `max` of `FeeRateOutOfRange` and
 * `min` of `FeeRateTooLow` (sat/vB in steps of 0.1, such as 0.1), the
 * `packageFee` of `FeeExceedsAmount` (whole sats), `replacedBy` of `PaymentSpedUp` (a txid: on submit the speed-up in
 * a block, on cancel the live version to cancel instead), `retryAfter` (whole seconds; the filter also sends it as
 * the `Retry-After` header), `sendId` of `SparkInvoiceSendOpen` (a UUID: the account's send that holds the invoice),
 * the `reason` of a code answered with one (`WALLET_ERROR_REASONS`), the `index` of the refused address of a contact,
 * the `contact` of `ContactAddressDuplicate`, and `assetId`, `required`, `available` and `missing` of
 * `InsufficientFunds` of an EVM network are passed on when `walletError` set them, each only in its own shape.
 */
function codedBody(status: number, body: ExceptionBody & { code: string }): Record<string, unknown> {
  const contact = contactOf(body);
  const catalogued = typeof body.retryable === 'boolean' && typeof body.userMessage === 'string';
  return {
    statusCode: status,
    code: body.code,
    message: body.code,
    ...(catalogued ? { userMessage: body.userMessage, retryable: body.retryable } : {}),
    ...(typeof body.prepareId === 'string' ? { prepareId: body.prepareId } : {}),
    ...(typeof body.openCryptoPayId === 'string' ? { openCryptoPayId: body.openCryptoPayId } : {}),
    ...(typeof body.min === 'number' && Number.isFinite(body.min) ? { min: body.min } : {}),
    ...(typeof body.max === 'number' && Number.isFinite(body.max) ? { max: body.max } : {}),
    ...(typeof body.packageFee === 'number' && Number.isSafeInteger(body.packageFee) && body.packageFee >= 0
      ? { packageFee: body.packageFee }
      : {}),
    ...(typeof body.replacedBy === 'string' && TXID.test(body.replacedBy) ? { replacedBy: body.replacedBy } : {}),
    ...(retryAfterOf(body) !== undefined ? { retryAfter: retryAfterOf(body) } : {}),
    ...(typeof body.sendId === 'string' && UUID.test(body.sendId) ? { sendId: body.sendId } : {}),
    ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    ...(typeof body.index === 'number' && Number.isSafeInteger(body.index) && body.index >= 0
      ? { index: body.index }
      : {}),
    ...(contact ? { contact } : {}),
    ...missingFundsOf(body),
  };
}

type ReportedError = {
  type?: unknown;
  status?: unknown;
  statusCode?: unknown;
};

function bodyParserFailure(exception: unknown): { statusCode: number; code: string } | null {
  if (typeof exception !== 'object' || exception === null) {
    return null;
  }
  const error = exception as ReportedError;
  if (error.type === 'entity.parse.failed' && statusAgrees(error, HttpStatus.BAD_REQUEST)) {
    return { statusCode: HttpStatus.BAD_REQUEST, code: 'BadRequest' };
  }
  if (error.type === 'entity.too.large' && statusAgrees(error, HttpStatus.PAYLOAD_TOO_LARGE)) {
    return { statusCode: HttpStatus.PAYLOAD_TOO_LARGE, code: 'PayloadTooLarge' };
  }
  return null;
}

function statusAgrees(error: ReportedError, expected: number): boolean {
  const statusMatches = error.status === expected;
  const statusCodeMatches = error.statusCode === expected;
  const statusConflicts = typeof error.status === 'number' && error.status !== expected;
  const statusCodeConflicts = typeof error.statusCode === 'number' && error.statusCode !== expected;
  return (statusMatches || statusCodeMatches) && !statusConflicts && !statusCodeConflicts;
}

export function walletParserErrorMiddleware(
  filter: WalletExceptionFilter,
): (error: unknown, request: Request, response: Response, next: NextFunction) => void {
  return (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    filter.catch(error, {
      switchToHttp: () => ({ getResponse: () => response }),
    } as ArgumentsHost);
  };
}

/**
 * Writes every error answer of the service: the refusals of guards (a static `@Header` of a route is set only after
 * its guards pass), of pipes and of the routes, the 404 of an unknown path, and the body parser's 400 and 413 before
 * routing. Each carries `Cache-Control: no-store`, so no cache keeps a refusal (README.md, "Wallet families").
 */
@Catch()
export class WalletExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    response.setHeader('Cache-Control', 'no-store');
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const original = exception.getResponse();
      if (typeof original === 'object' && original !== null) {
        const body = original as ExceptionBody;
        if (body.code) {
          const retryAfter = retryAfterOf(body);
          if (retryAfter !== undefined) {
            // The header and the body field always say the same.
            response.setHeader('Retry-After', String(retryAfter));
          }
          response.status(status).json(codedBody(status, { ...body, code: body.code }));
          return;
        }
        if (body.message && status === HttpStatus.BAD_REQUEST) {
          response.status(status).json({ statusCode: status, code: 'BadRequest', message: body.message });
          return;
        }
      }
      response.status(status).json({ statusCode: status, code: 'HttpError', message: exception.message });
      return;
    }
    const parsed = bodyParserFailure(exception);
    if (parsed) {
      response.status(parsed.statusCode).json({
        statusCode: parsed.statusCode,
        code: parsed.code,
        message: parsed.code,
      });
      return;
    }
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      code: 'InternalServerError',
      message: 'InternalServerError',
    });
  }
}
