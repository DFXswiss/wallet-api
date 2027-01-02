import { keccak256 } from '../ens/keccak';
import { AbiType, ContractFunction, ERC20_APPROVE } from './calldata';

/** The chain of every contract of the feature `dEUROFrankencoin`: Ethereum mainnet. */
export const ETHEREUM_CHAIN_ID = 1;

export interface RegisteredContract {
  /** In EIP-55 spelling, as published. */
  address: string;
  /** Where its project publishes the address: repository, commit and file. */
  source: string;
}

const FRANKENCOIN_SOURCE = 'DFXswiss/frankencoin-wallet@371f283 lib/src/entities/crypto_currency.dart';
const DEURO_SOURCE = 'd-EURO/smartContracts@10bd18a exports/address.config.ts';

/** Every contract the feature reads or calls. All tokens have 18 decimals. */
export const CONTRACTS = {
  /** Frankencoin, the token ZCHF. */
  zchf: { address: '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB', source: FRANKENCOIN_SOURCE },
  /** Equity, the token FPS, which also sells and redeems it. */
  fps: { address: '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2', source: FRANKENCOIN_SOURCE },
  /** The wrapper of FPS, the token WFPS. */
  wfps: { address: '0x5052D3Cc819f53116641e89b96Ff4cD1EE80B182', source: FRANKENCOIN_SOURCE },
  /** DecentralizedEURO, the token dEURO. */
  deuro: { address: '0xbA3f535bbCcCcA2A154b573Ca6c5A49BAAE0a3ea', source: DEURO_SOURCE },
  /** The former savings contract (`savingsGateway`): only withdrawals. */
  savingsV2: { address: '0x073493d73258C4BEb6542e8dd3e1b2891C972303', source: DEURO_SOURCE },
  /** The current savings contract (`savings`). */
  savingsV3: { address: '0x760233b90e45d186A9A98E911B115F7F4B90d3D9', source: DEURO_SOURCE },
} as const satisfies Record<string, RegisteredContract>;

/** The functions that change the state and that the feature calls. What may be called where says `allow-list.ts`. */
export const CALLS = {
  approve: ERC20_APPROVE,
  invest: { name: 'invest', inputs: ['uint256', 'uint256'] },
  redeemExpected: { name: 'redeemExpected', inputs: ['address', 'uint256', 'uint256'] },
  wrap: { name: 'wrap', inputs: ['uint256'] },
  unwrap: { name: 'unwrap', inputs: ['uint256'] },
  save: { name: 'save', inputs: ['uint192'] },
  withdraw: { name: 'withdraw', inputs: ['address', 'uint192'] },
  refreshMyBalance: { name: 'refreshMyBalance', inputs: [] },
  claimInterest: { name: 'claimInterest', inputs: ['address'] },
} as const satisfies Record<string, ContractFunction>;

/**
 * Of both savings contracts: puts the next rate into force. It is only simulated, to see whether a change that is due can
 * be applied; no transaction ever calls it, so it is not in `CALLS`.
 */
export const APPLY_CHANGE: ContractFunction = { name: 'applyChange', inputs: [] };

export interface ContractView extends ContractFunction {
  outputs: readonly AbiType[];
}

/** The functions that only read. */
export const VIEWS = {
  balanceOf: { name: 'balanceOf', inputs: ['address'], outputs: ['uint256'] },
  allowance: { name: 'allowance', inputs: ['address', 'address'], outputs: ['uint256'] },
  totalSupply: { name: 'totalSupply', inputs: [], outputs: ['uint256'] },
  /** Of ZCHF and of dEURO: the equity of the system. */
  equity: { name: 'equity', inputs: [], outputs: ['uint256'] },
  /** Of FPS. */
  price: { name: 'price', inputs: [], outputs: ['uint256'] },
  canRedeem: { name: 'canRedeem', inputs: ['address'], outputs: ['bool'] },
  holdingDuration: { name: 'holdingDuration', inputs: ['address'], outputs: ['uint256'] },
  /** Of both savings contracts. */
  currentRatePPM: { name: 'currentRatePPM', inputs: [], outputs: ['uint24'] },
  nextRatePPM: { name: 'nextRatePPM', inputs: [], outputs: ['uint24'] },
  nextChange: { name: 'nextChange', inputs: [], outputs: ['uint40'] },
  currentTicks: { name: 'currentTicks', inputs: [], outputs: ['uint64'] },
  savings: { name: 'savings', inputs: ['address'], outputs: ['uint192', 'uint64'] },
  accruedInterest: { name: 'accruedInterest', inputs: ['address'], outputs: ['uint192'] },
  /** Only of the current savings contract. */
  nonCompounding: { name: 'nonCompounding', inputs: ['address'], outputs: ['bool'] },
  claimableInterest: { name: 'claimableInterest', inputs: ['address'], outputs: ['uint192'] },
} as const satisfies Record<string, ContractView>;

/** The signatures of the events the history is read from. */
export const EVENTS = {
  /** Of FPS; no field is indexed, so it is found by the transaction of the user's transfer. */
  trade: 'Trade(address,int256,uint256,uint256)',
  saved: 'Saved(address,uint192)',
  withdrawn: 'Withdrawn(address,uint192)',
  interestCollectedV2: 'InterestCollected(address,uint256)',
  interestCollectedV3: 'InterestCollected(address,uint256,bool)',
  /** Only of the current savings contract. */
  interestClaimed: 'InterestClaimed(address,uint192)',
  rateProposed: 'RateProposed(address,uint24,uint40)',
  rateChanged: 'RateChanged(uint24)',
} as const;

/** The first topic of the logs of an event, with the prefix `0x`. */
export function topicOf(eventSignature: string): string {
  return `0x${keccak256(Buffer.from(eventSignature, 'utf8')).toString('hex')}`;
}
