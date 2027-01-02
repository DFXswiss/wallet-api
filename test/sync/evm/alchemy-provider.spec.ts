import { FAUCET, PROFILES, UNKNOWN_TOKEN } from '../../../simulators/evm/profiles';
import type { EvmSimulator } from '../../../simulators/evm/server';
import { decodeTransaction } from '../../../simulators/evm/transaction';
import { TRANSFER_TOPIC, addressTopic, encodeCall, encodeWord } from '../../../src/evm/evm-abi';
import { Hex, bytesOf, toQuantity } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetworkId } from '../../../src/evm/evm-networks';
import {
  ALCHEMY_URLS,
  AUTHORIZATIONS_PER_PAGE,
  AlchemyProvider,
  MAX_AUTHORIZATIONS_PER_BLOCK,
  MAX_RECENT_BLOCKS,
} from '../../../src/sync/evm/alchemy-provider';
import { createEvmProvider } from '../../../src/sync/evm/evm-module';
import {
  ANCESTOR_BLOCKS,
  EvmBlock,
  EvmBlockUnknown,
  EvmProvider,
  EvmProviderUnavailable,
} from '../../../src/sync/evm/evm-provider';
import { EvmRpcAnswer, EvmRpcClient } from '../../../src/sync/evm/evm-rpc-client';
import { DEFINITE_REFUSALS } from '../../../src/sync/evm/evm-send-refusals';
import { TestKey, startSimulator, tokenTransfer, unlimitedBudget } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';

const ALICE = new TestKey(1);
const BOB = new TestKey(2);
const COIN = 10n ** 18n;

