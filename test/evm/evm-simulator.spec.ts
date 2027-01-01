import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROFILES } from '../../simulators/evm/profiles';
import { EvmSimulator } from '../../simulators/evm/server';
import { decodeTransaction } from '../../simulators/evm/transaction';
import type { Hex } from '../../src/evm/evm-hex';
import { EVM_NETWORK_IDS, EvmNetworkId } from '../../src/evm/evm-networks';
import { EvmProvider, EvmProviderUnavailable, hasTransfer } from '../../src/sync/evm/evm-provider';
import { observe, pollUntil } from '../support/poll';
import { TestKey, recipientOf, startSimulator, tokenTransfer } from './support/evm.fixtures';

const ALICE = new TestKey(1);
const BOB = new TestKey(2);
const COIN = 10n ** 18n;
const NETWORK = 'Ethereum';
const [USDC, USDT] = PROFILES[NETWORK].tokens.map((token) => token.contract);

// Every flow a payment of the wallet can take, read through the deployed Alchemy client (docs/evm-foundation.md,
// section 5).
describe('the flows of the EVM simulator', () => {
  let simulator: EvmSimulator;
  let provider: EvmProvider;
  let providerOf: (network: EvmNetworkId) => EvmProvider;
  let origin: string;

  beforeEach(async () => {
    ({ simulator, origin, provider: providerOf } = await startSimulator());
    provider = providerOf(NETWORK);
  });

  afterEach(() => simulator.close());

  const chain = () => simulator.chain(NETWORK);
  const hashOf = (raw: Hex) => decodeTransaction(raw).hash;
  const pay = (ending: string, fields = {}) => ALICE.sign(NETWORK, { to: recipientOf(ending), value: 1n, ...fields });
  const payToken = (ending: string, amount = 5n) =>
    ALICE.sign(NETWORK, { to: USDC, data: tokenTransfer(recipientOf(ending), amount) });
  const headHash = (id: EvmNetworkId = NETWORK) => simulator.chain(id).block(simulator.chain(id).height()).hash;
  const nonce = () => provider.nonce(ALICE.address, headHash());

  it('mines a token payment with the Transfer event that proves it', async () => {
    const raw = payToken('00abcd');
    expect(await provider.broadcast(raw)).toBe('accepted');
    expect(await provider.broadcast(raw)).toBe('known');
    chain().mine();
    const receipt = await provider.receipt(hashOf(raw));
    const expected = { contract: USDC, from: ALICE.address, to: recipientOf('00abcd'), value: 5n };
    expect(hasTransfer(receipt, expected)).toBe(true);
    // Another contract, sender, recipient or amount proves nothing.
    for (const other of [{ contract: USDT }, { from: BOB.address }, { to: BOB.address }, { value: 6n }]) {
      expect(hasTransfer(receipt, { ...expected, ...other })).toBe(false);
    }
    expect(hasTransfer({ ...receipt, success: false }, expected)).toBe(false);
    // Sent once more after it was mined: its nonce is used, and the receipt tells the rest.
    expect(await provider.broadcast(raw)).toEqual({ refused: 'nonceTooLow' });
  });

  it('keeps a payment pending until a replacement with higher fees takes its nonce', async () => {
    const first = pay('c0de01');
    await provider.broadcast(first);
    chain().mine(50);
    expect(await provider.transaction(hashOf(first))).toMatchObject({ height: null });
    expect(await nonce()).toBe(0);
    const slightly = pay('c0de01', { maxFee: 219_000_000_000n, priorityFee: 1_090_000_000n });
    expect(await provider.broadcast(slightly)).toEqual({ refused: 'underpriced' });
    const second = pay('c0de01', { maxFee: 225_000_000_000n, priorityFee: 1_125_000_000n });
    expect(await provider.broadcast(second)).toBe('accepted');
    chain().mine();
    expect(await provider.transaction(hashOf(first))).toBeNull();
    expect(await provider.receipt(hashOf(first))).toBeNull();
    expect(await provider.receipt(hashOf(second))).toMatchObject({ success: true });
    expect(await nonce()).toBe(1);
  });

  it('lets a cancellation, zero to the own address, take the nonce of a stuck payment', async () => {
    const payment = pay('c0de01', { value: COIN });
    await provider.broadcast(payment);
    const cancel = ALICE.sign(NETWORK, { to: ALICE.address, maxFee: 225_000_000_000n, priorityFee: 1_125_000_000n });
    await provider.broadcast(cancel);
    chain().mine();
    expect(await provider.receipt(hashOf(cancel))).toMatchObject({ success: true });
    expect(chain().balance(recipientOf('c0de01'), null)).toBe(0n);
  });

  it('drops a payment once and mines it after the same bytes are sent again', async () => {
    const raw = pay('c0de02');
    await provider.broadcast(raw);
    expect(await provider.transaction(hashOf(raw))).not.toBeNull();
    chain().mine();
    // The node knows it no longer and the nonce is unused: dropped, not failed.
    expect(await provider.transaction(hashOf(raw))).toBeNull();
    expect(await nonce()).toBe(0);
    expect(await provider.broadcast(raw)).toBe('accepted');
    chain().mine();
    expect(await provider.receipt(hashOf(raw))).toMatchObject({ success: true });
  });

  it('refuses a payment', async () => {
    const raw = pay('c0de03');
    expect(await provider.broadcast(raw)).toEqual({ refused: 'invalid' });
    chain().mine();
    expect(await provider.transaction(hashOf(raw))).toBeNull();
  });

  it('mines a payment that reverts and takes its fee', async () => {
    const raw = payToken('c0de04');
    await provider.broadcast(raw);
    chain().mine();
    const receipt = await provider.receipt(hashOf(raw));
    expect(receipt).toMatchObject({ success: false, transfers: [] });
    expect(receipt.fee).toBeGreaterThan(0n);
    expect(chain().balance(ALICE.address, USDC)).toBe(250_000_000n);
    expect(await nonce()).toBe(1);
  });

  it('takes a payment out of its block in a reorg and mines it again', async () => {
    const raw = pay('c0de05');
    await provider.broadcast(raw);
    chain().mine();
    const mined = await provider.receipt(hashOf(raw));
    const block = await provider.block(mined.height);
    chain().mine(2);
    expect(await provider.receipt(hashOf(raw))).toBeNull();
    expect(await provider.transaction(hashOf(raw))).toMatchObject({ height: null });
    expect((await provider.block(mined.height)).hash).not.toBe(block.hash);
    expect((await provider.block(mined.height - 1)).hash).toBe(chain().block(mined.height - 1).hash);
    chain().mine();
    const again = await provider.receipt(hashOf(raw));
    expect(again.height).toBeGreaterThan(mined.height);
    // It happens once.
    chain().mine(10);
    expect(await provider.receipt(hashOf(raw))).toEqual(again);
  });

  it('mines a token payment successfully that moved nothing and has no Transfer event', async () => {
    const raw = payToken('c0de06');
    await provider.broadcast(raw);
    chain().mine();
    const receipt = await provider.receipt(hashOf(raw));
    expect(receipt).toMatchObject({ success: true, transfers: [] });
    const expected = { contract: USDC, from: ALICE.address, to: recipientOf('c0de06'), value: 5n };
    expect(hasTransfer(receipt, expected)).toBe(false);
    expect(chain().balance(ALICE.address, USDC)).toBe(250_000_000n);
  });

  it('takes a payment although the answer to its broadcast is lost', async () => {
    const raw = pay('c0de07');
    await expect(provider.broadcast(raw)).rejects.toThrow(EvmProviderUnavailable);
    expect(await provider.broadcast(raw)).toBe('known');
    chain().mine();
    expect(await provider.receipt(hashOf(raw))).toMatchObject({ success: true });
  });

  it('reverts already in the estimate', async () => {
    const call = { from: ALICE.address, to: recipientOf('c0de08'), value: 1n, data: '0x' as Hex };
    expect(await provider.estimateGas(call)).toEqual({ refused: 'reverted' });
    const token = { ...call, to: USDC, value: 0n, data: tokenTransfer(recipientOf('c0de08'), 1n) };
    expect(await provider.estimateGas(token)).toEqual({ refused: 'reverted' });
    expect(await provider.estimateGas({ ...token, data: tokenTransfer(BOB.address, 1n) })).toEqual({ gas: 52_000n });
  });

  it('takes a flow a test chose, forgets a transaction, and lets receipts lag behind the nonce', async () => {
    const raw = pay('00abcd');
    chain().choose(hashOf(raw), 'reverted');
    chain().lagReceipts(3);
    await provider.broadcast(raw);
    chain().mine();
    // The nonce is used, but there is no receipt yet: this must not read as replaced.
    expect(await nonce()).toBe(1);
    expect(await provider.receipt(hashOf(raw))).toBeNull();
    chain().mine(3);
    expect(await provider.receipt(hashOf(raw))).toMatchObject({ success: false });
    const next = pay('00abcd', { nonce: 1 });
    await provider.broadcast(next);
    chain().forget(hashOf(next));
    expect(await provider.transaction(hashOf(next))).toBeNull();
  });

  it('replaces blocks in a reorg by command, with and without what was in them', async () => {
    const raw = pay('00abcd');
    await provider.broadcast(raw);
    const deposit = chain().deposit(ALICE.address, USDC, 1n);
    chain().mine();
    const minedAt = chain().height();
    chain().mine(3);
    chain().reorg(4);
    expect(await provider.transaction(hashOf(raw))).toMatchObject({ height: null });
    // The incoming transfer is in the new block at the same height.
    const hash = (await provider.block(minedAt)).hash;
    expect(await provider.receipt(deposit)).toMatchObject({ height: minedAt, blockHash: hash });
    chain().mine();
    expect(await provider.receipt(hashOf(raw))).toMatchObject({ success: true });
    chain().reorg(5, { drop: true });
    for (const gone of [hashOf(raw), deposit]) {
      expect(await provider.transaction(gone)).toBeNull();
    }
    expect(await nonce()).toBe(0);
  });

  it('reads the state of a block by its hash, also of an old one with a transaction, but not after a reorg', async () => {
    const before = headHash();
    await provider.broadcast(pay('00abcd'));
    chain().mine();
    const mined = headHash();
    chain().mine(1_500);
    const newest = headHash();
    expect(await provider.nonce(ALICE.address, mined)).toBe(1);
    expect(await provider.nonce(ALICE.address, newest)).toBe(1);
    // Too deep, and nothing happened in it.
    await expect(provider.nonce(ALICE.address, before)).rejects.toThrow(EvmProviderUnavailable);
    chain().reorg(1);
    await expect(provider.nonce(ALICE.address, newest)).rejects.toThrow(EvmProviderUnavailable);
    expect(await provider.nonce(ALICE.address, headHash())).toBe(1);
  });

  it('mines the payments of an address in the order of their nonces', async () => {
    const later = pay('00abcd', { nonce: 1 });
    await provider.broadcast(later);
    chain().mine(3);
    // A gap: it waits until the lower nonce is there.
    expect(await provider.transaction(hashOf(later))).toMatchObject({ height: null });
    await provider.broadcast(pay('00abcd', { nonce: 0 }));
    chain().mine();
    expect(await provider.receipt(hashOf(later))).toMatchObject({ success: true });
    expect(await nonce()).toBe(2);
  });

  it('refuses what a real node refuses', async () => {
    const broadcast = (raw: Hex) => provider.broadcast(raw);
    expect(await broadcast(pay('00abcd', { chainId: 1n }))).toEqual({ refused: 'invalid' });
    expect(await broadcast(pay('00abcd', { type: 0 }))).toEqual({ refused: 'invalid' });
    expect(await broadcast(pay('00abcd', { gasLimit: 20_000n }))).toEqual({ refused: 'invalid' });
    expect(await broadcast(pay('00abcd', { gasLimit: 40_000_000n, maxFee: 2_000_000_000n }))).toEqual({
      refused: 'invalid',
    });
    expect(await broadcast(pay('00abcd', { priorityFee: 300_000_000_000n }))).toEqual({ refused: 'invalid' });
    expect(await broadcast(pay('00abcd', { maxFee: 1n, priorityFee: 1n }))).toEqual({ refused: 'underpriced' });
    expect(await broadcast(pay('00abcd', { value: 3n * COIN }))).toEqual({ refused: 'insufficientFunds' });
    for (const raw of ['0x', '0x02c0', '0x05', '0xc101', '0x02ff'] as Hex[]) {
      expect(await broadcast(raw)).toEqual({ refused: 'invalid' });
    }
    const legacy = (await startSimulator()).simulator;
    try {
      const bnb = legacy.chain('BinanceSmartChain');
      expect(() => bnb.submit(BOB.sign('BinanceSmartChain', { to: ALICE.address, maxFee: 1n }))).toThrow('underpriced');
      expect(bnb.submit(BOB.sign('BinanceSmartChain', { to: ALICE.address }))).toMatch(/^0x/);
    } finally {
      await legacy.close();
    }
  });

  it('runs out of gas when the limit is too low for the call', async () => {
    const raw = ALICE.sign(NETWORK, { to: USDC, data: tokenTransfer(BOB.address, 1n), gasLimit: 30_000n });
    await provider.broadcast(raw);
    chain().mine();
    expect(await provider.receipt(hashOf(raw))).toMatchObject({ success: false });
  });

  it('gives every address its start balances once, on every network', async () => {
    for (const id of EVM_NETWORK_IDS) {
      const rpc = providerOf(id);
      const [first, second] = PROFILES[id].tokens;
      const tokens = [first.contract, second.contract];
      const now = (await rpc.balances([BOB.address], tokens, headHash(id))).get(BOB.address);
      expect(now.tokens.get(first.contract)).toBe(250n * 10n ** BigInt(first.decimals));
      expect(now.tokens.get(second.contract)).toBe(0n);
      simulator.chain(id).mine();
      const next = (await rpc.balances([BOB.address], tokens, headHash(id))).get(BOB.address);
      expect(next).toEqual({
        native: now.native,
        tokens: new Map([
          [first.contract, now.tokens.get(first.contract)],
          [second.contract, 40n * 10n ** BigInt(second.decimals)],
        ]),
      });
    }
  });

  it('answers only its health and the JSON-RPC of its networks', async () => {
    expect(await (await fetch(`${origin}/health`)).json()).toEqual({ status: 'ok' });
    expect((await fetch(`${origin}/Bitcoin`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${origin}/Ethereum`)).status).toBe(404);
    const call = async (method: string, params: unknown[]) =>
      (
        await (
          await fetch(`${origin}/Ethereum`, { method: 'POST', body: JSON.stringify({ id: 7, method, params }) })
        ).json()
      ).error;
    expect(await call('eth_accounts', [])).toMatchObject({ code: -32601 });
    expect(await call('toString', [])).toMatchObject({ code: -32601 });
    expect(await call('eth_getTransactionCount', ['nope', 'latest'])).toMatchObject({ code: -32602 });
    const big = await fetch(`${origin}/Ethereum`, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) }).then(
      (response) => response.status,
      () => 413,
    );
    expect(big).toBe(413);
  });

  describe('the subscription to new blocks', () => {
    /** A client of the simulator that notes the heights and hashes it is told. */
    async function connect(path = NETWORK, first: unknown = { id: 1, method: 'eth_subscribe', params: ['newHeads'] }) {
      const socket = new WebSocket(`${origin.replace('http', 'ws')}/${path}`);
      const answers: any[] = [];
      const blocks: string[] = [];
      let ended = false;
      socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.method === 'eth_subscription') {
          blocks.push(`${Number(message.params.result.number)} ${message.params.result.hash}`);
        } else {
          answers.push(message);
        }
      });
      socket.addEventListener('error', () => (ended = true));
      socket.addEventListener('close', () => (ended = true));
      socket.addEventListener('open', () => socket.send(typeof first === 'string' ? first : JSON.stringify(first)));
      await pollUntil(() => answers.length > 0 || ended);
      return { socket, answers, blocks, hasEnded: () => ended };
    }
    const at = (height: number) => `${height} ${chain().block(height).hash}`;

    it('tells every block once and, after a reorg, every block that replaced one', async () => {
      const client = await connect();
      expect(client.answers).toEqual([{ jsonrpc: '2.0', id: 1, result: expect.stringMatching(/^0x[0-9a-f]{32}$/) }]);
      const start = chain().height();
      chain().mine(3);
      const mined = [1, 2, 3].map((count) => at(start + count));
      chain().reorg(2);
      const replaced = [2, 3].map((count) => at(start + count));
      await pollUntil(() => client.blocks.length === 5);
      expect(client.blocks).toEqual([...mined, ...replaced]);
      expect(new Set(client.blocks).size).toBe(5);
      client.socket.close();
      await pollUntil(() => client.hasEnded() && simulator.connections(NETWORK) === 0);
    });

    it('stays silent or breaks on the order of a test', async () => {
      const client = await connect();
      simulator.silence(NETWORK, true);
      chain().mine();
      simulator.silence(NETWORK, false);
      chain().mine();
      await pollUntil(() => client.blocks.length > 0);
      expect(client.blocks).toEqual([at(chain().height())]);
      expect(simulator.connections(NETWORK)).toBe(1);
      expect(simulator.connections('Base')).toBe(0);
      simulator.cut(NETWORK);
      await pollUntil(client.hasEnded);
    });

    it('takes nothing but newHeads of its networks', async () => {
      for (const request of [
        { id: 2, method: 'eth_subscribe', params: ['logs'] },
        { id: 2, method: 'eth_chainId' },
      ]) {
        const { answers, socket } = await connect(NETWORK, request);
        expect(answers).toEqual([{ jsonrpc: '2.0', id: 2, error: { code: -32601, message: expect.any(String) } }]);
        socket.close();
      }
      for (const [path, first] of [
        ['Bitcoin', {}],
        [NETWORK, 'no JSON'],
        [NETWORK, 'x'.repeat(300)],
        [NETWORK, 'x'.repeat(70_000)],
      ] as const) {
        expect(await connect(path, first)).toMatchObject({ answers: [] });
      }
      await pollUntil(() => simulator.connections(NETWORK) === 0);
    });

    it('follows the clock while somebody listens', async () => {
      const live = await startSimulator({ manual: false });
      const { blockMs } = PROFILES.Arbitrum;
      try {
        const told: number[] = [];
        const running = live.simulator.chain('Arbitrum');
        const before = running.height();
        const end = running.onBlock(({ height }) => told.push(height));
        await pollUntil(() => told.length >= 2);
        expect(told[0]).toBeGreaterThan(before);
        expect(told[1]).toBe(told[0] + 1);
        end();
        const count = told.length;
        await observe(2 * blockMs);
        expect(told).toHaveLength(count);
      } finally {
        await live.simulator.close();
      }
    });
  });

  it('breaks a request on the order of a test', async () => {
    simulator.failNext(NETWORK, 'noAnswer');
    simulator.failNext(NETWORK, { status: 502 });
    await expect(provider.chainId()).rejects.toThrow('no answer');
    await expect(provider.chainId()).rejects.toThrow('status 502');
    expect(await provider.chainId()).toBe(900_000_001n);
  });
});

describe('the storage of the EVM simulator', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'evm-simulator-'));
  });

  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('keeps its chains over a restart, so a restart is no reorg', async () => {
    const storage = join(directory, 'chains.json');
    // The clock of a hosted simulator.
    let now = Date.UTC(2026, 5, 1);
    const options = { storage, manual: false, now: () => now };
    const first = await startSimulator(options);
    const rpc = first.provider(NETWORK);
    const raw = ALICE.sign(NETWORK, { to: recipientOf('00abcd'), value: 1n });
    const waiting = ALICE.sign(NETWORK, { to: recipientOf('c0de01'), nonce: 1 });
    await rpc.broadcast(raw);
    await rpc.broadcast(waiting);
    now += 60_000;
    first.simulator.chain(NETWORK).reorg(2);
    const receipt = await rpc.receipt(decodeTransaction(raw).hash);
    const head = await rpc.block('latest');
    await first.simulator.close();

    const second = await startSimulator(options);
    try {
      const again = second.provider(NETWORK);
      expect(receipt).toMatchObject({ success: true });
      expect(await again.receipt(receipt.hash)).toEqual(receipt);
      expect(await again.block('latest')).toEqual(head);
      expect(await again.transaction(decodeTransaction(waiting).hash)).toMatchObject({ height: null });
      expect(JSON.parse(await readFile(storage, 'utf8'))).toHaveProperty('Base');
    } finally {
      await second.simulator.close();
    }
  });

  it('keeps what its clock did before it tells of it, so a restart without a request is no reorg', async () => {
    const storage = join(directory, 'chains.json');
    const { blockMs } = PROFILES.Arbitrum;
    // Right after a block, so the clock moves within a test only where this one says so.
    let now = Date.UTC(2026, 5, 1);
    const options = { storage, manual: false, now: () => now };
    const first = await startSimulator(options);
    const raw = ALICE.sign('Arbitrum', { to: recipientOf('c0de05'), value: 1n });
    await first.provider('Arbitrum').broadcast(raw);
    const running = first.simulator.chain('Arbitrum');
    const minedAt = running.height() + 1;
    const told = new Map<number, Hex>();
    /** What is in the file at the moment a block is told. */
    const kept: string[] = [];
    const end = running.onBlock(({ height, hash }) => {
      told.set(height, hash);
      kept.push(readFileSync(storage, 'utf8'));
    });
    try {
      now += blockMs;
      await pollUntil(() => told.has(minedAt));
      const before = told.get(minedAt);
      // Two blocks later the payment leaves its block, by the clock alone.
      now += 2 * blockMs;
      await pollUntil(() => told.has(minedAt + 2));
      expect(told.get(minedAt)).not.toBe(before);
      expect(JSON.parse(kept[0]).Arbitrum.mined).toContainEqual(
        expect.objectContaining({ hash: decodeTransaction(raw).hash }),
      );
      expect(JSON.parse(kept.at(-1)).Arbitrum.reorgs).toEqual([{ from: minedAt, salt: 1 }]);
    } finally {
      end();
      await first.simulator.close();
    }
    const second = await startSimulator(options);
    try {
      for (const [height, hash] of told) {
        expect(second.simulator.chain('Arbitrum').block(height).hash).toBe(hash);
      }
    } finally {
      await second.simulator.close();
    }
  });

  it('records no request unless a test wants it, over HTTP or a subscription', async () => {
    for (const record of [false, true]) {
      const { simulator, origin, provider } = await startSimulator({ record });
      try {
        await provider(NETWORK).chainId();
        const socket = new WebSocket(`${origin.replace('http', 'ws')}/${NETWORK}`);
        let isAnswered = false;
        socket.addEventListener('message', () => (isAnswered = true));
        socket.addEventListener('open', () =>
          socket.send(JSON.stringify({ id: 1, method: 'eth_subscribe', params: ['newHeads'] })),
        );
        await pollUntil(() => isAnswered);
        expect(simulator.requests.map(({ method }) => method)).toEqual(record ? ['eth_chainId', 'eth_subscribe'] : []);
        socket.close();
      } finally {
        await simulator.close();
      }
    }
    // As the container starts it.
    const hosted = new EvmSimulator({ storage: join(directory, 'hosted.json') });
    const port = await hosted.listen(0, '127.0.0.1');
    try {
      const body = JSON.stringify({ id: 1, method: 'eth_chainId', params: [] });
      expect((await fetch(`http://127.0.0.1:${port}/${NETWORK}`, { method: 'POST', body })).status).toBe(200);
      expect(hosted.requests).toEqual([]);
    } finally {
      await hosted.close();
    }
  });

  it('refuses a broken file instead of starting another chain', async () => {
    const storage = join(directory, 'chains.json');
    await writeFile(storage, '{');
    expect(() => new EvmSimulator({ storage })).toThrow();
  });
});
