import { HttpException } from '@nestjs/common';
import {
  BitcoinNetwork,
  MAINNET_PARAMS,
  REGTEST_PARAMS,
  TESTNET_PARAMS,
  bitcoinNetwork,
  decodeDestination,
} from '../../src/bitcoin/bitcoin-network';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { ContactAddresses } from '../../src/contacts/contact-addresses';
import { classifyDestination } from '../../src/destination/destination';
import { classifySparkDestination } from '../../src/spark/spark-destination';
import { p2pkh, p2shP2wpkh, p2tr, p2wpkh } from '../bitcoin-fixtures';
import { LINK, encodeLnurl } from '../lnurl/lnurl.fixtures';
import { bolt11Invoice } from '../spark/bolt11.fixtures';
import { KEY_G, VALID_SPARK_ADDRESS, encodeSpark, sparkPayload } from '../spark-address.fixtures';
import { WalletFamilies } from '../../src/config/wallet-families';
import { launchFamilies } from '../wallet-families.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { contactAddresses } from './contacts.fixtures';

const MAIN = p2wpkh(1, MAINNET_PARAMS);
const TEST = p2wpkh(1, TESTNET_PARAMS);
const REG = p2wpkh(1, REGTEST_PARAMS);

/** What `read` answers, or the status, code and position of its refusal. */
function outcome(addresses: ContactAddresses, raw: string, index = 0): unknown {
  try {
    return addresses.read(raw, index);
  } catch (error) {
    const { code, index: position } = (error as HttpException).getResponse() as { code: string; index: number };
    return [(error as HttpException).getStatus(), code, position];
  }
}

