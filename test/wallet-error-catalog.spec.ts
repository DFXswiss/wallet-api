import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WalletErrors, walletError } from '../src/common/wallet-error';
import { REPLACEMENT_NOT_SENT, WALLET_ERROR_CATALOG, WALLET_ERROR_REASONS } from '../src/common/wallet-error-catalog';

/** Every source file below `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

/** The codes `walletError(status, 'Code')` raises in the files. */
function raisedCodes(files: string[]): Set<string> {
  const codes = new Set<string>();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(/walletError\(\s*\d{3},\s*'([A-Za-z]+)'/g)) {
      codes.add(match[1]);
    }
  }
  return codes;
}

describe('the codes of the payment routes', () => {
  it('has a user sentence and a retry hint for every code the payment routes raise', () => {
    // The modules of `account`, `prepare`, and `submit` that raise codes; the account view itself
    // (`ChainService.account`) raises `HistoryLimitInvalid`, `DescriptorNotRegistered` and `TooManyAddresses` besides
    // the codes of the descriptor and Esplora routes of the same file. The family guard and the session guard raise
    // codes of every route, which keep message equal to the code.
    const bitcoin = join(__dirname, '../src/bitcoin');
    const files = [
      'bitcoin-send.service.ts',
      'bitcoin-send.store.ts',
      'coin-selection.ts',
      'package-fee.ts',
      'raw-transaction.ts',
      'bitcoin-network.ts',
      'account-limiter.ts',
      'prepare-check-limiter.ts',
      'prepare-limiter.ts',
      'submit-limiter.ts',
      'chain/chain-networks.ts',
      'chain/wallet-selector.ts',
    ].map((file) => join(bitcoin, file));
    const raised = [...raisedCodes(files), 'HistoryLimitInvalid', 'DescriptorNotRegistered', 'TooManyAddresses'].sort();
    expect(raised.filter((code) => !WALLET_ERROR_CATALOG[code])).toEqual([]);
    expect(raised).toEqual(
      expect.arrayContaining(['PaymentUnresolved', 'PaymentNotSubmitted', 'PrepareExpired', 'InsufficientFunds']),
    );
  });

  it('has no entry that no route raises', () => {
    const raised = raisedCodes(sources(join(__dirname, '../src')));
    expect(Object.keys(WALLET_ERROR_CATALOG).filter((code) => !raised.has(code))).toEqual([]);
  });

  it('writes sentences for the user, never a code', () => {
    for (const [code, entry] of Object.entries(WALLET_ERROR_CATALOG)) {
      for (const sentence of [entry.userMessage, entry.packageFeeMessage ?? entry.userMessage]) {
        expect({ code, sentence: /^[A-Z].*[.]$/.test(sentence) && !sentence.includes(code) }).toEqual({
          code,
          sentence: true,
        });
      }
    }
  });

  // Clients show the sentence or key on it: the exact text and retry hint of each speed-up code whose sentence names
  // its causes (README.md "Speed up a transaction").
  it('answers the speed-up codes with these exact sentences and retry hints', () => {
    const codes = ['PaymentSpentOnward', 'FeeRateTooLow', 'ParentReplaced', 'AncestryUnknown', 'ParentFeeSufficient'];
    expect(Object.fromEntries(codes.map((code) => [code, WALLET_ERROR_CATALOG[code]]))).toEqual({
      PaymentSpentOnward: {
        userMessage:
          'Another payment spends or is about to spend an output of this payment, so it cannot be sped up now.',
        retryable: false,
      },
      FeeRateTooLow: {
        userMessage: 'This fee rate is too low for this speed-up. Please choose at least the rate named.',
        retryable: false,
      },
      ParentReplaced: {
        userMessage:
          'This transaction cannot be sped up: it left the mempool, or its sender replaced it or is replacing it with another version.',
        retryable: false,
      },
      AncestryUnknown: {
        userMessage:
          'The fees of this transaction and of the unconfirmed transactions it depends on are not all known yet. Please try again in a few minutes.',
        retryable: true,
      },
      ParentFeeSufficient: {
        userMessage:
          "This fee rate is not higher than the transaction's current fee rate. Please choose a higher fee rate.",
        retryable: false,
      },
    });
  });

  it('tells a fee that also pays for unconfirmed parents (packageFee above 0) with its own sentence', () => {
    const entry = WALLET_ERROR_CATALOG.FeeExceedsAmount;
    expect(walletError(422, 'FeeExceedsAmount', { packageFee: 525 }).getResponse()).toEqual({
      statusCode: 422,
      code: 'FeeExceedsAmount',
      message: 'FeeExceedsAmount',
      userMessage: entry.packageFeeMessage,
      retryable: false,
      packageFee: 525,
    });
    expect(entry.packageFeeMessage).toMatch(/not confirmed yet\. Choose a lower fee, wait for the confirmation/);
    for (const packageFee of [0, undefined]) {
      expect(walletError(422, 'FeeExceedsAmount', { packageFee }).getResponse()).toMatchObject({
        userMessage: entry.userMessage,
      });
    }
    // A code without such a sentence keeps its own, whatever packageFee says.
    expect(walletError(422, 'InsufficientFunds', { packageFee: 5 }).getResponse()).toMatchObject({
      userMessage: WALLET_ERROR_CATALOG.InsufficientFunds.userMessage,
    });
  });

  it("gives a reason its own sentence in place of the code's, and keeps the code", () => {
    for (const [reason, entry] of Object.entries(WALLET_ERROR_REASONS)) {
      expect({
        reason,
        sentence: /^[A-Z].*[.]$/.test(entry.userMessage) && !entry.userMessage.includes(reason),
      }).toEqual({ reason, sentence: true });
    }
    expect(WALLET_ERROR_REASONS.hostNotAllowed.userMessage).not.toBe(
      WALLET_ERROR_CATALOG.DestinationUnsupported.userMessage,
    );
    expect(walletError(400, 'DestinationUnsupported', { reason: 'hostNotAllowed' }).getResponse()).toEqual({
      statusCode: 400,
      code: 'DestinationUnsupported',
      message: 'DestinationUnsupported',
      userMessage: WALLET_ERROR_REASONS.hostNotAllowed.userMessage,
      retryable: false,
      reason: 'hostNotAllowed',
    });
  });

  // The app keys its translation on the English sentence, so the one of a queued payment stays as released.
  it('says that a payment is out and names only what conflicts with it, and asks to wait only for a queued one', () => {
    expect(WALLET_ERROR_CATALOG.PaymentUnresolved).toEqual({
      userMessage: 'Another payment from your account is still being sent. Please wait until it is sent or has failed.',
      retryable: true,
    });
    const sent = walletError(409, 'PaymentUnresolved', { prepareId: 'p', reason: 'alreadySent' });
    expect(sent.getResponse()).toEqual({
      statusCode: 409,
      code: 'PaymentUnresolved',
      message: 'PaymentUnresolved',
      userMessage:
        'This payment is already on its way, so it is not sent a second time. If it is not confirmed yet, you can speed it up or cancel it where the wallet offers this.',
      retryable: false,
      prepareId: 'p',
      reason: 'alreadySent',
    });
  });

  // A new payment, also one with a higher fee, can spend other coins than the one that is out: both would be made.
  it('never suggests a new payment or a higher fee while a payment is out', () => {
    const invites = /new payment|higher (network )?fee|Nothing left your wallet/;
    const sentence = (error: { getResponse(): unknown }) =>
      (error.getResponse() as { userMessage: string }).userMessage;
    expect(sentence(walletError(409, 'PaymentUnresolved', { reason: 'alreadySent' }))).not.toMatch(invites);
    expect(sentence(walletError(422, 'BroadcastRejected', { reason: 'refusedAfterSent' }))).not.toMatch(invites);
    // A cancellation or speed-up that was not sent: the payment it was to replace is out, whatever the reason.
    for (const code of ['PrepareExpired', 'BroadcastRejected', 'BroadcastFailed']) {
      for (const reason of [undefined, 'released', 'superseded', 'inputsSpent', 'feeTooLow'] as const) {
        const plain = walletError(410, code, reason ? { reason } : {});
        const replacement = walletError(410, code, reason ? { reason } : {}, true);
        expect(sentence(plain)).toMatch(invites);
        expect(sentence(replacement)).not.toMatch(invites);
        expect(replacement.getResponse()).toEqual({
          ...(plain.getResponse() as object),
          userMessage: REPLACEMENT_NOT_SENT,
        });
      }
    }
  });

  // Codes of Bitcoin the EVM routes answer too. Released clients translate by the sentence of the code, so it stays as it
  // is; the EVM routes answer the code with a reason, whose sentence names no network.
  it.each([
    [
      'AmountInvalid',
      'This amount is not valid. Please enter an amount of at least 1 sat and at most 21 million BTC.',
      WalletErrors.evmAmountInvalid(),
      'This amount is not valid. Please enter another amount.',
      400,
      false,
    ],
    [
      'BroadcastRejected',
      'The Bitcoin network refused this payment. Nothing left your wallet. Please start a new payment.',
      WalletErrors.evmBroadcastRejected(),
      'The network refused this payment. Nothing left your wallet. Please start a new payment.',
      422,
      false,
    ],
    [
      'ChainSyncStale',
      'The Bitcoin network data is not up to date. Please try again in a few seconds.',
      WalletErrors.evmChainSyncStale(),
      'The network data is not up to date. Please try again in a few seconds.',
      503,
      true,
    ],
    [
      'PaymentNotBroadcast',
      'This payment is still being sent. Please try again once the Bitcoin network has accepted it.',
      WalletErrors.evmPaymentNotBroadcast(),
      'This payment is still being sent. Please try again once the network has accepted it.',
      409,
      true,
    ],
  ])(
    'keeps the sentence of %s and gives the EVM routes one of their own',
    (code, sentence, evm, own, status, retry) => {
      const body = { statusCode: status, code, message: code, retryable: retry };
      expect(walletError(status, code).getResponse()).toEqual({ ...body, userMessage: sentence });
      expect(evm.getResponse()).toEqual({ ...body, userMessage: own, reason: `evm${code}` });
    },
  );

  it('says of what became of an EVM payment only what is proven', () => {
    const sentences = [
      ...['PaymentBeingChecked', 'PaymentInBlock', 'CancellationInBlock', 'PaymentReverted'].map(
        (code) => WALLET_ERROR_CATALOG[code],
      ),
      WALLET_ERROR_REASONS.evmPaymentCancelled,
      WALLET_ERROR_REASONS.evmPaymentInProgress,
      WALLET_ERROR_REASONS.evmPaymentOvertaken,
      WALLET_ERROR_REASONS.evmPrepareNotFound,
      WALLET_ERROR_REASONS.evmReplacementRejected,
    ].map(({ userMessage }) => userMessage);
    for (const sentence of sentences) {
      expect(sentence).not.toMatch(/nothing (left|was sent)|already confirmed|coins are back/i);
    }
    // A nonce can pass without any transaction that used it, so none is named.
    expect(WALLET_ERROR_REASONS.evmPaymentOvertaken.userMessage).toBe(
      'The transaction number (nonce) of this payment was used without it. Please check your balance before you send it again.',
    );
    expect(WalletErrors.evmPaymentCancelled().getResponse()).toMatchObject({
      code: 'PaymentCancelled',
      reason: 'evmPaymentCancelled',
    });
  });

  it('never says of a refused replacement that nothing left the wallet', () => {
    expect(WalletErrors.evmReplacementRejected().getResponse()).toEqual({
      statusCode: 422,
      code: 'BroadcastRejected',
      message: 'BroadcastRejected',
      reason: 'evmReplacementRejected',
      userMessage:
        'The network refused this change. Your original payment is still on its way. Please do not send it again.',
      retryable: false,
    });
  });

  it('puts the sentence, the retry hint, and the details into the error', () => {
    expect(walletError(409, 'PaymentUnresolved', { prepareId: 'p' }).getResponse()).toEqual({
      statusCode: 409,
      code: 'PaymentUnresolved',
      message: 'PaymentUnresolved',
      userMessage: WALLET_ERROR_CATALOG.PaymentUnresolved.userMessage,
      retryable: true,
      prepareId: 'p',
    });
    expect(walletError(401, 'SessionRequired').getResponse()).toEqual({
      statusCode: 401,
      code: 'SessionRequired',
      message: 'SessionRequired',
    });
  });
});
