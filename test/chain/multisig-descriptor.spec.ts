import { HDKey } from '@scure/bip32';
import { BITCOIN_NETWORKS } from '../../src/bitcoin/bitcoin-network';
import {
  RepeatedFingerprintError,
  canonicalMultisigDescriptor,
  deriveMultisigAddress,
  isMultisigDescriptor,
  multisigAccountKey,
  multisigKeyId,
  normalizedMultisigDescriptor,
  parseMultisigDescriptor,
  storedMultisigAddress,
} from '../../src/bitcoin/chain/multisig-descriptor';
import { deriveRegisteredAddress, parseRegisteredDescriptor } from '../../src/bitcoin/chain/registered-descriptor';
import { descriptorChecksum } from '../../src/bitcoin/chain/wallet-descriptor';
import { keyProofMessage } from '../../src/bitcoin/chain/device-account';
import { verifySignedMessage } from '../../src/bitcoin/signed-message';
import {
  CORE_VECTORS,
  DEVICE_A,
  DEVICE_B,
  Fingerprint,
  KEY_ORDER,
  PROOF_NONCE,
  WALLET_KEY,
  WALLET_PROOFS,
  WORDS,
  XPUBS,
  keyOf,
  keySetBody,
  withChecksum,
} from '../key-set.fixtures';
import { MAINNET, REGTEST, cosigners, ultraDescriptor, ultraDescriptorBody } from '../ultra.fixtures';

// Vectors computed with an independent implementation (bitcoinjs-lib 6 and bip32 4) from the same test seeds (32
// bytes of 1, 2 and 3), BIP-48 P2WSH account 0, and the BIP-380 reference checksum.
const MAINNET_DESCRIPTOR =
  'wsh(sortedmulti(2,' +
  '[4ba43603/48h/0h/0h/2h]xpub6DknhdAsmeDQc7uaCcTBvPM5HJ2sN2gaBmNiJJtpczK3hMQWdKeodaBUSgi9qJrMKqPLqPuNFa7egPzCn8oJ7uU1zzhgAeHvzgYpxqchsQS/<0;1>/*,' +
  '[8dfc9b34/48h/0h/0h/2h]xpub6FAQRNJPfe8DZextv3BwkyE9GovxWr6NPx5DFosrY4WDdAeu96gcry37PJrV9agkn2pRsLieS487vaom77nSinfuerwfz926ZaNwkjUbhdt/<0;1>/*,' +
  '[56c4fac3/48h/0h/0h/2h]xpub6Ewx2N9hNSArJyF35CUGhaZLuZxQPNmJzWVwmpoV9U7Xu5wqka93nd3zEzokew9MzkNV4u6TCVDkHHR6QHQuYEFaasKzWkrkncXHMXGNdZP/<0;1>/*))';
const MAINNET_CHECKSUM = 'vrjq0cma';
const REGTEST_CHECKSUM = 'fq8gmhj6';

const MAINNET_ADDRESSES: [0 | 1, number, string][] = [
  [0, 0, 'bc1qx8937xy0sfx6hpctgj26fktppey88y8tknj83dvh4gqtjr7ez6sqdmjwtf'],
  [0, 1, 'bc1qx6pwgsxavf8t0jqjz75m7xhyx2wj70q8cczzhe4rugvkt9x0e2wsgl22zf'],
  [1, 0, 'bc1qw0uxjc2vfvuct4030m59m784vegadapnf8qnvw06ds5jxkumgk6q3yr00z'],
  [1, 5, 'bc1qt7pfh35v0yhhmaqsm4cyx0hxx3520akh0kxvsex9xm627xjf30cs5a2ytd'],
];
const REGTEST_ADDRESSES: [0 | 1, number, string][] = [
  [0, 0, 'bcrt1qkpad42v3wkkt9hfww7vs7udr72pm32vyz5kgphkjm5m3z57pgz0swjhzs8'],
  [0, 1, 'bcrt1qnzwqxqtnmyz7tjuzxagfhkugl0g0h4ay3rgxjtx5233weskwdw0srrsk02'],
  [1, 0, 'bcrt1qrjmmzx3qrg6x24cq68rdc6qaepw0y8j5y7wnwdwf482hcv5pd5xqm844pr'],
  [1, 5, 'bcrt1q7wp2gpt5zw3ygldu4q5fn05756hsp0z40wvchnt3ngjnt29wgjqsly2p8a'],
];