describe('the Alchemy client against the simulator', () => {
  let simulator: EvmSimulator;
  let origin: string;
  let provider: (id: EvmNetworkId) => EvmProvider;

  beforeEach(async () => {
    const started = await startSimulator();
    simulator = started.simulator;
    origin = started.origin;
    provider = (id) => started.provider(id);
  });

  afterEach(() => simulator.close());

  const height = (id: EvmNetworkId) => simulator.chain(id).height();
  const hashAt = (id: EvmNetworkId, at = height(id)) => simulator.chain(id).block(at).hash;
  const tokensOf = (id: EvmNetworkId) => PROFILES[id].tokens.map((token) => token.contract);

  it.each(EVM_NETWORK_IDS)('reads chain id, blocks and fees of %s', async (id) => {
    const rpc = provider(id);
    expect(await rpc.chainId()).toBe(EVM_NETWORKS[id].simulatedChainId);
    const head = await rpc.block('latest');
    expect(head).toEqual({
      height: height(id),
      hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      parentHash: hashAt(id, height(id) - 1),
      time: expect.any(Date),
    });
    expect(await rpc.block(head.height)).toEqual(head);
    expect(await rpc.block(head.height + 1)).toBeNull();
    expect(await rpc.header(head.height)).toEqual({ hash: head.hash, parentHash: hashAt(id, head.height - 1) });
    expect(await rpc.header(head.height + 1)).toBeNull();
    const fees = await rpc.fees();
    expect(fees.slow <= fees.normal && fees.normal <= fees.fast).toBe(true);
    if (id === 'BinanceSmartChain') {
      const prices = { slow: 50_000_000n, normal: 55_000_000n, fast: 62_500_000n };
      expect(fees).toEqual({ baseFee: 0n, ...prices, height: null });
    } else {
      expect(fees.baseFee).toBeGreaterThan(0n);
      expect(fees.height).toBe(head.height);
    }
    if (id === 'Polygon') {
      // 20 gwei is below what its nodes take.
      expect(fees.slow).toBe(25_000_000_000n);
      expect(fees.fast).toBe(80_000_000_000n);
    }
    const l1Fee = await rpc.l1DataFee(120, 21_000n);
    expect(l1Fee > 0n).toBe(EVM_NETWORKS[id].l1DataFee);
    expect(await rpc.l1DataFee(120, 21_000n, head.hash)).toBe(l1Fee);
    if (EVM_NETWORKS[id].l1DataFee) {
      await expect(rpc.l1DataFee(120, 21_000n, encodeWord(5n))).rejects.toThrow(EvmBlockUnknown);
    }
  });

  it.each(EVM_NETWORK_IDS)('says who signed the authorizations in a block of %s', async (id) => {
    const chain = simulator.chain(id);
    const hash = chain.authorize(ALICE.address, ALICE.authorize(id, 0));
    const invalid = chain.authorize(BOB.address, BOB.authorize(id, 4));
    chain.mine();
    const { transactions } = await provider(id).blockTransactions(height(id));
    const signed = transactions.filter((transaction) => [hash, invalid].includes(transaction.hash));
    // A block does not say whether one was valid; the nonce does.
    expect(signed.map(({ from, authorities }) => ({ from, authorities }))).toEqual([
      { from: FAUCET, authorities: [ALICE.address] },
      { from: FAUCET, authorities: [BOB.address] },
    ]);
    const nonces = [ALICE, BOB].map(({ address }) => provider(id).nonce(address, hashAt(id)));
    expect(await Promise.all(nonces)).toEqual([1, 0]);
  });

  it.each(EVM_NETWORK_IDS)('names the ancestors of a block of %s, whose state can be read then', async (id) => {
    const rpc = provider(id);
    const top = height(id);
    let hash = hashAt(id);
    for (let hop = 1; hop <= 6; hop += 1) {
      hash = await rpc.ancestor(hash, top - hop * ANCESTOR_BLOCKS);
      expect(hash).toBe(hashAt(id, top - hop * ANCESTOR_BLOCKS));
    }
    expect(await rpc.nonce(ALICE.address, hash)).toBe(0);
    // Further below than the chain keeps, and the block itself.
    await expect(rpc.ancestor(hashAt(id), top - 257)).rejects.toThrow(EvmProviderUnavailable);
    await expect(rpc.ancestor(hashAt(id), top)).rejects.toThrow(EvmProviderUnavailable);
    // Once a reorg replaced the block, nothing below it is named by it.
    const gone = hashAt(id);
    simulator.chain(id).reorg(1);
    await expect(rpc.ancestor(gone, top - 1)).rejects.toThrow(EvmBlockUnknown);
  });

  it.each(EVM_NETWORK_IDS)('says which transaction of a block of %s used a nonce', async (id) => {
    const rpc = provider(id);
    const chain = simulator.chain(id);
    await rpc.nonce(ALICE.address, hashAt(id));
    chain.mine();
    const carrier = chain.authorize(BOB.address, BOB.authorize(id, 0));
    const signed = [0, 1].map((nonce) => ALICE.sign(id, { to: BOB.address, value: 1n, nonce }));
    for (const raw of signed) {
      await rpc.broadcast(raw);
    }
    chain.mine();
    const hash = hashAt(id);
    const user = (address: Hex, nonce: number) => rpc.nonceUser(height(id), address, nonce);
    const sent = signed.map((raw) => decodeTransaction(raw).hash);
    // Each answer names every transaction of the block, whoever sent it.
    const transactions = expect.arrayContaining([carrier, ...sent]);
    expect(await user(ALICE.address, 1)).toEqual({ hash, transactions, user: sent[1], next: null });
    expect(await user(BOB.address, 0)).toEqual({ hash, transactions, user: carrier, next: null });
    expect(await user(ALICE.address, 2)).toEqual({ hash, transactions, user: null, next: null });
    expect(await rpc.nonceUser(height(id) + 1, ALICE.address, 0)).toBeNull();
  });

  it.each(EVM_NETWORK_IDS)('names nobody for a nonce a contract creation used in a block of %s', async (id) => {
    const rpc = provider(id);
    const chain = simulator.chain(id);
    const before = await rpc.nonce(ALICE.address, hashAt(id));
    const call = chain.createContract(ALICE.address);
    chain.mine();
    expect(await rpc.nonce(ALICE.address, hashAt(id))).toBe(before + 1);
    const read = await rpc.nonceUser(height(id), ALICE.address, before);
    expect(read).toMatchObject({ hash: hashAt(id), user: null, next: null });
    expect(read.transactions).toContain(call);
  });

  it.each(EVM_NETWORK_IDS)('is told every new block of %s with its hash and that of its parent', async (id) => {
    const rpc = provider(id);
    const told: EvmBlock[] = [];
    let open = false;
    const close = rpc.subscribeHeads({
      onOpen: () => (open = true),
      onHead: (head) => told.push(head),
      onEnd: (error) => {
        throw error;
      },
    });
    await pollUntil(() => open);
    expect(told).toEqual([]);
    simulator.chain(id).mine(2);
    await pollUntil(() => told.length === 2);
    expect(told).toEqual([await rpc.block(height(id) - 1), await rpc.block('latest')]);
    expect(told[1].parentHash).toBe(told[0].hash);
    close();
    await pollUntil(() => simulator.connections(id) === 0);
  });

  it.each(EVM_NETWORK_IDS)('reads what the transactions of a block of %s send', async (id) => {
    const rpc = provider(id);
    const chain = simulator.chain(id);
    await rpc.nonce(ALICE.address, hashAt(id));
    chain.mine();
    const incoming = chain.deposit(BOB.address, null, 7n);
    await rpc.broadcast(ALICE.sign(id, { to: BOB.address, value: 5n }));
    await rpc.broadcast(ALICE.sign(id, { to: tokensOf(id)[0], data: tokenTransfer(BOB.address, 1n), nonce: 1 }));
    chain.mine();
    const block = await rpc.blockTransactions(height(id));
    const { hash, time } = await rpc.block('latest');
    expect(block).toMatchObject({ hash, time, parentHash: chain.block(height(id) - 1).hash });
    expect(block.transactions.map(({ from, to, value }) => ({ from, to, value }))).toEqual(
      expect.arrayContaining([
        { from: FAUCET, to: BOB.address, value: 7n },
        { from: ALICE.address, to: BOB.address, value: 5n },
        { from: ALICE.address, to: tokensOf(id)[0], value: 0n },
      ]),
    );
    const own = block.transactions.filter(({ from }) => from === ALICE.address);
    expect(own.map(({ nonce }) => nonce).sort()).toEqual([0, 1]);
    expect(block.transactions.map(({ hash }) => hash)).toContain(incoming);
    expect(await rpc.blockTransactions(height(id) + 1)).toBeNull();
  });

  it('is told that the connection broke', async () => {
    const ended = new Promise<Error>((resolve) => {
      provider('Base').subscribeHeads({ onOpen: () => simulator.cut('Base'), onHead: jest.fn(), onEnd: resolve });
    });
    expect((await ended).message).toMatch(/^Base eth_subscribe: (connection closed|no connection)$/);
  });

  it('reads balances and nonce at one block, without the unknown token and with null for a token without a contract', async () => {
    const rpc = provider('Ethereum');
    const [usdc, usdt] = tokensOf('Ethereum');
    const nowhere: Hex = `0x${'99'.repeat(20)}`;
    const at = hashAt('Ethereum');
    const before = await rpc.balances([ALICE.address, BOB.address], [usdc, usdt, nowhere], at);
    expect([...before.keys()]).toEqual([ALICE.address, BOB.address]);
    expect(before.get(ALICE.address).native).toBe(2n * COIN + COIN / 100n);
    expect([...before.get(ALICE.address).tokens]).toEqual([
      [usdc, 250_000_000n],
      [usdt, 0n],
      [nowhere, null],
    ]);
    expect(await rpc.nonce(ALICE.address, at)).toBe(0);
    // Without `requireCanonical` a node may answer with the state of a block that a reorg replaced.
    const state = { blockHash: at, requireCanonical: true };
    expect(simulator.requests.map(({ params }) => params[1])).toEqual([state, state]);
    await rpc.broadcast(ALICE.sign('Ethereum', { to: BOB.address, value: COIN }));
    simulator.chain('Ethereum').mine();
    const next = hashAt('Ethereum');
    // The same block still answers the same snapshot, the next one the changes.
    expect(await rpc.balances([ALICE.address, BOB.address], [usdc, usdt, nowhere], at)).toEqual(before);
    expect(await rpc.nonce(ALICE.address, at)).toBe(0);
    expect(await rpc.nonce(ALICE.address, next)).toBe(1);
    const after = await rpc.balances([BOB.address], [usdt], next);
    expect(after.get(BOB.address)).toEqual({ native: 3n * COIN + COIN / 100n, tokens: new Map([[usdt, 40_000_000n]]) });
    // A block the chain does not have is no answer.
    await expect(rpc.nonce(ALICE.address, encodeWord(5n))).rejects.toThrow(EvmProviderUnavailable);
  });

  describe('when a reorg replaces the newest block after the first of several requests', () => {
    /** The deployed client; the chain reorganises once, right after its first answer. */
    const interrupted = (id: EvmNetworkId): EvmProvider => {
      let answered = false;
      return createEvmProvider(EVM_NETWORKS[id], { kind: 'simulator', origin }, 'payment', unlimitedBudget(), {
        fetchImpl: async (url, init) => {
          const response = await fetch(url, init);
          if (!answered) {
            answered = true;
            simulator.chain(id).reorg(1);
          }
          return response;
        },
      });
    };

    it('reads no contract value of another block', async () => {
      const fps: Hex = '0x1ba26788dfde592fec8bcb0eaff472a42be341b2';
      await expect(interrupted('Ethereum').read(fps, encodeCall('price()'))).rejects.toThrow(EvmBlockUnknown);
      expect((await provider('Ethereum').read(fps, encodeCall('price()'))).block.hash).toBe(hashAt('Ethereum'));
    });

    it('takes no operator fee of another block into a receipt', async () => {
      const chain = simulator.chain('Optimism');
      await provider('Optimism').broadcast(ALICE.sign('Optimism', { to: BOB.address, value: 1n }));
      const [{ hash }] = chain.state.pending;
      chain.mine();
      await expect(interrupted('Optimism').receipt(hash)).rejects.toThrow(EvmBlockUnknown);
    });

    it('puts no balances of two blocks together', async () => {
      const addresses = Array.from(
        { length: 501 },
        (_, index) => `0x${'22'.repeat(18)}${index.toString(16).padStart(4, '0')}` as Hex,
      );
      const read = interrupted('Base').balances(addresses, [], hashAt('Base'));
      await expect(read).rejects.toThrow(EvmBlockUnknown);
      expect(simulator.requests.map((request) => request.method)).toEqual(['eth_call', 'eth_call']);
    });

    it('answers no nonce for the block the balances were read at', async () => {
      const rpc = interrupted('Ethereum');
      const block = hashAt('Ethereum');
      await rpc.balances([ALICE.address], [], block);
      await expect(rpc.nonce(ALICE.address, block)).rejects.toThrow(EvmBlockUnknown);
    });
  });

  it('splits many balances into requests of 500 calls', async () => {
    const addresses = Array.from(
      { length: 300 },
      (_, index) => `0x${'11'.repeat(18)}${index.toString(16).padStart(4, '0')}` as Hex,
    );
    const balances = await provider('Base').balances(addresses, tokensOf('Base'), hashAt('Base'));
    expect(balances.size).toBe(300);
    expect([...balances.values()].every(({ native }) => native > 2n * COIN)).toBe(true);
    expect(simulator.requests.map((request) => request.method)).toEqual(['eth_call', 'eth_call']);
  });

  it('finds new token transfers of the asked contracts in both directions, once each', async () => {
    const rpc = provider('Polygon');
    const chain = simulator.chain('Polygon');
    const [usdc, usdt] = tokensOf('Polygon');
    const from = height('Polygon') + 1;
    await rpc.nonce(ALICE.address, hashAt('Polygon'));
    await rpc.nonce(BOB.address, hashAt('Polygon'));
    chain.mine(2);
    await rpc.broadcast(ALICE.sign('Polygon', { to: usdc, data: tokenTransfer(BOB.address, 5n) }));
    chain.mine();
    const query = { contracts: [usdc, usdt], fromHeight: from, toHeight: height('Polygon') };
    const found = await rpc.recentTokenTransfers({ ...query, addresses: [ALICE.address, BOB.address] });
    expect(found.map(({ contract, from: sender, to, value }) => ({ contract, sender, to, value }))).toEqual([
      { contract: usdc, sender: ALICE.address, to: BOB.address, value: 5n },
      { contract: usdt, sender: FAUCET, to: ALICE.address, value: 40_000_000n },
      { contract: usdt, sender: FAUCET, to: BOB.address, value: 40_000_000n },
    ]);
    expect(found[0]).toMatchObject({ height: from + 2, logIndex: 0, blockHash: chain.block(from + 2).hash });
    // The unknown token arrived as well; only its contract would show it.
    expect(simulator.requests.at(-1).params[0].address).toEqual([usdc, usdt]);
    const requests = simulator.requests.length;
    expect(await rpc.recentTokenTransfers({ ...query, addresses: [] })).toEqual([]);
    expect(await rpc.recentTokenTransfers({ ...query, contracts: [], addresses: [ALICE.address] })).toEqual([]);
    await expect(
      rpc.recentTokenTransfers({
        ...query,
        addresses: [ALICE.address],
        fromHeight: query.toHeight - MAX_RECENT_BLOCKS,
      }),
    ).rejects.toThrow('from the index');
    expect(simulator.requests).toHaveLength(requests);
  });

  it('reads which addresses the events of a block name, of the asked contracts alone', async () => {
    const rpc = provider('Ethereum');
    const chain = simulator.chain('Ethereum');
    const [usdc, usdt] = tokensOf('Ethereum');
    chain.deposit(ALICE.address, usdc, 5n);
    chain.deposit(BOB.address, usdt, 5n);
    chain.mine();
    const hash = hashAt('Ethereum', height('Ethereum'));
    const named = await rpc.eventAddresses([usdc], hash);
    expect(named).toEqual(expect.arrayContaining([FAUCET, ALICE.address]));
    expect(named).not.toContain(BOB.address);
    expect(simulator.requests.at(-1)).toMatchObject({
      method: 'eth_getLogs',
      params: [{ address: [usdc], blockHash: hash }],
    });
    chain.mine();
    expect(await rpc.eventAddresses([usdc], hashAt('Ethereum', height('Ethereum')))).toEqual([]);
    // A node without the block never answers that nothing happened in it.
    chain.reorg(1);
    await expect(rpc.eventAddresses([usdc], `0x${'ab'.repeat(32)}`)).rejects.toThrow(EvmBlockUnknown);
  });

  it('reads the old history from the index, newest first, in pages, and only the asked tokens', async () => {
    const rpc = provider('Ethereum');
    const chain = simulator.chain('Ethereum');
    const [usdc, usdt] = tokensOf('Ethereum');
    const range = { address: ALICE.address, fromHeight: 0, toHeight: height('Ethereum') };
    const native = await rpc.indexedTransfers({ ...range, direction: 'in', kind: 'native' });
    expect(native.next).toBeNull();
    expect(native.transfers.map(({ kind, value, contract }) => ({ kind, value, contract }))).toEqual([
      { kind: 'internal', value: COIN / 100n, contract: null },
      { kind: 'native', value: 2n * COIN, contract: null },
    ]);
    const twoYears = 729 * 86_400_000;
    expect(chain.block(height('Ethereum')).time * 1000 - native.transfers[1].time.getTime()).toBeGreaterThan(twoYears);
    const token = await rpc.indexedTransfers({ ...range, direction: 'in', kind: 'token', contracts: [usdc, usdt] });
    expect(token.transfers).toEqual([
      expect.objectContaining({ kind: 'token', contract: usdc, value: 250_000_000n, from: FAUCET, logIndex: 0 }),
    ]);
    const requests = simulator.requests.length;
    expect(await rpc.indexedTransfers({ ...range, direction: 'in', kind: 'token', contracts: [] })).toEqual({
      transfers: [],
      next: null,
    });
    expect(simulator.requests).toHaveLength(requests);

    for (let count = 0; count < 1_001; count += 1) {
      chain.deposit(BOB.address, null, BigInt(count + 1));
    }
    chain.mine();
    const long = {
      address: BOB.address,
      direction: 'in',
      kind: 'native',
      fromHeight: 0,
      toHeight: height('Ethereum'),
    } as const;
    const first = await rpc.indexedTransfers(long);
    expect(first.transfers).toHaveLength(1_000);
    expect(first.next).toEqual(expect.any(String));
    const second = await rpc.indexedTransfers({ ...long, page: first.next });
    expect(second.next).toBeNull();
    const ids = [...first.transfers, ...second.transfers].map((transfer) => transfer.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('asks for no internal transfers where the index has none', async () => {
    const range = { address: ALICE.address, direction: 'in', kind: 'native', fromHeight: 0 } as const;
    for (const id of EVM_NETWORK_IDS) {
      const { transfers } = await provider(id).indexedTransfers({ ...range, toHeight: height(id) });
      expect(transfers.some((transfer) => transfer.kind === 'internal')).toBe(PROFILES[id].internalIndexed);
    }
  });

  it('answers a token payment of the address as a native transfer of nothing, for its fee', async () => {
    const rpc = provider('Base');
    await rpc.broadcast(ALICE.sign('Base', { to: tokensOf('Base')[0], data: tokenTransfer(BOB.address, 1n) }));
    simulator.chain('Base').mine();
    const query = { address: ALICE.address, direction: 'out', kind: 'native', fromHeight: 0 } as const;
    const { transfers } = await rpc.indexedTransfers({ ...query, toHeight: height('Base') });
    expect(transfers).toEqual([expect.objectContaining({ kind: 'native', value: 0n, to: tokensOf('Base')[0] })]);
  });

  it.each(EVM_NETWORK_IDS)('accounts for the whole fee of a transaction on %s', async (id) => {
    const rpc = provider(id);
    const chain = simulator.chain(id);
    const before = (await rpc.balances([ALICE.address], [], hashAt(id))).get(ALICE.address).native;
    const raw = ALICE.sign(id, { to: BOB.address, value: 1_000n, gasLimit: 21_000n });
    expect(await rpc.broadcast(raw)).toBe('accepted');
    const [{ hash }] = chain.state.pending;
    expect(await rpc.transaction(hash)).toMatchObject({ hash, from: ALICE.address, nonce: 0, height: null });
    expect(await rpc.receipt(hash)).toBeNull();
    chain.mine();
    expect(await rpc.transaction(hash)).toMatchObject({ to: BOB.address, value: 1_000n, height: height(id) });
    const receipt = await rpc.receipt(hash);
    expect(receipt).toMatchObject({ hash, height: height(id), from: ALICE.address, success: true, transfers: [] });
    expect(receipt.blockHash).toBe((await rpc.block(height(id))).hash);
    expect(receipt.l1Fee > 0n).toBe(EVM_NETWORKS[id].l1DataFee);
    const after = (await rpc.balances([ALICE.address], [], hashAt(id))).get(ALICE.address).native;
    expect(before - after).toBe(1_000n + receipt.fee);
  });

  it('says that the operator fee is not known when the node has no state of the block, and never guesses it', async () => {
    const chain = simulator.chain('Optimism');
    chain.submit(ALICE.sign('Optimism', { to: BOB.address, value: 1n, gasLimit: 21_000n }));
    const [{ hash }] = chain.state.pending;
    chain.mine();
    const known = await provider('Optimism').receipt(hash);
    expect(known.feeKnown).toBe(true);
    const receiptWith = (message: string, code = -32000) => {
      const fetchImpl: typeof fetch = async (url, init) =>
        String(init.body).includes('"eth_call"')
          ? new Response(
              JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(String(init.body)).id, error: { code, message } }),
            )
          : fetch(url, init);
      const access = { kind: 'simulator', origin } as const;
      return createEvmProvider(EVM_NETWORKS.Optimism, access, 'history', unlimitedBudget(), { fetchImpl }).receipt(
        hash,
      );
    };
    const STATE = '5f3a'.repeat(16);
    for (const message of [
      `missing trie node ${STATE} (path ) state 0x${STATE} is not available, not found`,
      `historical state ${STATE} is not available`,
      'state at block #12 is pruned',
      'required historical state unavailable (reexec=128)',
      'historical state not available in path scheme yet',
    ]) {
      const { fee, l1Fee, feeKnown } = await receiptWith(message);
      expect(feeKnown).toBe(false);
      expect(l1Fee).toBeGreaterThan(0n);
      expect(known.fee - fee).toBe(known.l1Fee - l1Fee);
      expect(known.fee).toBeGreaterThan(fee);
    }
    // Everything else can be over the next time.
    for (const message of [
      'header not found',
      'internal error',
      'execution timeout',
      'archive node temporarily unavailable',
      'history service timed out: is not available',
      'block history is not available, try again',
      'the state at block #12 is pruned soon',
      'missing trie node',
    ]) {
      await expect(receiptWith(message)).rejects.toThrow('Optimism eth_call: error -32000');
    }
    await expect(receiptWith('state at block #12 is pruned', -32603)).rejects.toThrow('error -32603');
  });

  it('asks the oracle for no operator fee when the receipt names none', async () => {
    const rpc = provider('Optimism');
    const hash = simulator.chain('Optimism').deposit(ALICE.address, null, 1n, { ago: 0 });
    expect(await rpc.receipt(hash)).toMatchObject({ l1Fee: 0n, feeKnown: true });
    expect(simulator.requests.map((request) => request.method)).toEqual(['eth_getTransactionReceipt']);
  });

  it.each(['Optimism', 'Base'] as const)('reads a deposit from L1 on %s, whose receipt has no l1Fee', async (id) => {
    const hash = simulator.chain(id).deposit(ALICE.address, null, 1n, { ago: 0 });
    const response = await fetch(`${origin}/${id}`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }),
    });
    const { result } = (await response.json()) as { result: Record<string, unknown> };
    expect(result.type).toBe('0x7e');
    expect(result).not.toHaveProperty('l1Fee');
    expect(await provider(id).receipt(hash)).toMatchObject({ hash, success: true, fee: 0n, l1Fee: 0n });
  });

  it('reads a contract at the newest block', async () => {
    const fps: Hex = '0x1ba26788dfde592fec8bcb0eaff472a42be341b2';
    const answer = await provider('Ethereum').read(fps, encodeCall('price()'));
    expect(answer).toEqual({
      result: encodeWord(1_350n * COIN),
      block: await provider('Ethereum').block('latest'),
    });
    await expect(provider('Ethereum').read(fps, '0x12345678')).rejects.toThrow(EvmProviderUnavailable);
  });

  it('reads a contract at a block it is given, with one request, and not at another one', async () => {
    const fps: Hex = '0x1ba26788dfde592fec8bcb0eaff472a42be341b2';
    const block = await provider('Ethereum').block('latest');
    simulator.requests.length = 0;
    expect(await provider('Ethereum').read(fps, encodeCall('price()'), block)).toEqual({
      result: encodeWord(1_350n * COIN),
      block,
    });
    expect(simulator.requests.map(({ method }) => method)).toEqual(['eth_call']);
    const gone = { ...block, hash: encodeWord(5n) };
    await expect(provider('Ethereum').read(fps, encodeCall('price()'), gone)).rejects.toThrow(EvmBlockUnknown);
  });

  it('estimates gas, and tells a revert and missing funds from no answer', async () => {
    const rpc = provider('Arbitrum');
    const [usdc] = tokensOf('Arbitrum');
    const call = { from: ALICE.address, to: BOB.address, value: 1n, data: '0x' as Hex };
    expect(await rpc.estimateGas(call)).toEqual({ gas: 21_000n });
    expect(await rpc.estimateGas({ ...call, value: 5n * COIN })).toEqual({ refused: 'insufficientFunds' });
    const token = (amount: bigint) => ({ ...call, to: usdc, value: 0n, data: tokenTransfer(BOB.address, amount) });
    expect(await rpc.estimateGas(token(1n))).toEqual({ gas: 52_000n });
    expect(await rpc.estimateGas(token(COIN))).toEqual({ refused: 'reverted' });
    simulator.failNext('Arbitrum', { status: 500 });
    await expect(rpc.estimateGas(call)).rejects.toThrow('eth_estimateGas: status 500');
  });

  it('never asks for the unknown token by itself', async () => {
    const rpc = provider('Ethereum');
    const at = height('Ethereum');
    await rpc.balances([ALICE.address], tokensOf('Ethereum'), hashAt('Ethereum', at));
    await rpc.recentTokenTransfers({
      addresses: [ALICE.address],
      contracts: tokensOf('Ethereum'),
      fromHeight: at,
      toHeight: at,
    });
    expect(JSON.stringify(simulator.requests)).not.toContain(UNKNOWN_TOKEN.slice(2));
  });
});

