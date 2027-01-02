import { schnorr } from '@noble/curves/secp256k1';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAUCET_MATURING_BLOCKS, nodeMismatch } from '../../src/sync/waystone/waystone-job';
import type { WaystoneNodeClient } from '../../src/sync/waystone/waystone-node-client';
import { GRANT_COINBASE_MATURITY } from '../../src/sync/waystone/waystone-shared-job';
import {
  WAYSTONE_DRAFTS,
  WAYSTONE_GENESIS_HASH,
  WAYSTONE_HALVING_INTERVAL,
  WAYSTONE_INITIAL_SUBSIDY_SATS,
  WAYSTONE_RULES_VERSION,
  waystoneSubsidySats,
} from '../../src/waystone/drafts';
import { SHARED_EXPLORER_URL } from '../../src/waystone/live/live-config';
import {
  BURN_ADDRESS,
  TRIPLE_K1_SIGNATURE_BYTES,
  TRIPLE_KEY_VERSION,
  TRIPLE_LEAF_SCRIPT_BYTES,
  TRIPLE_PUBLIC_KEY_BYTES,
  TRIPLE_SIGNATURE_BYTES,
  isTripleWitness,
  liveOutput,
  p2mrScriptOfAddress,
} from '../../src/waystone/live/live-keys';
import { COINBASE_MATURITY } from '../../src/waystone/live/live.service';
import {
  Bytes,
  MAX_TREE_DEPTH,
  P2MR_WITNESS_VERSION,
  WAYSCRIPT_LEAF_VERSION,
  branchHash,
  buildTree,
  compactSize,
  concatBytes,
  fromHex,
  leafHash,
  p2mrAddress,
  p2mrScriptPubKey,
  taggedHash,
  toHex,
} from '../../src/waystone/p2mr';
import { ANNEX_TAG } from '../../src/waystone/p2mr-verify';
import { P521_PUBLIC_KEY_BYTES, P521_SIGNATURE_BYTES } from '../../src/waystone/secp521r1-schnorr';
import {
  SHRINCS_PUBLIC_KEY_BYTES,
  SHRINCS_STATEFUL_SIGNATURE_BYTES,
  SHRINCS_STATELESS_SIGNATURE_BYTES,
} from '../../src/waystone/shrincs';
import {
  HASH_TYPES,
  SHRINCS_CONTEXT,
  SIGHASH_ALL,
  isDefinedKeyType,
  publicKeyBytes,
  signatureMessage,
  verifySignatureBody,
} from '../../src/waystone/wayscript';
import { MAX_WITNESS_ELEMENT_BYTES, WaystoneRegtestService } from '../../src/waystone/waystone-regtest.service';
import { TRIPLE_SIG } from './live/live.fixtures';
import { p521PublicKey, signP521 } from './p521-signer';
import * as pin from './standard/pin.json';
import * as standard from './standard/sources.json';
import { syntheticSpend } from './vectors/wayscript.json';

// The constants of the code are copies of the standard, which waystoneinfo/waystone.info alone defines. This compares
// them with `standard/sources.json`, an unchanged copy of its file; `standard/pin.json` names the commit and the SHA-256.
// To renew the pin, replace the copy and those two values; what fails then is what the code has to follow.

const component = (name: string) => standard.components.find((entry) => entry.name === name);
const profileKey = standard.keyTypes.find((entry) => entry.id === standard.walletProfile.keyType);
const draft = ({ repository, commit, file }: { repository: string; commit: string; file: string }) => ({
  repository,
  commit,
  file,
});