const keys = cosigners();
const [a, b, c] = keys;
const key = (cosigner: (typeof keys)[number], origin = `${cosigner.fingerprint}/48h/1h/0h/2h`) =>
  `[${origin}]${cosigner.account.publicExtendedKey}/<0;1>/*`;
const wsh = (...parts: string[]) => `wsh(sortedmulti(${parts.join(',')}))`;

describe('DFX Ultra descriptor (2-of-3 P2WSH)', () => {
  it('matches the independent vectors on mainnet: checksum and addresses of both chains', () => {
    expect(ultraDescriptorBody(cosigners(true), true)).toBe(MAINNET_DESCRIPTOR);
    expect(descriptorChecksum(MAINNET_DESCRIPTOR)).toBe(MAINNET_CHECKSUM);
    const parsed = parseMultisigDescriptor(`${MAINNET_DESCRIPTOR}#${MAINNET_CHECKSUM}`, MAINNET);
    for (const [chain, index, address] of MAINNET_ADDRESSES) {
      expect(deriveMultisigAddress(parsed, chain, index).address).toBe(address);
    }
  });

  it('matches the independent vectors on regtest', () => {
    expect(ultraDescriptor()).toBe(`${ultraDescriptorBody(keys)}#${REGTEST_CHECKSUM}`);
    const parsed = parseMultisigDescriptor(ultraDescriptor(), REGTEST);
    for (const [chain, index, address] of REGTEST_ADDRESSES) {
      expect(deriveMultisigAddress(parsed, chain, index).address).toBe(address);
    }
  });

  it('derives the sorted witness script and the three derivations with fingerprints and full paths', () => {
    const derived = deriveMultisigAddress(parseMultisigDescriptor(ultraDescriptor(), REGTEST), 1, 5);
    const children = keys.map((cosigner) => Buffer.from(cosigner.account.deriveChild(1).deriveChild(5).publicKey!));
    const sorted = [...children].sort(Buffer.compare);
    expect(derived.witnessScript.toString('hex')).toBe(
      `52${sorted.map((child) => `21${child.toString('hex')}`).join('')}53ae`,
    );
    expect(derived.derivations.map((entry) => Buffer.from(entry.publicKey).toString('hex'))).toEqual(
      sorted.map((child) => child.toString('hex')),
    );
    const hardened = 0x80000000;
    for (const entry of derived.derivations) {
      const owner = keys[children.findIndex((child) => child.equals(Buffer.from(entry.publicKey)))];
      expect(entry.fingerprint).toBe(parseInt(owner.fingerprint, 16));
      expect(entry.path).toEqual([hardened + 48, hardened + 1, hardened, hardened + 2, 1, 5]);
    }
    expect(derived.chain).toBe(1);
    expect(derived.index).toBe(5);
    expect(derived.script.toString('hex')).toMatch(/^0020[0-9a-f]{64}$/);
  });

  it('accepts the descriptor without checksum, with apostrophes, upper-case fingerprints and in any key order', () => {
    const quoted = wsh(
      '2',
      key(c, `${c.fingerprint.toUpperCase()}/48'/1'/0'/2'`),
      key(a),
      key(b, `${b.fingerprint}/48H/1H/0H/2H`),
    );
    const parsed = parseMultisigDescriptor(quoted, REGTEST);
    expect(parsed.keys.map((entry) => entry.fingerprint)).toEqual([c.fingerprint, a.fingerprint, b.fingerprint]);
    expect(parsed.keys[0].path).toBe("m/48'/1'/0'/2'");
    expect(deriveMultisigAddress(parsed, 0, 0).address).toBe(REGTEST_ADDRESSES[0][2]);
    // The same key set, so the same registration.
    expect(multisigAccountKey(parsed)).toBe(multisigAccountKey(parseMultisigDescriptor(ultraDescriptor(), REGTEST)));
    expect(multisigAccountKey(parsed)).toMatch(/^wsh:[0-9a-f]{390}$/);
    // White space, as a line of an exported file has it, is not part of the descriptor.
    const spaced = ` ${quoted.replace(/,/g, ',\n  ')} `;
    const normalized = normalizedMultisigDescriptor(parseMultisigDescriptor(spaced, REGTEST));
    expect(normalized).toBe(
      `${wsh('2', key(c), key(a), key(b))}#${descriptorChecksum(wsh('2', key(c), key(a), key(b)))}`,
    );
    expect(parseMultisigDescriptor(normalized, REGTEST).keys).toHaveLength(3);
  });

  it.each([
    ['a wrong checksum', `${ultraDescriptorBody(keys)}#qqqqqqqq`, 'checksum'],
    ['two checksums', `${ultraDescriptor()}#${REGTEST_CHECKSUM}`, 'checksum'],
    ['another script', `sh(${ultraDescriptorBody(keys)})`, 'is not wsh'],
    ['multi instead of sortedmulti', `wsh(multi(2,${key(a)},${key(b)},${key(c)}))`, 'is not wsh'],
    ['threshold 1', wsh('1', key(a), key(b), key(c)), '2-of-3'],
    ['threshold 3', wsh('3', key(a), key(b), key(c)), '2-of-3'],
    ['two keys', wsh('2', key(a), key(b)), '2-of-3'],
    ['four keys', wsh('2', key(a), key(b), key(c), key(cosigners(false, [4])[0])), '2-of-3'],
    ['a key twice', wsh('2', key(a), key(a, `00000000/48h/1h/0h/2h`), key(b)), 'twice'],
    ['a key without origin', wsh('2', `${a.account.publicExtendedKey}/<0;1>/*`, key(b), key(c)), 'is not ['],
    [
      'a key without <0;1>',
      wsh('2', `[${a.fingerprint}/48h/1h/0h/2h]${a.account.publicExtendedKey}/*`, key(b), key(c)),
      'is not [',
    ],
    [
      'keys that name different chains',
      wsh('2', `[${a.fingerprint}/48h/1h/0h/2h]${a.account.publicExtendedKey}/0/*`, key(b), key(c)),
      'the same chains',
    ],
    ['an unhardened origin step', wsh('2', key(a, `${a.fingerprint}/48h/1h/0/2h`), key(b), key(c)), 'is not ['],
    ['purpose 84', wsh('2', key(a, `${a.fingerprint}/84h/1h/0h/2h`), key(b), key(c)), 'BIP-48'],
    ['script type 1 (P2SH-P2WSH)', wsh('2', key(a, `${a.fingerprint}/48h/1h/0h/1h`), key(b), key(c)), 'BIP-48'],
    ['the mainnet coin type', wsh('2', key(a, `${a.fingerprint}/48h/0h/0h/2h`), key(b), key(c)), 'BIP-48'],
    ['an account above 2^31-1', wsh('2', key(a, `${a.fingerprint}/48h/1h/2147483648h/2h`), key(b), key(c)), 'BIP-48'],
  ])('refuses %s', (_name, descriptor, message) => {
    expect(() => parseMultisigDescriptor(descriptor, REGTEST)).toThrow(message);
  });

  it('refuses a mainnet key on regtest, a private key and a key at another depth', () => {
    const mainnetKey = cosigners(true)[0];
    expect(() =>
      parseMultisigDescriptor(
        wsh(
          '2',
          `[${mainnetKey.fingerprint}/48h/1h/0h/2h]${mainnetKey.account.publicExtendedKey}/<0;1>/*`,
          key(b),
          key(c),
        ),
        REGTEST,
      ),
    ).toThrow('extended public key of this network');
    const privateKey = a.account.privateExtendedKey;
    expect(() =>
      parseMultisigDescriptor(
        wsh('2', `[${a.fingerprint}/48h/1h/0h/2h]${privateKey}/<0;1>/*`, key(b), key(c)),
        REGTEST,
      ),
    ).toThrow('private key');
    const shallow = HDKey.fromMasterSeed(Buffer.alloc(32, 1), { private: 0x04358394, public: 0x043587cf }).derive(
      "m/48'/1'/0'",
    );
    expect(() =>
      parseMultisigDescriptor(
        wsh('2', `[${a.fingerprint}/48h/1h/0h/2h]${shallow.publicExtendedKey}/<0;1>/*`, key(b), key(c)),
        REGTEST,
      ),
    ).toThrow('depth of a BIP-48 account key');
    // A script type 1h (P2SH-P2WSH) account key under a 2h origin: right depth, wrong child.
    const nested = HDKey.fromMasterSeed(Buffer.alloc(32, 1), { private: 0x04358394, public: 0x043587cf }).derive(
      "m/48'/1'/0'/1'",
    );
    expect(nested.depth).toBe(4);
    expect(() =>
      parseMultisigDescriptor(
        wsh('2', `[${a.fingerprint}/48h/1h/0h/2h]${nested.publicExtendedKey}/<0;1>/*`, key(b), key(c)),
        REGTEST,
      ),
    ).toThrow('BIP-48 P2WSH (2h) account key');
  });

  it('tells a multisig descriptor from a single-key one', () => {
    expect(isMultisigDescriptor(` ${ultraDescriptor()}`)).toBe(true);
    expect(isMultisigDescriptor('wpkh([00000000/84h/1h/0h]tpub/<0;1>/*)')).toBe(false);
  });
});