describe('the Alchemy client with answers of its own', () => {
  function answering(id: EvmNetworkId, answers: EvmRpcAnswer[]) {
    const queue = [...answers];
    const rpc = {
      request: async () => queue.shift(),
      requestIf: async () => queue.shift(),
      result: async () => (queue.shift() as { result: unknown }).result,
      unavailable: EvmRpcClient.prototype.unavailable.bind({ options: { network: id } }),
    } as unknown as EvmRpcClient;
    return new AlchemyProvider(EVM_NETWORKS[id], rpc);
  }

  it('finds an address in a topic and in the data of an event, and takes nothing of a removed one', async () => {
    const word = (hex: string) => hex.padStart(64, '0');
    const [inTopic, inData, removed] = ['a', 'b', 'c'].map((digit) => digit.repeat(40));
    const event = `0x${word('1')}`;
    const amount = 'f'.repeat(64);
    const logs = [
      { topics: [event, `0x${word(inTopic)}`], data: `0x${amount}` },
      { topics: [event], data: `0x${word(inData)}${amount}`, removed: false },
      { topics: [event, `0x${word(inTopic)}`], data: '0x' },
      { topics: [event, `0x${word(removed)}`], data: '0x', removed: true },
    ];
    const provider = answering('Ethereum', [{ result: logs }, { result: [{ topics: [event, '0x1'], data: '0x' }] }]);
    expect(await provider.eventAddresses([], `0x${word('2')}`)).toEqual([`0x${inTopic}`, `0x${inData}`]);
    await expect(provider.eventAddresses([], `0x${word('2')}`)).rejects.toThrow('malformed answer');
  });

  const failing = (message: string) => answering('Ethereum', [{ error: { code: -32000, message } }]);

  it.each([
    ['already known', 'known'],
    ['known transaction: 0xabc', 'known'],
    ['AlreadyKnown', 'known'],
    ['transaction already imported', 'known'],
    ['nonce too low: next nonce 5, tx nonce 4', { refused: 'nonceTooLow' }],
    ['OldNonce', { refused: 'nonceTooLow' }],
    ['replacement transaction underpriced', { refused: 'underpriced' }],
    ['transaction underpriced: gas tip cap 0', { refused: 'underpriced' }],
    ['max fee per gas less than block base fee: address 0x1', { refused: 'underpriced' }],
    ['FeeTooLow, EffectivePriorityFeePerGas too low', { refused: 'underpriced' }],
    ['insufficient funds for gas * price + value: balance 0', { refused: 'insufficientFunds' }],
    ['InsufficientFunds, Balance is 0', { refused: 'insufficientFunds' }],
    ['invalid sender', { refused: 'invalid' }],
    ['invalid chain id for signer: have 1 want 56', { refused: 'invalid' }],
    ['rlp: expected input list for types.LegacyTx', { refused: 'invalid' }],
    ['intrinsic gas too low: gas 20000, minimum needed 21000', { refused: 'invalid' }],
    ['exceeds block gas limit', { refused: 'invalid' }],
    ['transaction type not supported', { refused: 'invalid' }],
    ['max priority fee per gas higher than max fee per gas', { refused: 'invalid' }],
  ])('reads "%s" of a broadcast', async (message, expected) => {
    expect(await failing(message).broadcast('0x02')).toEqual(expected);
  });

  // Nothing of this says that the transaction cannot be mined: it must never end a payment.
  it.each([
    'txpool is full',
    'internal error',
    'unknown transaction',
    'nonce too high',
    'request timed out',
    'execution aborted',
    // A text that only mentions a refusal is none.
    'upstream failed: insufficient funds',
    'could not check for nonce too low',
    'retry, as after an invalid sender',
  ])('does not take "%s" as a refusal', async (message) => {
    await expect(failing(message).broadcast('0x02')).rejects.toThrow(EvmProviderUnavailable);
  });

  it('takes a refusal only from a node that read the transaction', async () => {
    const message = 'insufficient funds for gas * price + value';
    for (const code of [-32000, -32003, -32010]) {
      const error = { code, message };
      expect(await answering('Ethereum', [{ error }]).broadcast('0x02')).toEqual({ refused: 'insufficientFunds' });
      // An error with HTTP status 400 need not be from a node.
      await expect(answering('Ethereum', [{ error, isBadRequest: true }]).broadcast('0x02')).rejects.toThrow(
        EvmProviderUnavailable,
      );
    }
    for (const code of [-32600, -32602, -32603, -32005, 3, 0]) {
      await expect(answering('Ethereum', [{ error: { code, message } }]).broadcast('0x02')).rejects.toThrow(
        EvmProviderUnavailable,
      );
    }
  });

  it('gives a reason for every refusal it takes as definite', () => {
    expect(DEFINITE_REFUSALS.every(({ reason }) => reason.length > 0)).toBe(true);
    // Each begins at the start of the text, so none is found inside another sentence.
    expect(DEFINITE_REFUSALS.every(({ pattern }) => pattern.source.startsWith('^(?:'))).toBe(true);
  });

  it.each([
    [-32000, 'header not found', true],
    [-32000, 'header for hash not found', true],
    [-32000, 'hash is not currently canonical', true],
    [-32000, 'hash 0xab is not canonical', true],
    [-32001, 'block not found: hash 0xab', true],
    [-32000, 'unknown block', true],
    [-32000, 'internal error', false],
    [-32000, 'missing trie node', false],
    [-32000, 'state of block 0xab not found', false],
    [3, 'execution reverted: block not found', false],
  ])('tells a node without the block of a hash from other failures: %i "%s"', async (code, message, isUnknown) => {
    const hash = encodeWord(1n);
    const reads: ((provider: AlchemyProvider) => Promise<unknown>)[] = [
      (provider) => provider.nonce(ALICE.address, hash),
      (provider) => provider.balances([ALICE.address], [], hash),
    ];
    for (const read of reads) {
      const failure = await read(answering('Ethereum', [{ error: { code, message } }])).catch((error) => error);
      expect(failure).toBeInstanceOf(EvmProviderUnavailable);
      expect(failure instanceof EvmBlockUnknown).toBe(isUnknown);
      expect((failure as Error).message).toMatch(new RegExp(`^Ethereum eth_\\w+: error ${code}$`));
    }
  });

  it('reads the reverts of the estimate and nothing else as a revert', async () => {
    const call = { from: ALICE.address, to: BOB.address, value: 0n, data: '0x' as Hex };
    for (const message of [
      'execution reverted: paused',
      'VM execution error: revert',
      'out of gas',
      'invalid opcode: INVALID',
    ]) {
      expect(await failing(message).estimateGas(call)).toEqual({ refused: 'reverted' });
    }
    await expect(failing('internal error').estimateGas(call)).rejects.toThrow(EvmProviderUnavailable);
  });

  it('treats a malformed answer as no answer', async () => {
    const hash: Hex = `0x${'11'.repeat(32)}`;
    const cases: [unknown, (provider: AlchemyProvider) => Promise<unknown>][] = [
      ['nope', (provider) => provider.chainId()],
      [{ number: '0x1' }, (provider) => provider.block('latest')],
      [{}, (provider) => provider.fees()],
      ['0x', (provider) => provider.broadcast('0x02')],
      ['0x', (provider) => provider.balances([ALICE.address], [], hash)],
      [{ status: '0x1' }, (provider) => provider.receipt(hash)],
      ['0x', (provider) => provider.estimateGas({ from: hash, to: hash, value: 0n, data: '0x' })],
    ];
    for (const [result, work] of cases) {
      await expect(work(answering('Ethereum', [{ result }]))).rejects.toThrow('malformed answer');
    }
    await expect(answering('Ethereum', [{ result: null }]).read(ALICE.address, '0x')).rejects.toThrow(
      'no newest block',
    );
  });

  it('treats an answer about something else as no answer', async () => {
    const raw = ALICE.sign('Ethereum', { to: BOB.address, value: 1n });
    const { hash } = decodeTransaction(raw);
    const other = encodeWord(5n);
    const transaction = { hash, from: ALICE.address, to: BOB.address, nonce: '0x0', value: '0x1', blockNumber: null };
    const block = { number: '0x5', hash, parentHash: other, timestamp: '0x5' };
    const cases: [object, object, (provider: AlchemyProvider) => Promise<unknown>][] = [
      [transaction, { ...transaction, hash: other }, (provider) => provider.transaction(hash)],
      [block, { ...block, number: '0x4' }, (provider) => provider.block(5)],
      [block, { ...block, number: '0x4' }, (provider) => provider.header(5)],
      [
        { ...block, transactions: [] },
        { ...block, number: '0x4', transactions: [] },
        (provider) => provider.blockTransactions(5),
      ],
    ];
    for (const [right, wrong, work] of cases) {
      expect(await work(answering('Ethereum', [{ result: right }]))).toMatchObject({ hash });
      await expect(work(answering('Ethereum', [{ result: wrong }]))).rejects.toThrow('malformed answer');
    }
    expect(await answering('Ethereum', [{ result: hash }]).broadcast(raw)).toBe('accepted');
    await expect(answering('Ethereum', [{ result: other }]).broadcast(raw)).rejects.toThrow('malformed answer');
  });

  const receipt = {
    transactionHash: encodeWord(1n),
    blockHash: encodeWord(2n),
    blockNumber: '0x5',
    from: ALICE.address,
    to: BOB.address,
    gasUsed: '0x5208',
    effectiveGasPrice: '0x1',
    status: '0x1',
    logs: [] as unknown[],
  };

  it('takes a receipt that contradicts itself, or is of another transaction, for no answer', async () => {
    const hash = encodeWord(1n);
    const transfer = {
      address: BOB.address,
      topics: [TRANSFER_TOPIC, addressTopic(ALICE.address), addressTopic(FAUCET)],
      data: encodeWord(3n),
      logIndex: '0x2',
      removed: false,
      transactionHash: receipt.transactionHash,
      blockHash: receipt.blockHash,
      blockNumber: receipt.blockNumber,
    };
    const read = (rest: object) => answering('Ethereum', [{ result: { ...receipt, ...rest } }]).receipt(hash);
    const event = { contract: BOB.address, from: ALICE.address, to: FAUCET, value: 3n, logIndex: 2 };
    expect((await read({ logs: [transfer] })).transfers).toEqual([event]);
    for (const wrong of [
      { removed: true },
      { transactionHash: encodeWord(9n) },
      { transactionHash: undefined },
      { blockHash: encodeWord(9n) },
      { blockNumber: '0x6' },
      // Also in a log that is no transfer.
      { removed: true, topics: [encodeWord(4n)] },
    ]) {
      await expect(read({ logs: [transfer, { ...transfer, ...wrong }] })).rejects.toThrow('malformed answer');
    }
    await expect(read({ transactionHash: encodeWord(9n) })).rejects.toThrow('malformed answer');
  });

  it('reads the two statuses of a receipt, and takes any other for no answer', async () => {
    const hash = encodeWord(1n);
    const read = (status: unknown) => answering('Ethereum', [{ result: { ...receipt, status } }]).receipt(hash);
    expect([(await read('0x1')).success, (await read('0x0')).success]).toEqual([true, false]);
    for (const status of ['0x2', '0xff', '0x', 1, null, undefined]) {
      await expect(read(status)).rejects.toThrow('malformed answer');
    }
  });

  it('needs an answer to every call of a Multicall, and a native balance', async () => {
    const block = encodeWord(1n);
    const empty = `0x${'20'.padStart(64, '0')}${'0'.repeat(64)}`;
    await expect(answering('Ethereum', [{ result: empty }]).balances([ALICE.address], [], block)).rejects.toThrow(
      'malformed',
    );
    const failed = `0x${['20', '1', '20', '0', '40', '0'].map((word) => word.padStart(64, '0')).join('')}`;
    await expect(answering('Ethereum', [{ result: failed }]).balances([ALICE.address], [], block)).rejects.toThrow(
      'a value is missing',
    );
  });

  describe('the authorizations of a block', () => {
    const entry = ALICE.authorize('Ethereum', 0);
    const transaction = { hash: encodeWord(1n), from: FAUCET, to: BOB.address, nonce: '0x0', value: '0x0' };
    const read = async (...lists: unknown[][]) => {
      const transactions = lists.map((authorizationList) => ({ ...transaction, authorizationList }));
      const block = { number: '0x1', hash: encodeWord(2n), parentHash: encodeWord(3n), timestamp: '0x5', transactions };
      const answer = await answering('Ethereum', [{ result: block }]).blockTransactions(1);
      const { hasMoreAuthorities } = answer;
      return { found: answer.transactions.map(({ authorities }) => authorities), hasMoreAuthorities };
    };

    it('are read without what is none', async () => {
      const broken = [{}, { ...entry, address: '0x1' }, { ...entry, yParity: '0x5' }, { ...entry, r: '0x0' }];
      expect(await read([...broken, entry], broken, [])).toEqual({ found: [[ALICE.address], undefined, undefined] });
    });

    // A test of its own for each: every one recovers as many signers as a block may cost.
    const most = Array(MAX_AUTHORIZATIONS_PER_BLOCK - 1).fill(entry);
    it.each<[string, unknown[][], true | undefined]>([
      ['all of them at the bound', [most, [entry], []], undefined],
      // It says so when one of them was left out.
      ['not the one beyond it in the same transaction', [most, [entry, entry], []], true],
      ['not the one beyond it in the next transaction', [most, [entry], [entry]], true],
    ])('are read up to a bound: %s', async (_name, lists, hasMore) => {
      const { found, hasMoreAuthorities } = await read(...lists);
      expect(found.map((signers) => signers?.length)).toEqual([most.length, 1, undefined]);
      expect(hasMoreAuthorities).toBe(hasMore);
    });
  });

  it('finds the authorization that used a nonce behind any number of others, a page at a time', async () => {
    const [mine, foreign] = [ALICE, BOB].map((key) => key.authorize('Ethereum', 0));
    const transaction = { hash: encodeWord(1n), from: FAUCET, to: BOB.address, nonce: '0x0', value: '0x0' };
    const read = (authorizationList: unknown[], skip?: number) => {
      const at = { blockHash: encodeWord(2n), blockNumber: '0x1' };
      const transactions = [
        { ...transaction, ...at, hash: encodeWord(7n), transactionIndex: '0x0' },
        { ...transaction, ...at, authorizationList, transactionIndex: '0x1' },
      ];
      const block = { number: '0x1', hash: encodeWord(2n), transactions };
      return answering('Ethereum', [{ result: block }, { result: '0x2' }]).nonceUser(1, ALICE.address, 0, skip);
    };
    const block = { hash: encodeWord(2n), transactions: [encodeWord(7n), transaction.hash] };
    const answer = { ...block, user: transaction.hash, next: null as number | null };
    // More than the other jobs read of a block.
    const many = Array(MAX_AUTHORIZATIONS_PER_BLOCK + 1).fill(foreign);
    expect(await read([...many, mine])).toEqual(answer);
    // One of another nonce or none at all says nothing of this one, and costs no place.
    const [later, broken] = [ALICE.authorize('Ethereum', 1), { ...mine, nonce: 'x' }];
    // One whose signature is none costs a place like any other, but no recovery: a page of real ones takes long.
    const unsigned = { ...mine, r: '0x0' };
    const page = [foreign, ...Array(AUTHORIZATIONS_PER_PAGE - 1).fill(unsigned)];
    const full = [later, broken, ...page, mine];
    expect(await read(full)).toEqual({ ...answer, user: null, next: AUTHORIZATIONS_PER_PAGE });
    expect(await read(full, AUTHORIZATIONS_PER_PAGE)).toEqual(answer);
    expect(await read([...page, foreign], AUTHORIZATIONS_PER_PAGE)).toEqual({ ...answer, user: null });
  });

  describe('a whole block', () => {
    const hash = encodeWord(2n);
    const listed = [0, 1, 2].map((at) => ({
      hash: encodeWord(BigInt(10 + at)),
      from: FAUCET,
      to: BOB.address,
      nonce: toQuantity(at),
      value: '0x0',
      blockHash: hash,
      blockNumber: '0x1',
      transactionIndex: toQuantity(at),
    }));
    const [first, second, third] = listed;
    const read = (transactions: unknown[], count: unknown = '0x3') => {
      const block = { number: '0x1', hash, transactions };
      return answering('Base', [{ result: block }, { result: count }]).nonceUser(1, ALICE.address, 0);
    };

    it('is read once every transaction it has is there', async () => {
      const transactions = listed.map((transaction) => transaction.hash);
      expect(await read(listed)).toEqual({ hash, transactions, user: null, next: null });
      expect(await read([], '0x0')).toEqual({ hash, transactions: [], user: null, next: null });
    });

    it.each<[string, unknown[], unknown]>([
      ['lacks the last ones', [first, second], '0x3'],
      ['lacks all of them', [], '0x3'],
      ['lacks the first one', [second, third], '0x3'],
      ['lacks one in the middle', [first, third], '0x3'],
      ['names one twice', [first, second, { ...second, transactionIndex: '0x2' }], '0x3'],
      ['is in another order', [second, first, third], '0x3'],
      ['holds one of another block', [first, second, { ...third, blockHash: encodeWord(3n) }], '0x3'],
      ['holds one of another height', [first, second, { ...third, blockNumber: '0x2' }], '0x3'],
      ['does not say where one is', [first, second, { ...third, transactionIndex: null }], '0x3'],
      ['has more than the node counts', listed, '0x2'],
      ['is not known where it is counted', listed, null],
    ])('is no answer when it %s', async (_name, transactions, count) => {
      await expect(read(transactions, count)).rejects.toThrow(EvmProviderUnavailable);
    });
  });

  it('takes a block hash the chain does not keep for no answer', async () => {
    const [known, hash] = [encodeWord(1n), encodeWord(2n)];
    expect(await answering('Base', [{ result: hash }]).ancestor(known, 5)).toBe(hash);
    for (const result of [encodeWord(0n), '0x', null]) {
      await expect(answering('Base', [{ result }]).ancestor(known, 5)).rejects.toThrow('malformed answer');
    }
  });

  it('takes the lowest priority fee where every block was empty', async () => {
    const history = {
      oldestBlock: '0x9',
      baseFeePerGas: ['0x5', '0x7'],
      gasUsedRatio: [0],
      reward: [['0x9', '0x9', '0x9']],
    };
    expect(await answering('Ethereum', [{ result: history }]).fees()).toEqual({
      baseFee: 7n,
      slow: 0n,
      normal: 0n,
      fast: 0n,
      height: 9,
    });
    const floor = 25_000_000_000n;
    expect(await answering('Polygon', [{ result: history }]).fees()).toMatchObject({
      slow: floor,
      normal: floor,
      fast: floor,
    });
  });

  it('takes the median of the priority fees, in whatever order the blocks name them', async () => {
    const rewards = [48, 16, 32, 32].map((fee) => [fee, fee + 1, fee + 2].map((value) => `0x${value.toString(16)}`));
    const gasUsedRatio = [0.5, 0.5, 0.5, 0.5];
    const history = { oldestBlock: '0x9', baseFeePerGas: ['0x5', '0x7'], gasUsedRatio, reward: rewards };
    expect(await answering('Ethereum', [{ result: history }]).fees()).toEqual({
      baseFee: 7n,
      slow: 32n,
      normal: 33n,
      fast: 34n,
      height: 12,
    });
  });

  it('drops removed logs, other contracts, NFTs, and index entries that prove no transfer', async () => {
    const [usdc] = PROFILES.Ethereum.tokens;
    const word = (address: Hex) => `0x${'0'.repeat(24)}${address.slice(2)}`;
    const log = {
      address: usdc.contract,
      topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', word(FAUCET), word(ALICE.address)],
      data: encodeWord(3n),
      blockNumber: '0x5',
      blockHash: encodeWord(5n),
      transactionHash: encodeWord(6n),
      logIndex: '0x2',
      removed: false,
    };
    const logs = [
      log,
      { ...log, logIndex: '0x3', removed: true },
      { ...log, logIndex: '0x4', address: UNKNOWN_TOKEN },
      { ...log, logIndex: '0x5', topics: [...log.topics, encodeWord(1n)], data: '0x' },
    ];
    const query = { contracts: [usdc.contract], addresses: [ALICE.address], fromHeight: 1, toHeight: 9 };
    const found = await answering('Ethereum', [{ result: logs }, { result: [] }]).recentTokenTransfers(query);
    expect(found.map((transfer) => transfer.logIndex)).toEqual([2]);
    // A block outside of the range can be above the head the answer is stored with.
    const beyond = answering('Ethereum', [{ result: [{ ...log, blockNumber: '0xa' }] }]).recentTokenTransfers(query);
    await expect(beyond).rejects.toThrow('malformed answer');

    const entry = {
      blockNum: '0x5',
      uniqueId: `${encodeWord(6n)}:log:0x2`,
      hash: encodeWord(6n),
      from: FAUCET,
      to: ALICE.address,
      category: 'erc20',
      rawContract: { value: '0x3', address: usdc.contract },
      metadata: { blockTimestamp: '2026-01-02T03:04:05.000Z' },
    };
    const index = {
      transfers: [
        entry,
        { ...entry, uniqueId: `${encodeWord(7n)}:external` },
        { ...entry, category: 'erc721' },
        { ...entry, rawContract: { value: '0x3', address: UNKNOWN_TOKEN } },
      ],
    };
    const token = { address: ALICE.address, direction: 'in', fromHeight: 0, toHeight: 9 } as const;
    const read = await answering('Ethereum', [{ result: index }]).indexedTransfers({
      ...token,
      kind: 'token',
      contracts: [usdc.contract],
    });
    expect(read).toEqual({
      transfers: [expect.objectContaining({ logIndex: 2, value: 3n, time: new Date('2026-01-02T03:04:05Z') })],
      next: null,
    });
    const creation = { ...entry, category: 'external', to: null, uniqueId: 'x:external' };
    const native = await answering('Ethereum', [{ result: { transfers: [creation, entry] } }]).indexedTransfers({
      ...token,
      kind: 'native',
    });
    expect(native.transfers).toEqual([expect.objectContaining({ kind: 'native', to: null, contract: null })]);
    const above = answering('Ethereum', [{ result: { transfers: [{ ...creation, blockNum: '0xa' }] } }]);
    await expect(above.indexedTransfers({ ...token, kind: 'native' })).rejects.toThrow('malformed answer');
    const timeless = { transfers: [{ ...entry, metadata: { blockTimestamp: 'never' } }] };
    await expect(
      answering('Ethereum', [{ result: timeless }]).indexedTransfers({ ...token, kind: 'native' }),
    ).rejects.toThrow('malformed');
  });

  it('reaches Alchemy at a constant HTTPS host per network, without the key in the address', async () => {
    const seen: { url: string; authorization: string }[] = [];
    const sockets: { url: string; authorization: string }[] = [];
    for (const id of EVM_NETWORK_IDS) {
      const provider = createEvmProvider(EVM_NETWORKS[id], { kind: 'alchemy', key: 'k' }, 'head', unlimitedBudget(), {
        fetchImpl: async (url, init) => {
          seen.push({ url, authorization: (init.headers as Record<string, string>).authorization });
          const { id: request } = JSON.parse(String(init.body));
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: request, result: '0x1' }));
        },
        openSocket: (url, { authorization }) => {
          sockets.push({ url, authorization });
          return { send: jest.fn(), close: jest.fn(), addEventListener: jest.fn() };
        },
      });
      expect(await provider.chainId()).toBe(1n);
      const close = provider.subscribeHeads({ onOpen: jest.fn(), onHead: jest.fn(), onEnd: jest.fn() });
      await pollUntil(() => sockets.length === seen.length);
      close();
    }
    expect(seen).toEqual(EVM_NETWORK_IDS.map((id) => ({ url: ALCHEMY_URLS[id], authorization: 'Bearer k' })));
    expect(sockets).toEqual(seen.map(({ url, ...rest }) => ({ url: url.replace('https://', 'wss://'), ...rest })));
    for (const url of Object.values(ALCHEMY_URLS)) {
      expect(url).toMatch(/^https:\/\/[a-z]+-mainnet\.g\.alchemy\.com\/v2$/);
    }
    expect(new Set(Object.values(ALCHEMY_URLS)).size).toBe(6);
  });

  it('keeps the data of a call as bytes', () => {
    expect(bytesOf(tokenTransfer(BOB.address, 1n))).toHaveLength(68);
  });
});