describe('the pinned copy of the standard', () => {
  it('is the file of the pinned commit, unchanged', () => {
    const bytes = readFileSync(join(__dirname, 'standard/sources.json'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(pin.sha256);
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    expect({ repository: pin.repository, file: pin.file }).toEqual({
      repository: standard.definition.repository,
      file: standard.definition.file,
    });
  });

  it('names the commit the heavy run `waystone acceptance` builds its node and its producer from', () => {
    const script = readFileSync(join(__dirname, '../../scripts/heavy-runs/waystone-inputs.sh'), 'utf8');
    const read = script.split('\n').filter((line) => line.startsWith('site_ref='));
    expect(read).toEqual([expect.stringMatching(/\.commit' .*\/test\/waystone\/standard\/pin\.json"\)$/)]);
    expect(script).toContain(`fetch ${pin.repository} "$site_ref" site`);
    // The one commit it names itself is the one of the wallet.
    expect(script.match(/^.*\b[0-9a-f]{40}\b.*$/gm)).toEqual([expect.stringMatching(/^packages_ref=/)]);
  });
});

describe('the constants of the code are those of the standard', () => {
  it('drafts, rules version, chain and page', async () => {
    const { waystone, wayscript, secp521r1_schnorr, shrincs, ...others } = standard.drafts;
    expect(others).toEqual({});
    expect(WAYSTONE_DRAFTS).toEqual({
      waystone: draft(waystone),
      wayscript: draft(wayscript),
      schnorrSecp521r1: draft(secp521r1_schnorr),
      shrincs: draft(shrincs),
    });
    expect(WAYSTONE_RULES_VERSION).toBe(standard.rulesVersion);
    expect(WAYSTONE_GENESIS_HASH).toBe(standard.chain.genesis.hash);
    const { initialSubsidySats, halvingInterval } = standard.chain;
    expect([WAYSTONE_INITIAL_SUBSIDY_SATS, WAYSTONE_HALVING_INTERVAL]).toEqual([initialSubsidySats, halvingInterval]);
    expect([0, halvingInterval - 1, halvingInterval, 33 * halvingInterval].map(waystoneSubsidySats)).toEqual([
      initialSubsidySats,
      initialSubsidySats,
      initialSubsidySats / 2,
      0,
    ]);
    expect([COINBASE_MATURITY, GRANT_COINBASE_MATURITY, FAUCET_MATURING_BLOCKS]).toEqual(
      Array(3).fill(standard.chain.coinbaseMaturity),
    );
    expect(SHARED_EXPLORER_URL).toBe(new URL('/', standard.definition.page).href);

    // The node of the standard is the one the sync service takes.
    const node = { getBlockHash: () => Promise.resolve(standard.chain.genesis.hash) } as unknown as WaystoneNodeClient;
    const info = { chain: standard.chain.base, blocks: 0, waystone_rules_version: standard.rulesVersion };
    expect(await nodeMismatch(node, info)).toBeNull();
  });

  it('output, control block, leaf version, annex and limit', () => {
    const { output, controlBlock } = standard;
    const program = new Uint8Array(output.programBytes).fill(7);
    const script = p2mrScriptPubKey(program);
    const address = p2mrAddress(program, output.hrp as 'bcrt');
    expect(P2MR_WITNESS_VERSION).toBe(output.witnessVersion);
    expect(toHex(script)).toBe(output.scriptPubKeyPrefix + toHex(program));
    expect(address.startsWith(output.addressPrefix)).toBe(true);
    expect(p2mrScriptOfAddress(address)).toEqual(script);
    // The addresses of the code itself. `production.burnAddress` is another one: only the block producer uses it.
    const built = [
      liveOutput(new Uint8Array(TRIPLE_PUBLIC_KEY_BYTES).fill(7)).address,
      BURN_ADDRESS,
      new WaystoneRegtestService().prepare(syntheticSpend.publicKey).output.address,
    ];
    expect(built.map((entry) => entry.slice(0, output.addressPrefix.length))).toEqual(
      Array(3).fill(output.addressPrefix),
    );

    const leaf = { script: new Uint8Array([0x51]), leafVersion: WAYSCRIPT_LEAF_VERSION };
    expect(buildTree([leaf, leaf]).leaves[0].controlBlock).toHaveLength(
      controlBlock.leafVersionBytes + controlBlock.pathHashBytes,
    );
    const { leafTag, branchTag } = standard.merkle;
    const hash = taggedHash(leafTag, new Uint8Array([leaf.leafVersion]), compactSize(leaf.script.length), leaf.script);
    expect(toHex(leafHash(leaf.script, leaf.leafVersion))).toBe(toHex(hash));
    expect(toHex(branchHash(hash, hash))).toBe(toHex(taggedHash(branchTag, hash, hash)));
    expect(MAX_TREE_DEPTH).toBe(controlBlock.maxPathHashes);
    expect(WAYSCRIPT_LEAF_VERSION).toBe(Number(standard.leafVersion));
    expect(ANNEX_TAG).toBe(Number(standard.annexPrefix));
    expect(MAX_WITNESS_ELEMENT_BYTES).toBe(standard.limits.initialElementBytes);
  });

  it('components, key types and hash types', () => {
    const defined = Array.from({ length: 256 }, (_, keyType) => keyType).filter(isDefinedKeyType);
    expect(defined.map((keyType) => [keyType, publicKeyBytes(keyType)])).toEqual(
      standard.keyTypes.map((entry) => [Number(entry.id), entry.publicKeyBytes]),
    );
    expect(standard.components.map((entry) => [entry.name, publicKeyBytes(Number(entry.bit)) - 1])).toEqual(
      standard.components.map((entry) => [entry.name, entry.publicKeyBytes]),
    );
    expect(TRIPLE_K1_SIGNATURE_BYTES).toBe(component('secp256k1')?.signatureBytes);
    expect(P521_PUBLIC_KEY_BYTES).toBe(component('secp521r1')?.publicKeyBytes);
    expect(P521_SIGNATURE_BYTES).toBe(component('secp521r1')?.signatureBytes);
    expect(SHRINCS_PUBLIC_KEY_BYTES).toBe(component('SHRINCS')?.publicKeyBytes);
    expect(SHRINCS_STATELESS_SIGNATURE_BYTES).toBe(standard.shrincs.statelessSignatureBytes);
    expect(SHRINCS_STATEFUL_SIGNATURE_BYTES).toEqual(standard.shrincs.statefulSignatureBytes);
    expect(new TextDecoder().decode(SHRINCS_CONTEXT)).toBe(standard.shrincs.context);
    expect(HASH_TYPES).toEqual(standard.hashTypes.map(Number));
  });

  it('wallet profile', () => {
    const { walletProfile } = standard;
    expect(TRIPLE_KEY_VERSION).toBe(Number(walletProfile.keyType));
    expect(TRIPLE_PUBLIC_KEY_BYTES).toBe(profileKey?.publicKeyBytes);
    expect(TRIPLE_SIGNATURE_BYTES).toBe(profileKey?.signatureBytes);
    expect(TRIPLE_LEAF_SCRIPT_BYTES).toBe(walletProfile.scriptBytes);
    expect(SIGHASH_ALL).toBe(Number(walletProfile.hashType));

    const publicKey = new Uint8Array(TRIPLE_PUBLIC_KEY_BYTES).fill(7);
    const output = liveOutput(publicKey);
    expect(toHex(output.leafScript)).toBe(walletProfile.scriptPrefix + toHex(publicKey) + walletProfile.scriptSuffix);
    expect(output.leafScript).toHaveLength(walletProfile.scriptBytes);
    // The leaf version alone: the tree has the one leaf of the profile.
    expect(toHex(output.controlBlock)).toBe(walletProfile.controlBlock);

    // The witness the service takes has the elements of the profile in its order, and no annex.
    const elements: Record<string, Bytes> = {
      signature: fromHex(TRIPLE_SIG),
      script: output.leafScript,
      controlBlock: output.controlBlock,
    };
    const witness = walletProfile.witness.map((name) => elements[name]);
    const taken = (given: Bytes[]) => isTripleWitness(given, toHex(output.leafScript), walletProfile.controlBlock);
    expect(taken(witness)).toBe(true);
    expect(walletProfile.annex).toBe('none');
    expect(taken([...witness, new Uint8Array([ANNEX_TAG])])).toBe(false);
  });

  it('tags and epoch of the signature message', () => {
    const { tag, epoch, leafPathTag, combineTag } = standard.signatureMessage;
    const k1Secret = new Uint8Array(32).fill(1);
    const p521Secret = concatBytes(new Uint8Array([0x10]), new Uint8Array(65).fill(1));
    const publicKey = concatBytes(new Uint8Array([0x03]), schnorr.getPublicKey(k1Secret), p521PublicKey(p521Secret));
    const tapleafHash = new Uint8Array(32).fill(2);
    const merklePath = new Uint8Array(32).fill(3);
    const signed = signatureMessage(
      {
        tx: {
          version: 2,
          lockTime: 0,
          inputs: [{ txid: new Uint8Array(32), vout: 0, scriptSig: new Uint8Array(0), sequence: 0 }],
          outputs: [{ amount: 1n, script: new Uint8Array([0x51]) }],
        },
        inputIndex: 0,
        prevouts: [{ amountSats: 2n, scriptPubKey: new Uint8Array([0x51]) }],
        annexes: [undefined],
        tapleafHash,
        merklePath,
        publicKey,
      },
      SIGHASH_ALL,
    ) as { message: Bytes; hash: Bytes };
    expect(toHex(signed.hash)).toBe(toHex(taggedHash(tag, new Uint8Array([Number(epoch)]), signed.message)));
    expect(toHex(signed.message)).toContain(toHex(taggedHash(leafPathTag, tapleafHash, merklePath)) + toHex(publicKey));

    const first = schnorr.sign(signed.hash, k1Secret, new Uint8Array(32));
    const second = signP521(taggedHash(combineTag, signed.hash, first), p521Secret, new Uint8Array(32));
    expect(verifySignatureBody(concatBytes(first, second), signed.hash, publicKey)).toBe(true);
  });
});
