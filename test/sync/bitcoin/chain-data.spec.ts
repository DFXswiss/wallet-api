import { createHash } from 'node:crypto';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import {
  addressFlows,
  addressScript,
  analyseTransaction,
  electrumStatus,
  parseHeader,
  scripthash,
} from '../../../src/sync/bitcoin/chain-data';
import { fundingTx, makeHeader, spendTx, testAccount } from '../support/chain-fixtures';

const regtest = BITCOIN_NETWORKS.BitcoinRegtest;

describe('chain data', () => {
  it('computes the Electrum scripthash of a script', () => {
    // Example of the Electrum protocol documentation (P2PKH of 1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa).
    const script = Buffer.from('76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac', 'hex');
    expect(scripthash(script)).toBe('8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161');
  });

  it('parses a block header: hash, time, parent', () => {
    // Bitcoin's genesis block.
    const genesis =
      '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c';
    expect(parseHeader(genesis)).toEqual({
      hash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
      time: new Date(1231006505 * 1000),
      previousHash: '00'.repeat(32),
    });
    const child = makeHeader('000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f', 1231006505);
    expect(parseHeader(child.hex).previousHash).toBe(
      '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
    );
    expect(() => parseHeader('00')).toThrow('invalid block header');
  });

  it('computes the Electrum status of a history', () => {
    expect(electrumStatus([])).toBeNull();
    expect(
      electrumStatus([
        { tx_hash: 'a', height: 1 },
        { tx_hash: 'b', height: 0 },
      ]),
    ).toBe(createHash('sha256').update('a:1:b:0:').digest('hex'));
  });

  it('gives the output script of an address of the network', () => {
    const account = testAccount();
    expect(addressScript(account.address(0, 0), regtest)).toEqual(account.script(0, 0));
    expect(() => addressScript('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', regtest)).toThrow();
  });

  it('analyses a raw transaction and checks its txid', () => {
    const account = testAccount();
    const funding = fundingTx([[account.address(0, 0), 5000n]]);
    const analysed = analyseTransaction(funding.hex, funding.txid);
    expect(analysed.txid).toBe(funding.txid);
    expect(analysed.vsize).toBeGreaterThan(0);
    const spend = spendTx(funding, 0, 5000n, account.key(0, 0), [[account.address(0, 1), 4000n]]);
    const signed = analyseTransaction(spend.hex, spend.txid);
    expect(signed.strippedHex.length).toBeLessThan(spend.hex.length);
    // Without witness it is the same transaction.
    expect(analyseTransaction(signed.strippedHex, spend.txid).txid).toBe(spend.txid);
    expect(() => analyseTransaction('zz', funding.txid)).toThrow('is not hex');
    expect(() => analyseTransaction('00', funding.txid)).toThrow('does not parse');
    expect(() => analyseTransaction(funding.hex, spend.txid)).toThrow(`has the txid ${funding.txid}`);
  });

  it('derives received, sent, spenders, and fees of a history', () => {
    const account = testAccount();
    const mine = account.script(0, 0);
    const funding = fundingTx([
      [account.address(0, 0), 10_000n],
      [account.address(0, 5), 1n],
    ]);
    const spend = spendTx(funding, 0, 10_000n, account.key(0, 0), [
      [account.address(1, 0), 6_000n],
      [account.address(0, 0), 3_000n],
    ]);
    const foreign = fundingTx([[account.address(1, 1), 7n]]);
    const mixed = spendTx(spend, 1, 3_000n, account.key(0, 0), [[account.address(1, 2), 2_500n]], foreign);
    const txs = new Map([funding, spend, mixed].map((tx) => [tx.txid, analyseTransaction(tx.hex, tx.txid)] as const));
    const { flows, spentBy, fees } = addressFlows(mine, txs);
    expect(flows.get(funding.txid)).toEqual({ received: 10_000n, sent: 0n });
    expect(flows.get(spend.txid)).toEqual({ received: 3_000n, sent: 10_000n });
    expect(flows.get(mixed.txid)).toEqual({ received: 0n, sent: 3_000n });
    expect(spentBy).toEqual(
      new Map([
        [`${funding.txid}:0`, spend.txid],
        [`${spend.txid}:1`, mixed.txid],
      ]),
    );
    expect(fees.get(spend.txid)).toBe(1_000n);
    expect(fees.has(funding.txid)).toBe(false);
    expect(fees.has(mixed.txid)).toBe(false);
  });
});
