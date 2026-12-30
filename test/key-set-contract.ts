/**
 * The answers of the key-set routes as `@dfx.swiss/core` types them (DFXswiss/packages,
 * `packages/core/src/definitions/wallet-api.ts`): each field with its type. A `?` after the name is an optional field of
 * the client.
 */
type Kind = 'string' | 'number' | 'boolean' | 'object' | 'array';
type Fields = Record<string, `${Kind}` | `${Kind}|null`>;

const BALANCE: Fields = { confirmed: 'number', unconfirmed: 'number', total: 'number' };

export const CLIENT_TYPES = {
  WalletUltraDescriptorChallenge: { challengeId: 'string', message: 'string', expiresAt: 'string' },
  WalletUltraDescriptorResponse: { id: 'string', descriptor: 'string', firstAddress: 'string' },
  WalletUltraAccount: { wallets: 'array', 'unresolvedPayment?': 'object|null', 'ownKeys?': 'boolean' },
  WalletUltraWallet: {
    id: 'string',
    descriptor: 'string',
    scannedAt: 'string|null',
    blockchain: 'string',
    tipHeight: 'number',
    balance: 'object',
    addresses: 'array',
    utxos: 'array',
    history: 'array',
    historyLimit: 'number',
    historyComplete: 'boolean',
    syncedAt: 'string|null',
    complete: 'boolean',
    outgoing: 'array',
    'receive?': 'object|null',
    'receiveMissing?': 'string|null',
    'spendable?': 'number',
    'bound?': 'boolean',
    'prepared?': 'array',
  },
  WalletBitcoinBalance: BALANCE,
  WalletUltraAddress: {
    ...BALANCE,
    address: 'string',
    txCount: 'number',
    used: 'boolean',
    'syncing?': 'boolean',
    'chain?': 'number',
    'index?': 'number',
  },
  WalletReceive: { index: 'number', address: 'string' },
  WalletUltraPreparedPayment: {
    preparedId: 'string',
    expiresAt: 'string',
    destination: 'string',
    amount: 'number',
    fee: 'number',
  },
  WalletBitcoinAccountUtxo: {
    txid: 'string',
    vout: 'number',
    value: 'number',
    address: 'string',
    confirmed: 'boolean',
    height: 'number|null',
    confirmations: 'number',
  },
  WalletBitcoinHistoryEntry: {
    txid: 'string',
    confirmed: 'boolean',
    height: 'number|null',
    time: 'number|null',
    confirmations: 'number',
    netAmount: 'number',
    fee: 'number',
    direction: 'string',
    'speedUp?': 'object',
    'replacementKind?': 'string|null',
    'historyId?': 'string',
    'sale?': 'object',
  },
  WalletBitcoinOutgoing: {
    txid: 'string',
    prepareId: 'string|null',
    status: 'string',
    amount: 'number',
    fee: 'number',
    destination: 'string',
    createdAt: 'string',
    broadcastAt: 'string|null',
    confirmedAt: 'string|null',
    blockHeight: 'number|null',
    attempts: 'number',
    reason: 'string|null',
    'replacesTxid?': 'string|null',
    'cancellable?': 'boolean',
    'cancellation?': 'object|null',
    'speedUp?': 'object',
    'replacementKind?': 'string|null',
    'currentTxid?': 'string',
    'parentTxid?': 'string|null',
    'historyId?': 'string',
    'sale?': 'object|null',
  },
  WalletUltraPrepare: {
    preparedId: 'string',
    psbt: 'string',
    txid: 'string',
    expiresAt: 'string',
    destination: 'string',
    amount: 'number',
    fee: 'number',
    feeRate: 'number',
    change: 'number',
    changeAddress: 'string|null',
    vsize: 'number',
    inputs: 'array',
    outputs: 'array',
  },
  WalletBitcoinPrepareInput: { txid: 'string', vout: 'number', value: 'number', address: 'string' },
  WalletBitcoinPrepareOutput: { address: 'string', value: 'number', kind: 'string' },
  WalletUltraCombineResponse: { psbt: 'string', signatures: 'array', complete: 'boolean' },
  WalletBitcoinSubmit: {
    txid: 'string',
    prepareId: 'string',
    status: 'string',
    alreadySubmitted: 'boolean',
    'historyId?': 'string',
  },
} satisfies Record<string, Fields>;

export const RECEIVE_MISSING = ['scanning', 'address-cap', 'sync-error'];

const kindOf = (value: unknown): string => {
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'array' : typeof value;
};

/** Where `answer`, as JSON carries it, is not what the client type says; empty when a client reads it as typed. */
export function differences(type: keyof typeof CLIENT_TYPES, answer: unknown): string[] {
  const fields: Fields = CLIENT_TYPES[type];
  const sent = JSON.parse(JSON.stringify(answer)) as Record<string, unknown>;
  const names = new Set(Object.keys(fields).map((name) => name.replace('?', '')));
  const typed = Object.entries(fields).flatMap(([field, kinds]) => {
    const name = field.replace('?', '');
    if (!(name in sent)) {
      return field.endsWith('?') ? [] : [`${name} is missing`];
    }
    return kinds.split('|').includes(kindOf(sent[name])) ? [] : [`${name} is ${kindOf(sent[name])}`];
  });
  return [
    ...typed,
    ...Object.keys(sent)
      .filter((name) => !names.has(name))
      .map((name) => `${name} is not typed`),
  ];
}
