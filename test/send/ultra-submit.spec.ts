import { randomUUID } from 'node:crypto';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { RBF_SEQUENCE } from '../../src/bitcoin/psbt-builder';
import { buildUnsignedMultisigPayment } from '../../src/bitcoin/ultra/ultra-psbt';
import { UltraService } from '../../src/bitcoin/ultra/ultra.service';
import { UltraPreparedRow, UltraStore } from '../../src/bitcoin/ultra/ultra.store';
import { isolatedConfig, walletCodeAsync } from '../bitcoin-fixtures';
import { cosign, cosigners, previousTransactionTo, ultraAddress } from '../ultra.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { ACCOUNT, MemorySendStore } from './send.fixtures';

const REGTEST = 'BitcoinRegtest';

// The whole submit on Postgres: ultra.db-spec.ts.
describe('Ultra submit of a payment that is out, while transactionPasskeyConfirmation is on', () => {
  /** A payment both keys signed, as its row, and the submit of it without a confirmation. */
  function setup(change: Partial<UltraPreparedRow> = {}) {
    const [a, b] = cosigners();
    const derived = ultraAddress(0, 0);
    const previous = previousTransactionTo(derived.script, 50_000, 10);
    const unsigned = buildUnsignedMultisigPayment(
      [
        {
          txid: previous.txid,
          vout: 0,
          value: 50_000,
          script: derived.script,
          previousTransaction: Buffer.from(previous.hex, 'hex'),
          witnessScript: derived.witnessScript,
          derivations: derived.derivations,
        },
      ],
      [{ value: 49_000, script: ultraAddress(0, 1).script }],
      RBF_SEQUENCE,
    );
    const row: UltraPreparedRow = {
      id: randomUUID(),
      walletAccountId: ACCOUNT,
      multisigDescriptorId: randomUUID(),
      txid: unsigned.txid,
      psbt: unsigned.storedPsbt,
      inputs: [],
      outputs: [],
      submittedAt: null,
      live: true,
      endReason: null,
      ...change,
    };
    const store = new MemorySendStore();
    const config = isolatedConfig({ ENVIRONMENT: 'loc' });
    const send = store as unknown as BitcoinSendStore;
    const features = featuresWith({ transactionPasskeyConfirmation: true });
    const service = new UltraService(
      config,
      {} as never,
      { findPrepared: async () => row } as unknown as UltraStore,
      send,
      new BitcoinSendService(config, send, features),
    );
    const psbt = cosign(cosign(unsigned.psbt, a), b);
    const submit = () => service.submit(ACCOUNT, REGTEST, { preparedId: row.id, psbt }, 'session');
    const broadcast = {
      httpStatus: 200,
      body: { txid: row.txid, prepareId: row.id, status: 'broadcast', alreadySubmitted: true },
    };
    return { store, row, submit, broadcast };
  }

  it('answers one marked submitted without an outbox row, once its transaction was in a block', async () => {
    const { store, submit, broadcast } = setup({ submittedAt: new Date(), live: false });
    await expect(submit()).resolves.toEqual(broadcast);
    expect(store.outbox.size).toBe(0);
  });

  it('answers one whose transaction was sent elsewhere, live or ended', async () => {
    for (const change of [{}, { live: false, endReason: 'superseded' as const }]) {
      const { store, row, submit, broadcast } = setup(change);
      store.seen.add(row.txid);
      await expect(submit()).resolves.toEqual(broadcast);
      expect(store.outbox.size).toBe(0);
    }
  });

  it('still asks for the confirmation of a payment that is not out', async () => {
    const { store, submit } = setup();
    expect(await walletCodeAsync(submit)).toEqual({ status: 403, code: 'TransactionConfirmationRequired' });
    expect(store.outbox.size).toBe(0);
  });
});