describe('the key set of DFXswiss/packages', () => {
  const ORDERS: Fingerprint[][] = [
    [WALLET_KEY, DEVICE_A, DEVICE_B],
    [WALLET_KEY, DEVICE_B, DEVICE_A],
    [DEVICE_A, WALLET_KEY, DEVICE_B],
    [DEVICE_A, DEVICE_B, WALLET_KEY],
    [DEVICE_B, WALLET_KEY, DEVICE_A],
    [DEVICE_B, DEVICE_A, WALLET_KEY],
  ];

  it.each([0, 1] as const)("has the frozen keys at m/48'/coin'/0'/2' with coin type %d", (coin) => {
    for (const fingerprint of Object.keys(WORDS) as Fingerprint[]) {
      const key = keyOf(fingerprint, coin);
      expect(key.fingerprint).toBe(fingerprint);
      expect(key.account.publicExtendedKey).toBe(XPUBS[coin][fingerprint]);
    }
  });

  it.each(CORE_VECTORS)('has the checksum and the addresses of Bitcoin Core on $blockchain', (vector) => {
    const { blockchain, coin, checksum, addresses } = vector;
    const network = BITCOIN_NETWORKS[blockchain];
    const one = parseMultisigDescriptor(`${keySetBody(KEY_ORDER[coin], coin)}#${checksum}`, network);
    for (const [chain, index, address] of addresses) {
      expect(deriveMultisigAddress(one, chain, index).address).toBe(address);
    }
    // Whatever the order it is given in, it is one key set: the same form, identity and addresses.
    for (const order of ORDERS) {
      const parsed = parseMultisigDescriptor(keySetBody(order, coin), network);
      expect(canonicalMultisigDescriptor(parsed)).toBe(`${keySetBody(KEY_ORDER[coin], coin)}#${checksum}`);
      expect(normalizedMultisigDescriptor(parsed)).toBe(withChecksum(keySetBody(order, coin)));
      expect(multisigKeyId(parsed)).toBe(multisigKeyId(one));
      expect(deriveMultisigAddress(parsed, 1, 7).address).toBe(addresses[3][2]);
    }
  });

  it('is read in every form a coordinator writes it', () => {
    const canonical = withChecksum(keySetBody());
    for (const chains of ['<0;1>', '0', '1']) {
      for (const hardened of ['h', 'H', "'"]) {
        const body = keySetBody([DEVICE_B, WALLET_KEY, DEVICE_A], 1, chains, hardened);
        for (const text of [body, withChecksum(body), ` ${body.replace(/,/g, ' ,\r\n\t')}\n`]) {
          expect(canonicalMultisigDescriptor(parseMultisigDescriptor(text, REGTEST))).toBe(canonical);
        }
      }
    }
    // The checksum is over the text as it was written, not over the stored form.
    const other = keySetBody(KEY_ORDER[1], 1, '0', "'");
    expect(() => parseMultisigDescriptor(`${other}#${canonical.split('#')[1]}`, REGTEST)).toThrow('checksum');
  });

  it('tells two keys with one master fingerprint only where the caller asks for it', () => {
    const twice = keySetBody().replace(`[${DEVICE_B}/`, `[${DEVICE_A}/`);
    expect(parseMultisigDescriptor(twice, REGTEST).keys).toHaveLength(3);
    expect(() => parseMultisigDescriptor(twice, REGTEST, { distinctFingerprints: true })).toThrow(
      RepeatedFingerprintError,
    );
  });

  it.each([
    ['Bitcoin', 0],
    ['BitcoinRegtest', 1],
  ] as const)('takes the proof the wallet key of the app makes on %s', (blockchain, coin) => {
    const network = BITCOIN_NETWORKS[blockchain];
    const parsed = parseMultisigDescriptor(keySetBody(ORDERS[0], coin), network);
    const { checksum } = CORE_VECTORS.find((vector) => vector.coin === coin) as (typeof CORE_VECTORS)[number];
    const message = keyProofMessage(canonicalMultisigDescriptor(parsed), PROOF_NONCE);
    expect(message).toBe(`DFX Web Wallet key proof ${checksum} ${PROOF_NONCE}`);
    const signature = Buffer.from(WALLET_PROOFS[coin], 'hex').toString('base64');
    const signing = (position: number) =>
      parsed.keys[position].key.deriveChild(0).deriveChild(0).publicKey as Uint8Array;
    expect(verifySignedMessage(signing(0), message, signature)).toBe(true);
    expect(verifySignedMessage(signing(1), message, signature)).toBe(false);
  });

  it('gives the scripts of an address from its stored keys, and none for other keys', () => {
    const parsed = parseMultisigDescriptor(keySetBody(), REGTEST);
    const derived = deriveMultisigAddress(parsed, 1, 7);
    const { address, publicKeys } = derived;
    expect(storedMultisigAddress(parsed, { address, chain: 1, index: 7, publicKeys })).toEqual(derived);
    // The same three keys at other places would name the wrong device for each.
    const others = deriveMultisigAddress(parsed, 1, 6).publicKeys;
    for (const stored of [
      { address, chain: 1, index: 7, publicKeys: others },
      { address, chain: 1, index: 7, publicKeys: publicKeys.slice(1) },
      { address, chain: 2, index: 7, publicKeys },
    ]) {
      expect(storedMultisigAddress(parsed, stored)).toBeUndefined();
    }
  });
});

