import { bech32m } from '@scure/base';
import { fromHex, leafHash, p2mrAddress, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction } from '../../../src/waystone/p2mr-transaction';
import { ISOLATED_REGTEST_ENVIRONMENTS } from '../../../src/bitcoin/chain/chain-networks';
import {
  SHARED_ENVIRONMENTS,
  SHARED_EXPLORER_URL,
  liveAvailable,
  readWaystoneLiveConfig,
} from '../../../src/waystone/live/live-config';
import {
  BURN_ADDRESS,
  DEMO_LEAF_VERSION,
  LIVE_KEY_TYPES,
  isLiveKey,
  isLiveKeyType,
  liveOutput,
  p2mrScriptOfAddress,
  pushData,
  txidOf,
} from '../../../src/waystone/live/live-keys';
import { WaystoneRegtestService } from '../../../src/waystone/waystone-regtest.service';
import { K1_KEY, P521_KEY } from './live.fixtures';

describe('the keys and scripts of the live regtest path', () => {
  it('knows the three key types with their flags and lengths', () => {
    expect(LIVE_KEY_TYPES).toEqual({
      secp521r1: { flag: 0xa1, length: 66 },
      'secp256k1+secp521r1': { flag: 0xa3, length: 98 },
      'secp256k1+secp521r1+shrincs': { flag: 0xa7, length: 146 },
    });
    expect(isLiveKeyType('secp256k1+secp521r1+shrincs')).toBe(true);
    expect(isLiveKeyType('secp521r1')).toBe(true);
    expect(isLiveKeyType('secp256k1+secp521r1')).toBe(true);
    expect(isLiveKeyType('secp256k1')).toBe(false);
    expect(isLiveKeyType('__proto__')).toBe(false);
    expect(isLiveKeyType(1)).toBe(false);
  });

  it.each([
    ['secp521r1', P521_KEY, true],
    ['secp521r1', `00${'ff'.repeat(65)}`, true],
    ['secp521r1', `01${'ff'.repeat(64)}fe`, true],
    ['secp521r1', `01${'ff'.repeat(65)}`, false],
    ['secp521r1', `02${'00'.repeat(65)}`, false],
    ['secp521r1', P521_KEY.slice(2), false],
    ['secp256k1+secp521r1', `${K1_KEY}${P521_KEY}`, true],
    ['secp256k1+secp521r1', `${'ff'.repeat(32)}${P521_KEY}`, false],
    ['secp256k1+secp521r1', `${K1_KEY}${'ff'.repeat(66)}`, false],
    ['secp256k1+secp521r1', P521_KEY, false],
  ] as const)('judges a %s key %#', (keyType, key, valid) => {
    expect(isLiveKey(keyType, fromHex(key))).toBe(valid);
  });

  it('pushes up to 75 bytes directly and longer data with OP_PUSHDATA1', () => {
    expect(toHex(pushData(new Uint8Array(75).fill(1)))).toBe(`4b${'01'.repeat(75)}`);
    expect(toHex(pushData(new Uint8Array(76).fill(1)))).toBe(`4c4c${'01'.repeat(76)}`);
  });

  it.each([
    // flag || key: 67 bytes, pushed directly; 99 bytes, pushed with OP_PUSHDATA1.
    ['secp521r1', P521_KEY, 'a1', '43'],
    ['secp256k1+secp521r1', `${K1_KEY}${P521_KEY}`, 'a3', '4c63'],
  ] as const)('builds the two demo leaves and the P2MR output of a %s key', (keyType, key, flag, push) => {
    const output = liveOutput(keyType, fromHex(key));
    const leaf0 = `${push}${flag}${key}ac`;
    expect(output.flag).toBe(parseInt(flag, 16));
    expect(toHex(output.leafScript)).toBe(leaf0);
    const hash0 = leafHash(fromHex(leaf0), DEMO_LEAF_VERSION);
    const hash1 = leafHash(fromHex(`029000b275${leaf0}`), DEMO_LEAF_VERSION);
    expect(toHex(output.controlBlock)).toBe(`c3${toHex(hash1)}`);
    expect(toHex(output.scriptPubKey)).toBe(`5220${toHex(output.merkleRoot)}`);
    expect(output.address).toBe(p2mrAddress(output.merkleRoot, 'bcrt'));
    expect(output.address.startsWith('bcrt1z')).toBe(true);
    expect(toHex(hash0)).not.toBe(toHex(hash1));
  });

  it('has the burn address of one OP_TRUE leaf of version 0xc0', () => {
    expect(BURN_ADDRESS).toBe(p2mrAddress(leafHash(fromHex('51'), 0xc0), 'bcrt'));
  });

  it('reads the script of a bcrt1z address with a 32-byte program, and nothing else', () => {
    const { address, scriptPubKey } = liveOutput('secp521r1', fromHex(P521_KEY));
    expect(p2mrScriptOfAddress(address)).toEqual(scriptPubKey);
    expect(p2mrScriptOfAddress(address.toUpperCase())).toEqual(scriptPubKey);
    const program = scriptPubKey.slice(2);
    const words = bech32m.toWords(program);
    expect(p2mrScriptOfAddress(bech32m.encode('bc', [2, ...words]))).toBeUndefined();
    expect(p2mrScriptOfAddress(bech32m.encode('bcrt', [1, ...words]))).toBeUndefined();
    expect(p2mrScriptOfAddress(bech32m.encode('bcrt', [2, ...bech32m.toWords(program.slice(1))]))).toBeUndefined();
    expect(p2mrScriptOfAddress(bech32m.encode('bcrt', [2, ...words, 31]))).toBeUndefined();
    expect(p2mrScriptOfAddress(`${address.slice(0, -1)}${address.endsWith('q') ? 'p' : 'q'}`)).toBeUndefined();
    expect(p2mrScriptOfAddress('not an address')).toBeUndefined();
  });

  it('takes the txid of a transaction without its witnesses', () => {
    // The synthetic spend of the experiment's prepare: its txid by the definition.
    const answer = new WaystoneRegtestService().prepare(K1_KEY);
    const tx = parseTransaction(fromHex(answer.spend.unsignedTx));
    const txid = txidOf(tx);
    expect(txid).toMatch(/^[0-9a-f]{64}$/);
    expect(txidOf({ ...tx, witnesses: [[new Uint8Array([1])]] })).toBe(txid);
  });
});