describe('which addresses the contact book takes', () => {
  const all = contactAddresses();

  it.each([
    ['a native segwit address', MAIN, MAIN, 'Bitcoin'],
    ['a taproot address', p2tr(1, MAINNET_PARAMS), p2tr(1, MAINNET_PARAMS), 'Bitcoin'],
    ['a legacy address', p2pkh(1, MAINNET_PARAMS), p2pkh(1, MAINNET_PARAMS), 'Bitcoin'],
    ['a script address', p2shP2wpkh(1, MAINNET_PARAMS), p2shP2wpkh(1, MAINNET_PARAMS), 'Bitcoin'],
    ['an address in capitals', MAIN.toUpperCase(), MAIN, 'Bitcoin'],
    ['white space around it', `  ${MAIN}\n`, MAIN, 'Bitcoin'],
    ['a bitcoin: URI of the address alone', `bitcoin:${MAIN}`, MAIN, 'Bitcoin'],
    ['a bitcoin: URI in capitals with an empty query', `BITCOIN:${MAIN.toUpperCase()}?`, MAIN, 'Bitcoin'],
    ['a test address, of the first test network that is on', TEST, TEST, 'BitcoinMutinynet'],
    ['a legacy test address', p2pkh(1, TESTNET_PARAMS), p2pkh(1, TESTNET_PARAMS), 'BitcoinMutinynet'],
    ['a regtest address', REG, REG, 'BitcoinRegtest'],
  ])('takes %s', (_case, raw, address, network) => {
    expect(outcome(all, raw)).toEqual({ address, kind: 'bitcoinAddress', family: 'bitcoin', network });
  });

  it('gives a test address to the first of its networks that is effective', () => {
    const on = (switches: Parameters<typeof networksWith>[0]) => contactAddresses(networksWith(switches));
    const legacy = p2pkh(1, TESTNET_PARAMS);
    expect(outcome(on({ BitcoinMutinynet: false }), TEST)).toMatchObject({ network: 'BitcoinTestnet4' });
    const regtestOnly = on({ BitcoinMutinynet: false, BitcoinTestnet4: false });
    expect(outcome(regtestOnly, legacy)).toMatchObject({ network: 'BitcoinRegtest' });
    expect(outcome(regtestOnly, TEST, 2)).toEqual([400, 'ContactAddressUnsupported', 2]);
  });

  it('takes a Spark address and a Lightning address, the latter in lower case, without looking it up', () => {
    expect(outcome(all, ` ${VALID_SPARK_ADDRESS} `)).toEqual({
      address: VALID_SPARK_ADDRESS,
      kind: 'sparkAddress',
      family: 'spark',
      network: 'Spark',
    });
    const fetched = jest.spyOn(globalThis, 'fetch');
    try {
      for (const raw of ['Alice@Example.com', 'lightning:alice@example.com']) {
        expect(outcome(all, raw)).toEqual({
          address: 'alice@example.com',
          kind: 'lightningAddress',
          family: 'spark',
          network: 'Lightning',
        });
      }
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
  });

  // A stored payment is matched to a contact by the address alone, so both hold the same letters.
  it.each([
    ['a Bitcoin address', MAIN],
    ['a Bitcoin address in capitals', ` ${MAIN.toUpperCase()} `],
    ['a legacy address', p2pkh(1, MAINNET_PARAMS)],
    ['a bitcoin: URI', `bitcoin:${MAIN.toUpperCase()}`],
    ['a test address', TEST.toUpperCase()],
    ['a regtest address', REG],
    ['a Spark address', VALID_SPARK_ADDRESS],
    ['a Spark address behind its prefix', ` LIGHTNING:${VALID_SPARK_ADDRESS}`],
    ['a Lightning address', 'Alice@Example.COM'],
  ])('gives %s the form, kind and family of the destination check and of a stored send', (_case, raw) => {
    const { address, kind, family, network } = all.read(raw, 0);
    const chain = bitcoinNetwork(kind === 'bitcoinAddress' ? network : 'Bitcoin') as BitcoinNetwork;
    const answer = classifyDestination(raw, {
      families: { bitcoin: true, spark: true },
      lnurl: {
        switches: { lnurl: true, openCryptoPay: true },
        hosts: LnurlHostList.forEnvironment('loc', undefined),
      },
      network: chain,
      now: 0,
    });
    // `normalized` of a Lightning address is the URL of its pay request; the address stands beside it.
    expect({ address, kind, family }).toEqual({
      address: answer.address ?? answer.normalized,
      kind: answer.kind,
      family: answer.family,
    });
    // What the send routes store: POST /v1/wallet/spark/send and POST /v1/wallet/bitcoin/:blockchain/prepare.
    if (kind === 'sparkAddress') {
      expect(address).toBe(classifySparkDestination(raw)?.destination);
    } else if (kind === 'bitcoinAddress') {
      expect(address).toBe(decodeDestination(chain, raw.trim().replace(/^bitcoin:/, '')).address);
      expect(network).toBe(answer.blockchain);
    }
  });

  it.each([
    ['a mainnet invoice', bolt11Invoice()],
    ['an invoice in capitals', bolt11Invoice().toUpperCase()],
    ['an invoice of a test network', bolt11Invoice({ hrp: 'lntb10u' })],
    ['an LNURL', encodeLnurl('https://pay.example.com/lnurlp/1')],
    ['an LNURL of a DFX payment link', encodeLnurl(LINK)],
    ['a DFX payment link', LINK],
    ['the payment page of a DFX payment link', `https://app.dfx.swiss/pl?lightning=${encodeLnurl(LINK)}`],
    ['an lnurlp: link', 'lnurlp://pay.example.com/lnurlp/1'],
    ['an LNURL to withdraw', 'lnurlw://pay.example.com/w/1'],
    ['a bitcoin: URI with an amount', `bitcoin:${MAIN}?amount=0.001`],
    ['a bitcoin: URI with a label', `bitcoin:${MAIN}?label=Alice`],
    ['a unified QR code', `bitcoin:?lightning=${bolt11Invoice()}`],
  ])('refuses %s as not reusable', (_case, raw) => {
    expect(outcome(all, raw, 4)).toEqual([400, 'ContactAddressNotReusable', 4]);
  });

  it.each([
    ['an empty text', ''],
    ['white space', '   '],
    ['any text', 'Alice'],
    ['an address with a wrong checksum', `${MAIN.slice(0, -1)}${MAIN.endsWith('q') ? 'p' : 'q'}`],
    ['mixed case', `${MAIN.slice(0, 10)}${MAIN.slice(10).toUpperCase()}`],
    ['a bitcoin: URI without a valid address', 'bitcoin:Alice'],
    ['two addresses', `${MAIN} ${TEST}`],
    ['an Ethereum address', '0x52908400098527886E0F7030069857D2E4169EE7'],
    ['a web page', 'https://example.com/alice'],
    ['a broken LNURL', `${encodeLnurl(LINK).slice(0, -1)}Q`],
    ['a Lightning address whose domain is no name', 'alice@example.7'],
    ['a Lightning address longer than the table holds', `${'a'.repeat(310)}@example.com`],
    ['a text longer than the destination check takes', 'a'.repeat(2049)],
  ])('refuses %s as unrecognized', (_case, raw) => {
    expect(outcome(all, raw, 1)).toEqual([400, 'ContactAddressUnrecognized', 1]);
  });

  it('refuses an address of a kind or network this environment does not pay', () => {
    const unsupported = [400, 'ContactAddressUnsupported', 0];
    const lightning = 'alice@example.com';
    // Bitcoin alone, on mainnet alone.
    const launch = contactAddresses(
      networksWith({ BitcoinMutinynet: false }, { families: launchFamilies(), environment: 'prd' }),
    );
    expect(outcome(launch, MAIN)).toMatchObject({ network: 'Bitcoin' });
    for (const raw of [TEST, REG, VALID_SPARK_ADDRESS, lightning]) {
      expect(outcome(launch, raw)).toEqual(unsupported);
    }
    const sparkOnly = new WalletFamilies({ bitcoin: false, spark: true, evm: false });
    expect(outcome(contactAddresses(networksWith({}, { families: sparkOnly })), MAIN)).toEqual(unsupported);
    // A Spark address of a test network: the wallet's Spark network is mainnet.
    expect(outcome(all, encodeSpark(sparkPayload(KEY_G), 'sparkrt'))).toEqual(unsupported);
    // Spark and Lightning have a switch each; a Lightning address needs the lookup as well.
    expect(outcome(contactAddresses(networksWith({ Spark: false })), VALID_SPARK_ADDRESS)).toEqual(unsupported);
    expect(outcome(contactAddresses(networksWith({ Lightning: false })), lightning)).toEqual(unsupported);
    expect(outcome(contactAddresses(networksWith(), false), lightning)).toEqual(unsupported);
    expect(outcome(contactAddresses(networksWith(), false), VALID_SPARK_ADDRESS)).toMatchObject({ network: 'Spark' });
    // A host that is no public server is not paid either.
    expect(outcome(all, 'alice@printer.local')).toEqual(unsupported);
  });
});

describe('which stored addresses can be paid now', () => {
  it.each([
    ['bitcoinAddress', 'Bitcoin', undefined, 'otherNetwork'],
    ['sparkAddress', 'Spark', undefined, 'otherNetwork'],
    ['lightningAddress', 'Lightning', undefined, 'otherNetwork'],
    ['bitcoinAddress', 'BitcoinMutinynet', 'otherNetwork', undefined],
    ['bitcoinAddress', 'BitcoinTestnet4', 'otherNetwork', undefined],
    ['bitcoinAddress', 'BitcoinRegtest', 'otherNetwork', undefined],
  ] as const)('%s on %s by the network mode', (kind, network, mainnet, testnet) => {
    expect(contactAddresses().unusable(kind, network, 'mainnet')).toBe(mainnet);
    expect(contactAddresses().unusable(kind, network, 'testnet')).toBe(testnet);
  });

  it('answers unsupported before otherNetwork for a kind or network that is off', () => {
    const off = contactAddresses(networksWith({ Spark: false, BitcoinMutinynet: false }), false);
    for (const mode of ['mainnet', 'testnet'] as const) {
      expect(off.unusable('sparkAddress', 'Spark', mode)).toBe('unsupported');
      expect(off.unusable('lightningAddress', 'Lightning', mode)).toBe('unsupported');
      expect(off.unusable('bitcoinAddress', 'BitcoinMutinynet', mode)).toBe('unsupported');
      // A network this version does not know any more.
      expect(off.unusable('bitcoinAddress', 'BitcoinGone', mode)).toBe('unsupported');
    }
    expect(off.unusable('bitcoinAddress', 'Bitcoin', 'mainnet')).toBeUndefined();
  });
});