describe('registered descriptors of the sync service', () => {
  it('parses and derives an Ultra descriptor', () => {
    const registered = parseRegisteredDescriptor(ultraDescriptor(), REGTEST);
    expect(registered.kind).toBe('multisig');
    const derived = deriveRegisteredAddress(registered, 1, 0);
    expect(derived.address).toBe(REGTEST_ADDRESSES[2][2]);
    expect(Object.keys(derived).sort()).toEqual(['address', 'keySet', 'script']);
    // What the sync stores with the address: the id of the key set and the three public keys.
    const parsed = parseMultisigDescriptor(ultraDescriptor(), REGTEST);
    expect(derived.keySet).toEqual({
      keyId: multisigKeyId(parsed),
      publicKeys: deriveMultisigAddress(parsed, 1, 0).publicKeys,
    });
  });

  it('parses and derives a single-key descriptor of every script type', () => {
    const account = HDKey.fromMasterSeed(Buffer.alloc(32, 1), { private: 0x04358394, public: 0x043587cf }).derive(
      "m/86'/1'/0'",
    );
    const registered = parseRegisteredDescriptor(
      `tr([00000000/86h/1h/0h]${account.publicExtendedKey}/<0;1>/*)`,
      REGTEST,
    );
    expect(registered.kind).toBe('single');
    expect(deriveRegisteredAddress(registered, 0, 0).address).toMatch(/^bcrt1p/);
  });

  it('throws for a descriptor of neither kind', () => {
    expect(() => parseRegisteredDescriptor('wsh(multi(1,x))', REGTEST)).toThrow();
    expect(() => parseRegisteredDescriptor('raw(00)', REGTEST)).toThrow();
  });
});