describe('the settings of the live regtest path', () => {
  const read = (env: Record<string, string>) =>
    readWaystoneLiveConfig((name) => ({ ENVIRONMENT: 'loc', ...env })[name]);

  it('has no node and no explorer without the variables', () => {
    expect(read({})).toEqual({
      mode: 'isolated',
      modeUnset: true,
      node: null,
      submit: null,
      explorerUrl: null,
      explorerIgnored: false,
    });
  });

  it('takes the port and the cookie path, trimmed', () => {
    expect(
      read({ WAYSTONE_REGTEST_NODE_RPC_PORT: ' 18443 ', WAYSTONE_REGTEST_NODE_COOKIE_PATH: ' /node/.cookie ' }).node,
    ).toEqual({ port: 18443, cookiePath: '/node/.cookie' });
  });

  it.each(['', 'x', '0', '65536', '-1', '1.5', '123456'])('has no node with the port %j', (port) => {
    expect(read({ WAYSTONE_REGTEST_NODE_RPC_PORT: port, WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/c' }).node).toBeNull();
  });

  it('has no node without a cookie path', () => {
    expect(read({ WAYSTONE_REGTEST_NODE_RPC_PORT: '18443', WAYSTONE_REGTEST_NODE_COOKIE_PATH: ' ' }).node).toBeNull();
  });

  it.each([
    ['http://127.0.0.1:3002/', 'http://127.0.0.1:3002/', false],
    ['http://127.0.0.1:80/', 'http://127.0.0.1:80/', false],
    ['https://127.0.0.1:3002/', null, true],
    ['http://localhost:3002/', null, true],
    ['http://127.0.0.1:3002', null, true],
    ['http://127.0.0.1:3002/explorer', null, true],
    ['http://127.0.0.1:1/', null, true],
    ['http://127.0.0.1:123456/', null, true],
    ['http://explorer.example/', null, true],
  ])('answers the explorer URL %j as %j (ignored: %j)', (url, explorerUrl, explorerIgnored) => {
    expect(read({ WAYSTONE_REGTEST_EXPLORER_URL: url })).toMatchObject({ explorerUrl, explorerIgnored });
  });
});

describe('the modes of the live regtest path', () => {
  const read = (env: Record<string, string>) =>
    readWaystoneLiveConfig((name) => ({ ENVIRONMENT: 'loc', ...env })[name]);
  const ISOLATED = { WAYSTONE_REGTEST_NODE_RPC_PORT: '18443', WAYSTONE_REGTEST_NODE_COOKIE_PATH: '/node/.cookie' };
  const SHARED = {
    WAYSTONE_REGTEST_MODE: 'shared',
    WAYSTONE_SHARED_NODE_RPC_PORT: ' 28443 ',
    WAYSTONE_SHARED_NODE_COOKIE_PATH: ' /run/waystone/rpc.login ',
    WAYSTONE_SHARED_SUBMIT_PORT: '28480',
    WAYSTONE_SHARED_SUBMIT_TOKEN_PATH: '/run/waystone/submit.token',
  };

  it.each([[''], [' isolated '], ['isolated']])('reads %j as the isolated mode, with its own variables', (mode) => {
    expect(read({ ...ISOLATED, ...SHARED, WAYSTONE_REGTEST_MODE: mode })).toEqual({
      mode: 'isolated',
      modeUnset: mode === '',
      node: { port: 18443, cookiePath: '/node/.cookie' },
      submit: null,
      explorerUrl: null,
      explorerIgnored: false,
    });
  });

  it('reads the shared mode with its own node and queue variables, never the isolated ones', () => {
    expect(read({ ...ISOLATED, ...SHARED })).toEqual({
      mode: 'shared',
      modeUnset: false,
      node: { port: 28443, cookiePath: '/run/waystone/rpc.login' },
      submit: { port: 28480, tokenPath: '/run/waystone/submit.token' },
      explorerUrl: null,
      explorerIgnored: false,
    });
    expect(read({ ...ISOLATED, WAYSTONE_REGTEST_MODE: 'shared' })).toMatchObject({ node: null, submit: null });
  });

  it.each([
    ['WAYSTONE_SHARED_NODE_RPC_PORT', '0', 'node'],
    ['WAYSTONE_SHARED_NODE_COOKIE_PATH', '', 'node'],
    ['WAYSTONE_SHARED_SUBMIT_PORT', '65536', 'submit'],
    ['WAYSTONE_SHARED_SUBMIT_TOKEN_PATH', ' ', 'submit'],
  ])('has no %s endpoint with %s = %j', (name, value, field) => {
    expect(read({ ...SHARED, [name]: value })[field as 'node' | 'submit']).toBeNull();
  });

  it.each([['Shared'], ['prd'], ['on']])('turns the path off for the unknown mode %j', (mode) => {
    expect(
      read({ ...ISOLATED, ...SHARED, WAYSTONE_REGTEST_MODE: mode, WAYSTONE_REGTEST_EXPLORER_URL: SHARED_EXPLORER_URL }),
    ).toEqual({ mode: null, modeUnset: false, node: null, submit: null, explorerUrl: null, explorerIgnored: true });
  });

  it.each(['dev', 'stg', 'prd', undefined])(
    'needs the mode named on %s: unset is no mode, so the switch alone connects no node',
    (environment) => {
      const env: Record<string, string> = { ...ISOLATED, WAYSTONE_REGTEST_MODE: ' ' };
      const config = readWaystoneLiveConfig((name) => (name === 'ENVIRONMENT' ? environment : env[name]));
      expect(config).toEqual({
        mode: null,
        modeUnset: true,
        node: null,
        submit: null,
        explorerUrl: null,
        explorerIgnored: false,
      });
      expect(liveAvailable(config, environment)).toBe(false);
      const named = readWaystoneLiveConfig((name) =>
        name === 'ENVIRONMENT' ? environment : { ...env, WAYSTONE_REGTEST_MODE: 'isolated' }[name],
      );
      expect(named).toMatchObject({ mode: 'isolated', node: { port: 18443 } });
    },
  );

  it.each([
    ['https://waystone.info/', 'https://waystone.info/', false],
    ['https://waystone.info', null, true],
    ['http://waystone.info/', null, true],
    ['https://waystone.info/tx/', null, true],
    ['https://www.waystone.info/', null, true],
    ['http://127.0.0.1:3002/', null, true],
  ])('answers the explorer URL %j in the shared mode as %j (ignored: %j)', (url, explorerUrl, explorerIgnored) => {
    expect(read({ ...SHARED, WAYSTONE_REGTEST_EXPLORER_URL: url })).toMatchObject({ explorerUrl, explorerIgnored });
  });

  it('ignores the shared explorer URL in the isolated mode', () => {
    expect(read({ WAYSTONE_REGTEST_EXPLORER_URL: SHARED_EXPLORER_URL })).toMatchObject({
      explorerUrl: null,
      explorerIgnored: true,
    });
  });

  it('runs the isolated mode with its node only, on dev and loc, never on stg or prd', () => {
    expect(ISOLATED_REGTEST_ENVIRONMENTS).toEqual(['dev', 'loc']);
    expect(liveAvailable(read(ISOLATED), 'dev')).toBe(true);
    expect(liveAvailable(read(ISOLATED), 'loc')).toBe(true);
    for (const environment of ['stg', 'prd', undefined]) {
      expect(liveAvailable(read(ISOLATED), environment)).toBe(false);
    }
    expect(liveAvailable(read({}), 'dev')).toBe(false);
  });

  it('runs the shared mode on every environment, by its mode alone', () => {
    expect(SHARED_ENVIRONMENTS).toEqual(['prd', 'stg', 'dev', 'loc']);
    for (const environment of SHARED_ENVIRONMENTS) {
      expect(liveAvailable(read({ WAYSTONE_REGTEST_MODE: 'shared' }), environment)).toBe(true);
    }
    expect(liveAvailable(read(SHARED), undefined)).toBe(false);
    expect(liveAvailable(read({ ...ISOLATED, WAYSTONE_REGTEST_MODE: 'x' }), 'dev')).toBe(false);
  });
});
