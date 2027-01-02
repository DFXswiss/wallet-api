import { secp256k1 } from '@noble/curves/secp256k1';
import * as btc from '@scure/btc-signer';
import type { DataSource } from 'typeorm';
import { REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { signedMessageHash } from '../../src/bitcoin/signed-message';
import { SEED, accountKey } from './fixtures';

/**
 * The device account of the test seed on regtest (`m/84'/1'/0'` of 32 bytes 0x07). The checksum, the addresses and the
 * signature were made with Bitcoin Core 29.0 (`getdescriptorinfo`, `deriveaddresses` and `signmessagewithprivkey` with
 * the key at `0/0`), not with this service or its libraries.
 */
export const CORE = {
  descriptor:
    'wpkh([e2867bb6/84h/1h/0h]tpubDDPRy5xWxJTuVmsh7YRzK8o2EdMWgn4t41fTLxXRgyRN7EKvN2L8BKCFC1gUfPu8Xp6rr667Yc26zrXsiBZsgBc8dQiYnhPNk2Q7CsBrer5/<0;1>/*)',
  checksum: 'kuj0z8zn',
  /** Receive and change addresses at the indexes 0 to 2. */
  addresses: [
    [
      'bcrt1q72xweewm4uvlkgzevmewy0dk3mmpymgrn6d2h0',
      'bcrt1qfjzk0kjrwyecrkngvm2x783rz8utxxch6pswej',
      'bcrt1qhrqas4gxf8cd4rfuhqnydm3sxrznjmq8963za9',
    ],
    [
      'bcrt1q6rlaztmgg45n9ajh22rd64gkeqnmjygc5fxdl4',
      'bcrt1q53nz9x324r3tfdclp5tcl82w38a2n2xxnw6nk7',
      'bcrt1qfm6jaakz0wpu5dqdhtxux5e4f5ywhj9jtvuynv',
    ],
  ],
  nonce: '00112233445566778899aabbccddeeff',
  message: 'DFX Web Wallet key proof kuj0z8zn 00112233445566778899aabbccddeeff',
  signature: 'H24QBt09AdBHF8QzKdBMsKZAENfT2olkNb8NRYnZlnatOBs1O2RFnxTHK4hjPTPZehxNFhRDo9pNo09QVRVlEvE=',
  /**
   * The same signature as a BitBox02 signer answers it: Bitcoin Core writes the header 31 (27 + 4 + recovery id 0),
   * BIP-137 writes 39 for a P2WPKH key (39 + recovery id 0). Only the first byte, so the first character, differs.
   */
  signatureP2wpkh: 'J24QBt09AdBHF8QzKdBMsKZAENfT2olkNb8NRYnZlnatOBs1O2RFnxTHK4hjPTPZehxNFhRDo9pNo09QVRVlEvE=',
} as const;

/**
 * What a sync of the address (null: of every watched one) leaves behind, as `BitcoinStore.saveAddressSync` writes it: the
 * id of the key with every coin and transaction, then the row of the address with the note of who wrote them. `synced`
 * makes it the result of a pass that ends now; without it the state and the time of the address stay.
 */
export async function syncWrites(owner: DataSource, synced: boolean, address: string | null = null): Promise<void> {
  for (const table of ['btc_utxo', 'btc_address_transaction']) {
    await owner.query(
      `UPDATE "${table}" r SET "key_id" = w."key_id" FROM "btc_watched_address" w
       WHERE w."blockchain" = r."blockchain" AND w."address" = r."address" AND ($1::text IS NULL OR w."address" = $1)`,
      [address],
    );
  }
  await owner.query(
    `UPDATE "btc_watched_address" w SET "status" = CASE WHEN $2::boolean THEN 'synced' ELSE w."status" END,
       "synced_at" = CASE WHEN $2 THEN now() ELSE w."synced_at" END,
       "rows_synced_at" = CASE WHEN $2 THEN now() ELSE w."synced_at" END, "rows_key_id" = w."key_id",
       "rows_tx_count" = (SELECT count(*) FROM "btc_address_transaction" t
                          WHERE t."blockchain" = w."blockchain" AND t."address" = w."address")
     WHERE $1::text IS NULL OR w."address" = $1`,
    [address, synced],
  );
}

/** The key at `chain/index` of the device account `account` of `seed`. */
export function deviceKey(chain: number, index: number, account = 0, seed: Buffer = SEED) {
  const key = accountKey('t', `m/84'/1'/${account}'`, seed).deriveChild(chain).deriveChild(index);
  return { privateKey: key.privateKey as Uint8Array, publicKey: key.publicKey as Uint8Array };
}

export function deviceAddress(chain: number, index: number, account = 0): string {
  return btc.p2wpkh(deviceKey(chain, index, account).publicKey, REGTEST_PARAMS).address as string;
}

/** What a hardware wallet answers for a message: the compact signature in base64, with the header from `base` on. */
export function signMessage(privateKey: Uint8Array, message: string, base = 31): string {
  const signature = secp256k1.sign(new Uint8Array(signedMessageHash(message)), privateKey);
  return Buffer.concat([Buffer.from([base + signature.recovery]), Buffer.from(signature.toCompactRawBytes())]).toString(
    'base64',
  );
}
