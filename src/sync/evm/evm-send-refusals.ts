import type { EvmRefusal } from './evm-provider';
import type { EvmRpcError } from './evm-rpc-client';

/**
 * The codes a node gives a transaction it read and did not take: -32000 (geth, bor, op-geth, nitro, BNB, erigon), -32003
 * (EIP-1474, reth) and -32010 (nethermind). Every other code is about the request or the access, never about the
 * transaction.
 */
const REFUSAL_CODES: readonly number[] = [-32_000, -32_003, -32_010];

/** The node has the very transaction. This is no refusal, whatever else the text says. */
const KNOWN = /already known|already imported|already exists|alreadyknown|^known transaction/i;

type DefiniteRefusal = { refusal: EvmRefusal; pattern: RegExp; reason: string };

/**
 * The closed list of what nodes answer when they definitely did not take a transaction (docs/evm-foundation.md, section
 * 9, "What a refusal needs"). Each pattern begins at the start of the text, so a text that only mentions such a sentence
 * is none. `reason` is why the answer is definite. What is not here is no answer: the payment stays live.
 */
export const DEFINITE_REFUSALS: readonly DefiniteRefusal[] = [
  {
    refusal: 'nonceTooLow',
    pattern: /^(?:nonce (?:is )?too low|oldnonce)\b/i,
    reason:
      'The chain counts the nonce as used, maybe by this very transaction: it never ends a payment (`sendEvent`).',
  },
  {
    refusal: 'underpriced',
    pattern:
      /^(?:(?:replacement )?transaction underpriced|max fee per gas (?:less|lower) than block base fee|gas price too low|feetoolow)\b/i,
    reason: 'Checked before the transaction enters the pool, which did not take it at this price.',
  },
  {
    refusal: 'insufficientFunds',
    pattern: /^(?:insufficient (?:funds|balance)|insufficientfunds)\b/i,
    reason: 'Checked before the transaction enters the pool: the sender cannot pay it at the state of the node.',
  },
  {
    refusal: 'invalid',
    pattern: /^(?:invalid (?:sender|signature|chain id)|rlp:|only replay-protected)/i,
    reason: 'The bytes, the signature or the chain id are wrong, and they never change: no node can take them.',
  },
  {
    refusal: 'invalid',
    pattern: /^(?:intrinsic gas too low|exceeds block gas limit|oversized data)\b/i,
    reason: 'The gas limit or the size breaks a rule of the chain, and both are signed: no block can hold it.',
  },
  {
    refusal: 'invalid',
    pattern: /^(?:transaction type not supported|max priority fee per gas higher than max fee per gas)\b/i,
    reason: 'The form of the transaction breaks a rule of the chain, and it is signed: no block can hold it.',
  },
];

/** What a node says of the transaction it was handed, in one well-formed error; null when that says nothing definite. */
export function readRefusal({ code, message }: EvmRpcError): 'known' | { refused: EvmRefusal } | null {
  if (!REFUSAL_CODES.includes(code)) {
    return null;
  }
  if (KNOWN.test(message)) {
    return 'known';
  }
  const found = DEFINITE_REFUSALS.find(({ pattern }) => pattern.test(message));
  return found === undefined ? null : { refused: found.refusal };
}
