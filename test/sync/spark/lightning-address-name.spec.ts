import { createHash } from 'node:crypto';
import {
  LIGHTNING_ADDRESS_NAME_LABEL,
  LIGHTNING_ADDRESS_NAME_PATTERN,
  isLightningAddressRegisterMessage,
  isLnurlMessage,
  lightningAddress,
  lightningAddressDescription,
  lightningAddressName,
  lightningAddressRegisterMessage,
} from '../../../src/sync/spark/lightning-address-name';
import { KEY_2G, KEY_3G, KEY_G, KEY_MINUS_G } from '../../spark-address.fixtures';

/**
 * The fixed test vectors of the name derivation v1 (docs/lightning-address.md, section 5). The device's derivation in
 * DFXswiss/packages (step L3) checks the same vectors; a change of one of them changes every address.
 */
const VECTORS: [domain: string, identity: string, name: string][] = [
  ['dfx.swiss', KEY_G, 'f37ee27f7d3264c7'],
  ['dfx.swiss', KEY_2G, 'd5df6289b690fa02'],
  ['dfx.swiss', KEY_3G, '6964893ea52e1414'],
  ['dfx.swiss', KEY_MINUS_G, '24c17ca96913f6d2'],
  ['example.com', KEY_G, '4a6296c2bae1a32d'],
  ['example.com', KEY_2G, '2ada5e9f88e16ea5'],
];

describe('the name of a Lightning address (derivation v1)', () => {
  it.each(VECTORS)('derives the name on %s of %s', (domain, identity, name) => {
    expect(lightningAddressName(domain, identity)).toBe(name);
    expect(name).toMatch(LIGHTNING_ADDRESS_NAME_PATTERN);
  });

  it('is the first 16 hex characters of the SHA-256 of the label, the domain and the identity, joined by LF', () => {
    expect(LIGHTNING_ADDRESS_NAME_LABEL).toBe('dfx-lightning-address:v1');
    const hash = createHash('sha256').update(`dfx-lightning-address:v1\ndfx.swiss\n${KEY_G}`).digest('hex');
    expect(lightningAddressName('dfx.swiss', KEY_G)).toBe(hash.slice(0, 16));
  });

  it('takes the domain and the identity in lower case', () => {
    expect(lightningAddressName('DFX.Swiss', KEY_G.toUpperCase())).toBe('f37ee27f7d3264c7');
  });

  it('gives one identity another name on every domain and two identities two names', () => {
    const names = new Set(VECTORS.map(([, , name]) => name));
    expect(names.size).toBe(VECTORS.length);
  });

  it.each([[''], ['04' + 'ab'.repeat(64)], [KEY_G.slice(2)], [`${KEY_G}00`], ['02' + 'zz'.repeat(32)]])(
    'refuses an identity that is no compressed public key: %s',
    (identity) => {
      expect(() => lightningAddressName('dfx.swiss', identity)).toThrow('compressed secp256k1 key');
    },
  );

  it('describes and names the address', () => {
    expect(lightningAddressDescription('f37ee27f7d3264c7', 'dfx.swiss')).toBe('Pay to f37ee27f7d3264c7@dfx.swiss');
    expect(lightningAddress('f37ee27f7d3264c7', 'dfx.swiss')).toBe('f37ee27f7d3264c7@dfx.swiss');
  });
});

describe('the register message', () => {
  const NAME = 'f37ee27f7d3264c7';
  const NOW = 1_800_000_000_000;
  const SECONDS = NOW / 1000;
  const expected = { domain: 'dfx.swiss', name: NAME };

  it('is the six fields of breez-lnurl v2, joined by LF', () => {
    const hash = createHash('sha256').update(`Pay to ${NAME}@dfx.swiss`).digest('hex');
    expect(lightningAddressRegisterMessage(NAME, 'dfx.swiss', SECONDS)).toBe(
      `breez-lnurl:v2\nregister\ndfx.swiss\n${NAME}\n${hash}\n${SECONDS}`,
    );
  });

  it('accepts exactly that message within 600 seconds of the clock', () => {
    for (const seconds of [SECONDS - 600, SECONDS, SECONDS + 600]) {
      const bytes = Buffer.from(lightningAddressRegisterMessage(NAME, 'dfx.swiss', seconds));
      expect(isLightningAddressRegisterMessage(bytes, expected, NOW)).toBe(true);
    }
    for (const seconds of [SECONDS - 601, SECONDS + 601]) {
      const bytes = Buffer.from(lightningAddressRegisterMessage(NAME, 'dfx.swiss', seconds));
      expect(isLightningAddressRegisterMessage(bytes, expected, NOW)).toBe(false);
    }
  });

  it('refuses bytes that are no UTF-8 and a timestamp of more than 15 digits', () => {
    expect(isLightningAddressRegisterMessage(Buffer.from([0xc3, 0x28]), expected, NOW)).toBe(false);
    const long = lightningAddressRegisterMessage(NAME, 'dfx.swiss', SECONDS).replace(/\d+$/, '1'.repeat(16));
    expect(isLightningAddressRegisterMessage(Buffer.from(long), expected, NOW)).toBe(false);
  });

  it('tells an LNURL message by its prefix', () => {
    expect(isLnurlMessage(Buffer.from('breez-lnurl:v2\nmetadata'))).toBe(true);
    expect(isLnurlMessage(Buffer.from('breez-lnurl:'))).toBe(true);
    expect(isLnurlMessage(Buffer.from('breez-lnurl'))).toBe(false);
    expect(isLnurlMessage(Buffer.from('xbreez-lnurl:'))).toBe(false);
    expect(isLnurlMessage(Buffer.alloc(0))).toBe(false);
  });
});
