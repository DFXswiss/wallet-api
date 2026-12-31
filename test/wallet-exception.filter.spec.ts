import { HttpException } from '@nestjs/common';
import { WalletErrors, walletError } from '../src/common/wallet-error';
import { WALLET_ERROR_CATALOG, WALLET_ERROR_REASONS } from '../src/common/wallet-error-catalog';
import { WalletExceptionFilter, walletParserErrorMiddleware } from '../src/common/wallet-exception.filter';

// Every error answer carries `Cache-Control: no-store` (README.md, "Wallet families"): respond() fails without it.
function respond(exception: unknown): { status: number; body: unknown } {
  let status: number | undefined;
  let body: unknown;
  const headers: Record<string, string> = {};
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({
        setHeader: (name: string, value: string) => {
          headers[name.toLowerCase()] = value;
        },
        status: (next: number) => {
          status = next;
          return {
            json: (payload: unknown) => {
              body = payload;
            },
          };
        },
      }),
    }),
  };
  new WalletExceptionFilter().catch(exception, host as any);
  if (status === undefined) {
    throw new Error('filter did not set a status');
  }
  expect(headers).toEqual({ 'cache-control': 'no-store' });
  return { status, body };
}

describe('wallet exception filter', () => {
  it('keeps the code and status of an HttpException', () => {
    expect(respond(new HttpException({ code: 'AddressConflict', message: 'taken' }, 409))).toEqual({
      status: 409,
      body: { statusCode: 409, code: 'AddressConflict', message: 'AddressConflict' },
    });
  });

  it('answers the user sentence, retryable, and the payment of a code of the catalog', () => {
    expect(respond(walletError(409, 'PaymentUnresolved', { prepareId: 'p-1' }))).toEqual({
      status: 409,
      body: {
        statusCode: 409,
        code: 'PaymentUnresolved',
        message: 'PaymentUnresolved',
        userMessage: WALLET_ERROR_CATALOG.PaymentUnresolved.userMessage,
        retryable: true,
        prepareId: 'p-1',
      },
    });
    expect(respond(walletError(409, 'PaymentUnresolved', { prepareId: 'p-1', openCryptoPayId: 'o-1' }))).toMatchObject({
      body: { prepareId: 'p-1', openCryptoPayId: 'o-1' },
    });
    expect(respond(walletError(410, 'PrepareExpired'))).toEqual({
      status: 410,
      body: {
        statusCode: 410,
        code: 'PrepareExpired',
        message: 'PrepareExpired',
        userMessage: WALLET_ERROR_CATALOG.PrepareExpired.userMessage,
        retryable: false,
      },
    });
    // With its cause: the reason, and the sentence of the reason instead of the code's.
    expect(respond(walletError(410, 'PrepareExpired', { reason: 'inputsSpent' }))).toEqual({
      status: 410,
      body: {
        statusCode: 410,
        code: 'PrepareExpired',
        message: 'PrepareExpired',
        userMessage: WALLET_ERROR_REASONS.inputsSpent.userMessage,
        retryable: false,
        reason: 'inputsSpent',
      },
    });
    // A code outside the catalog keeps message equal to the code and has no retryable.
    expect(respond(walletError(403, 'WalletFamilyDisabled'))).toEqual({
      status: 403,
      body: { statusCode: 403, code: 'WalletFamilyDisabled', message: 'WalletFamilyDisabled' },
    });
    // A retryable without a user sentence is not passed on, and message stays the code.
    expect(
      respond(new HttpException({ code: 'Odd', message: 'free text', retryable: true, prepareId: 7 }, 409)),
    ).toEqual({
      status: 409,
      body: { statusCode: 409, code: 'Odd', message: 'Odd' },
    });
  });

  it('passes on the bounds of FeeRateOutOfRange, fractions such as 0.1 included, and nothing else under their names', () => {
    expect(respond(walletError(422, 'FeeRateOutOfRange', { min: 0.1, max: 12.5 }))).toEqual({
      status: 422,
      body: {
        statusCode: 422,
        code: 'FeeRateOutOfRange',
        message: 'FeeRateOutOfRange',
        userMessage: WALLET_ERROR_CATALOG.FeeRateOutOfRange.userMessage,
        retryable: false,
        min: 0.1,
        max: 12.5,
      },
    });
    for (const [min, max] of [
      ['1', '15'],
      [Number.POSITIVE_INFINITY, Number.NaN],
      [null, undefined],
    ]) {
      expect(respond(new HttpException({ code: 'Odd', message: 'x', min, max }, 422))).toEqual({
        status: 422,
        body: { statusCode: 422, code: 'Odd', message: 'Odd' },
      });
    }
  });

  it('passes on the packageFee of FeeExceedsAmount with its sentence, and nothing that is no whole number of sats', () => {
    expect(respond(walletError(422, 'FeeExceedsAmount', { packageFee: 525 }))).toEqual({
      status: 422,
      body: {
        statusCode: 422,
        code: 'FeeExceedsAmount',
        message: 'FeeExceedsAmount',
        userMessage: WALLET_ERROR_CATALOG.FeeExceedsAmount.packageFeeMessage,
        retryable: false,
        packageFee: 525,
      },
    });
    expect(respond(walletError(422, 'FeeExceedsAmount', { packageFee: 0 })).body).toMatchObject({
      userMessage: WALLET_ERROR_CATALOG.FeeExceedsAmount.userMessage,
      packageFee: 0,
    });
    for (const packageFee of ['5', -1, 1.5, Number.NaN, null]) {
      expect(respond(new HttpException({ code: 'Odd', message: 'x', packageFee }, 422))).toEqual({
        status: 422,
        body: { statusCode: 422, code: 'Odd', message: 'Odd' },
      });
    }
  });

  it('passes on the replacedBy of PaymentSpedUp, a txid, and nothing else under its name', () => {
    const txid = 'ab'.repeat(32);
    expect(respond(walletError(409, 'PaymentSpedUp', { replacedBy: txid }))).toEqual({
      status: 409,
      body: {
        statusCode: 409,
        code: 'PaymentSpedUp',
        message: 'PaymentSpedUp',
        userMessage: WALLET_ERROR_CATALOG.PaymentSpedUp.userMessage,
        retryable: false,
        replacedBy: txid,
      },
    });
    // Every hex digit, the decimal ones as well.
    const digits = '0123456789abcdef'.repeat(4);
    expect(respond(walletError(409, 'PaymentSpedUp', { replacedBy: digits })).body).toMatchObject({
      replacedBy: digits,
    });
    for (const replacedBy of [
      'AB'.repeat(32),
      'ab'.repeat(31),
      'ab'.repeat(31) + 'a',
      'z'.repeat(64),
      `${txid}0`,
      ` ${txid}`,
      `${txid}\nmore`,
      [txid],
      7,
      null,
      undefined,
    ]) {
      expect(respond(new HttpException({ code: 'Odd', message: 'x', replacedBy }, 409))).toEqual({
        status: 409,
        body: { statusCode: 409, code: 'Odd', message: 'Odd' },
      });
    }
  });

  it('passes on the sendId of SparkInvoiceSendOpen, a UUID, and nothing else under its name', () => {
    const sendId = '6f1c2b1e-0000-4000-8000-00000000000d';
    expect(respond(WalletErrors.sparkInvoiceSendOpen(sendId))).toEqual({
      status: 409,
      body: { statusCode: 409, code: 'SparkInvoiceSendOpen', message: 'SparkInvoiceSendOpen', sendId },
    });
    for (const other of [
      sendId.toUpperCase(),
      sendId.replaceAll('-', ''),
      sendId.slice(0, -1),
      `${sendId}0`,
      ` ${sendId}`,
      `${sendId}\nmore`,
      `{${sendId}}`,
      sendId.replace('6f', 'zz'),
      '',
      [sendId],
      { id: sendId },
      7,
      null,
      undefined,
    ]) {
      expect(respond(new HttpException({ code: 'Odd', message: 'x', sendId: other }, 409))).toEqual({
        status: 409,
        body: { statusCode: 409, code: 'Odd', message: 'Odd' },
      });
    }
  });

  it('passes on the reason of DestinationUnsupported with its sentence, any string as it is, and nothing else', () => {
    expect(respond(walletError(400, 'DestinationUnsupported', { reason: 'hostNotAllowed' }))).toEqual({
      status: 400,
      body: {
        statusCode: 400,
        code: 'DestinationUnsupported',
        message: 'DestinationUnsupported',
        userMessage: WALLET_ERROR_REASONS.hostNotAllowed.userMessage,
        retryable: false,
        reason: 'hostNotAllowed',
      },
    });
    // The filter checks only that `reason` is a string; `walletError` takes only the reasons of WALLET_ERROR_REASONS.
    expect(respond(new HttpException({ code: 'Odd', message: 'x', reason: 'unknown' }, 400))).toEqual({
      status: 400,
      body: { statusCode: 400, code: 'Odd', message: 'Odd', reason: 'unknown' },
    });
    for (const reason of [7, { hostNotAllowed: true }, ['hostNotAllowed'], true, null, undefined]) {
      expect(respond(new HttpException({ code: 'Odd', message: 'x', reason }, 400))).toEqual({
        status: 400,
        body: { statusCode: 400, code: 'Odd', message: 'Odd' },
      });
    }
  });

  it('passes on the index and the contact of ContactAddressDuplicate, the contact as id and name alone', () => {
    const contact = { id: '00000000-0000-4000-8000-0000000000c1', name: 'Alice' };
    const sentence = WALLET_ERROR_CATALOG.ContactAddressDuplicate;
    const body = { statusCode: 409, code: 'ContactAddressDuplicate', message: 'ContactAddressDuplicate', ...sentence };
    expect(respond(walletError(409, 'ContactAddressDuplicate', { index: 0, contact }))).toEqual({
      status: 409,
      body: { ...body, index: 0, contact },
    });
    expect(respond(walletError(409, 'ContactAddressDuplicate', { index: 3 }))).toEqual({
      status: 409,
      body: { ...body, index: 3 },
    });
    // Whatever else the contact carries stays here.
    const wide = { code: 'Odd', message: 'x', contact: { ...contact, address: 'secret' } };
    expect(respond(new HttpException(wide, 409)).body).toEqual({
      statusCode: 409,
      code: 'Odd',
      message: 'Odd',
      contact,
    });
    for (const odd of [
      { index: -1 },
      { index: 1.5 },
      { index: '1' },
      { index: null },
      { contact: null },
      { contact: 'Alice' },
      { contact: { id: contact.id } },
      { contact: { name: 'Alice' } },
      { contact: { id: 7, name: 'Alice' } },
    ]) {
      expect(respond(new HttpException({ code: 'Odd', message: 'x', ...odd }, 409))).toEqual({
        status: 409,
        body: { statusCode: 409, code: 'Odd', message: 'Odd' },
      });
    }
  });

  it('maps entity.parse.failed with status 400 to BadRequest', () => {
    const body = { statusCode: 400, code: 'BadRequest', message: 'BadRequest' };
    expect(respond({ type: 'entity.parse.failed', status: 400, message: 'invalid json' })).toEqual({
      status: 400,
      body,
    });
    expect(respond({ type: 'entity.parse.failed', statusCode: 400, message: 'invalid json' })).toEqual({
      status: 400,
      body,
    });
  });

  it('maps entity.too.large with status 413 to PayloadTooLarge', () => {
    const body = { statusCode: 413, code: 'PayloadTooLarge', message: 'PayloadTooLarge' };
    expect(respond({ type: 'entity.too.large', status: 413, message: 'request entity too large' })).toEqual({
      status: 413,
      body,
    });
    expect(respond({ type: 'entity.too.large', statusCode: 413, message: 'request entity too large' })).toEqual({
      status: 413,
      body,
    });
  });

  it('returns InternalServerError for a plain Error', () => {
    expect(respond(new Error('failed'))).toEqual({
      status: 500,
      body: { statusCode: 500, code: 'InternalServerError', message: 'InternalServerError' },
    });
  });

  it('returns InternalServerError for a SyntaxError with status 400 and a different type', () => {
    const exception = new SyntaxError('Unexpected token');
    Object.assign(exception, { status: 400, type: 'syntax.error' });
    expect(respond(exception)).toEqual({
      status: 500,
      body: { statusCode: 500, code: 'InternalServerError', message: 'InternalServerError' },
    });
  });

  it('returns InternalServerError when entity.parse.failed does not carry status 400', () => {
    expect(respond({ type: 'entity.parse.failed', status: 500, message: 'invalid json' })).toEqual({
      status: 500,
      body: { statusCode: 500, code: 'InternalServerError', message: 'InternalServerError' },
    });
  });

  it('maps a parser error through the Express error middleware', () => {
    const middleware = walletParserErrorMiddleware(new WalletExceptionFilter());
    expect(middleware).toHaveLength(4);
    let status: number | undefined;
    let body: unknown;
    const setHeader = jest.fn();
    const response = {
      headersSent: false,
      setHeader,
      status: (next: number) => {
        status = next;
        return {
          json: (payload: unknown) => {
            body = payload;
          },
        };
      },
    };
    const next = jest.fn();
    middleware({ type: 'entity.parse.failed', status: 400, statusCode: 400 }, {} as any, response as any, next);
    expect(next).not.toHaveBeenCalled();
    expect(status).toBe(400);
    expect(body).toEqual({ statusCode: 400, code: 'BadRequest', message: 'BadRequest' });
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  });

  it('leaves a parser error alone once headers are sent', () => {
    const middleware = walletParserErrorMiddleware(new WalletExceptionFilter());
    const error = { type: 'entity.parse.failed', status: 400, statusCode: 400 };
    const next = jest.fn();
    middleware(error, {} as any, { headersSent: true, status: jest.fn() } as any, next);
    expect(next).toHaveBeenCalledWith(error);
  });

  it('returns InternalServerError when status and statusCode disagree', () => {
    const body = { statusCode: 500, code: 'InternalServerError', message: 'InternalServerError' };
    expect(respond({ type: 'entity.parse.failed', status: 400, statusCode: 413 })).toEqual({ status: 500, body });
    expect(respond({ type: 'entity.too.large', status: 413, statusCode: 400 })).toEqual({ status: 500, body });
  });
  it('passes on whole seconds of retryAfter in the body and as the Retry-After header, and nothing else', () => {
    const answer = (exception: unknown) => {
      const headers: Record<string, string> = {};
      let body: unknown;
      const host = {
        switchToHttp: () => ({
          getResponse: () => ({
            setHeader: (name: string, value: string) => {
              headers[name.toLowerCase()] = value;
            },
            status: () => ({
              json: (payload: unknown) => {
                body = payload;
              },
            }),
          }),
        }),
      };
      new WalletExceptionFilter().catch(exception, host as any);
      return { headers, body };
    };
    expect(answer(walletError(429, 'EmailLoginRateLimited', { retryAfter: 840 }))).toEqual({
      headers: { 'cache-control': 'no-store', 'retry-after': '840' },
      body: {
        statusCode: 429,
        code: 'EmailLoginRateLimited',
        message: 'EmailLoginRateLimited',
        userMessage: 'Too many attempts. Please try again in a few minutes.',
        retryable: true,
        retryAfter: 840,
      },
    });
    for (const retryAfter of [0, -1, 1.5, Number.NaN, '60', null]) {
      expect(answer(new HttpException({ code: 'ChallengeRateLimited', retryAfter }, 429))).toEqual({
        headers: { 'cache-control': 'no-store' },
        body: { statusCode: 429, code: 'ChallengeRateLimited', message: 'ChallengeRateLimited' },
      });
    }
  });
});
