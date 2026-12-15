import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { walletError } from '../src/common/wallet-error';
import { WALLET_ERROR_CATALOG } from '../src/common/wallet-error-catalog';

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
      expect({ code, sentence: /^[A-Z].*[.]$/.test(entry.userMessage) && !entry.userMessage.includes(code) }).toEqual({
        code,
        sentence: true,
      });
    }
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
