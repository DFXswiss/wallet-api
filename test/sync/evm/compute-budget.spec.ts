import {
  ComputeBudget,
  PROOFS_PER_MINUTE,
  NONCES_AT_A_HEAD,
  NONCES_PER_SECOND,
  NoncesCap,
  ProofsCap,
  SENDS_PER_MINUTE,
  SendsCap,
  UNITS_PER_MINUTE,
  UNITS_PER_SECOND,
} from '../../../src/sync/evm/compute-budget';
import { EvmBudgetUsedUp } from '../../../src/sync/evm/evm-provider';
import { EVM_METHOD_COSTS } from '../../../src/sync/evm/evm-rpc-client';

const cost = (units: number, throughput = 0) => ({ units, throughput });

/** A budget on a clock of its own, which a wait moves on. */
function budgetAt(start = 1_000_000) {
  const clock = { now: start, waits: [] as number[] };
  const budget = new ComputeBudget(
    () => clock.now,
    async (ms) => {
      clock.waits.push(ms);
      clock.now += ms;
    },
  );
  return { budget, clock };
}

describe('the compute budget of the EVM provider', () => {
  it('uses at most the units of a minute per network, then refuses at once', async () => {
    const { budget, clock } = budgetAt();
    await budget.take('Ethereum', cost(UNITS_PER_MINUTE - 100), 'payment');
    clock.now += 59_999;
    await budget.take('Ethereum', cost(100), 'payment');
    await expect(budget.take('Ethereum', cost(1), 'payment')).rejects.toThrow(EvmBudgetUsedUp);
    await expect(budget.take('Ethereum', cost(1), 'payment')).rejects.toThrow('of the minute is used up');
    // Another network has a minute of its own.
    await budget.take('Base', cost(UNITS_PER_MINUTE), 'payment');
    // The window slides: the first units are free again a minute after they were taken, not the second ones.
    clock.now += 1;
    await budget.take('Ethereum', cost(UNITS_PER_MINUTE - 100), 'payment');
    await expect(budget.take('Ethereum', cost(1), 'payment')).rejects.toThrow('used up');
    expect(clock.waits).toEqual([]);
  });

  it('leaves room for what is more urgent', async () => {
    const { budget } = budgetAt();
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.5), 'history');
    await expect(budget.take('Polygon', cost(1), 'history')).rejects.toThrow('used up');
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.25), 'index');
    await expect(budget.take('Polygon', cost(1), 'index')).rejects.toThrow('used up');
    // Neither the histories nor the looks at the index keep a proof from going on.
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.05), 'proof');
    await expect(budget.take('Polygon', cost(1), 'proof')).rejects.toThrow('used up');
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.05), 'accounts');
    await expect(budget.take('Polygon', cost(1), 'accounts')).rejects.toThrow('used up');
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.1), 'head');
    await expect(budget.take('Polygon', cost(1), 'head')).rejects.toThrow('used up');
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.02), 'follow');
    await expect(budget.take('Polygon', cost(1), 'follow')).rejects.toThrow('used up');
    await budget.take('Polygon', cost(UNITS_PER_MINUTE * 0.03), 'payment');
    await expect(budget.take('Polygon', cost(1), 'payment')).rejects.toThrow('used up');
  });

  it('leaves room to follow payments, however many wait to be sent', async () => {
    const { budget, clock } = budgetAt();
    const cap = new SendsCap('Base', () => clock.now);
    const { units } = EVM_METHOD_COSTS.eth_sendRawTransaction;
    const send = () => budget.take('Base', cost(units), 'payment', () => cap.take());
    for (let count = 0; count < SENDS_PER_MINUTE; count += 1) {
      await send();
    }
    await expect(send()).rejects.toThrow(EvmBudgetUsedUp);
    await budget.take('Base', cost(UNITS_PER_MINUTE * 0.6), 'follow');
    clock.now += 60_000;
    await send();
  });

  it('leaves the balances their room, however far below the head the payments are', async () => {
    const { budget, clock } = budgetAt();
    const cap = new ProofsCap('Arbitrum', () => clock.now);
    const { units } = EVM_METHOD_COSTS.eth_call;
    const hop = () => budget.take('Arbitrum', cost(units), 'proof', () => cap.take());
    for (let count = 0; count < PROOFS_PER_MINUTE; count += 1) {
      await hop();
    }
    await expect(hop()).rejects.toThrow(EvmBudgetUsedUp);
    await budget.take('Arbitrum', cost(24_360), 'accounts');
    clock.now += 60_000;
    await hop();
  });

  it('reads the nonces of many payments at once, and goes on every second when they are more than that', async () => {
    const { budget, clock } = budgetAt();
    const cap = new NoncesCap('Arbitrum', () => clock.now);
    const { units } = EVM_METHOD_COSTS.eth_getTransactionCount;
    const read = () => budget.take('Arbitrum', cost(units), 'follow', () => cap.take());
    /** How many go through now. */
    const all = async () => {
      for (let count = 0; ; count += 1) {
        try {
          await read();
        } catch (error) {
          expect(error).toBeInstanceOf(EvmBudgetUsedUp);
          return count;
        }
      }
    };
    let total = await all();
    expect(total).toBe(NONCES_AT_A_HEAD);
    for (let second = 1; second < 60; second += 1) {
      clock.now += 1_000;
      const count = await all();
      expect(count).toBe(NONCES_PER_SECOND);
      total += count;
    }
    // The balances keep the rest of their share in such a minute.
    expect(total * units).toBeLessThanOrEqual(7_200);
    clock.now += 3_600_000;
    expect(await all()).toBe(NONCES_AT_A_HEAD);
  });

  it('never lets all networks together exceed the units of a second: the request waits', async () => {
    const { budget, clock } = budgetAt();
    const start = clock.now;
    await budget.take('Ethereum', cost(0, 700), 'payment');
    clock.now += 400;
    await budget.take('Base', cost(0, UNITS_PER_SECOND - 700), 'payment');
    // 500 more fit once the first 700 are a second old.
    await budget.take('Polygon', cost(0, 500), 'payment');
    expect(clock.now).toBe(start + 1_000);
    expect(clock.waits).toEqual([600]);
    // 600 of 1,200 units are for the history: it waits until what is in the window is below its share.
    await budget.take('Arbitrum', cost(0, 100), 'history');
    expect(clock.now).toBe(start + 1_400);
  });

  it('counts a request against the cap of its caller only once its wait is over, and takes nothing it refuses', async () => {
    const { budget, clock } = budgetAt();
    const start = clock.now;
    const charged: number[] = [];
    const charge = () => void charged.push(clock.now);
    await budget.take('Ethereum', cost(0, UNITS_PER_SECOND), 'payment');
    await budget.take('Ethereum', cost(1, 1), 'payment', charge);
    expect(charged).toEqual([start + 1_000]);
    const refuse = () => {
      throw new EvmBudgetUsedUp('the cap is reached');
    };
    await expect(budget.take('Ethereum', cost(UNITS_PER_MINUTE - 1, 1), 'payment', refuse)).rejects.toThrow('the cap');
    // All of it is still there. A request the budget refuses is not counted either.
    await budget.take('Ethereum', cost(UNITS_PER_MINUTE - 1, 1), 'payment', charge);
    await expect(budget.take('Ethereum', cost(1), 'payment', charge)).rejects.toThrow('of the minute is used up');
    expect(charged).toHaveLength(2);
  });

  it('keeps every second below the maximum under load', async () => {
    const { budget, clock } = budgetAt();
    const sent: number[] = [];
    for (let count = 0; count < 200; count += 1) {
      await budget.take(count % 2 ? 'Ethereum' : 'Base', cost(26, 26), 'payment');
      sent.push(clock.now);
      clock.now += 3;
    }
    for (const at of sent) {
      const inSecond = sent.filter((other) => other > at - 1_000 && other <= at).length;
      expect(inSecond * 26).toBeLessThanOrEqual(UNITS_PER_SECOND);
    }
    expect(clock.waits.length).toBeGreaterThan(0);
  });

  it('gives up a wait after five seconds, and at once for what never fits', async () => {
    const clock = { now: 0 };
    // Something else always takes the room first.
    const budget: ComputeBudget = new ComputeBudget(
      () => clock.now,
      async (ms) => {
        clock.now += ms;
        await budget.take('Base', cost(0, UNITS_PER_SECOND), 'payment');
      },
    );
    await budget.take('Base', cost(0, UNITS_PER_SECOND), 'payment');
    await expect(budget.take('Ethereum', cost(0, 1), 'payment')).rejects.toThrow('of the second is used up');
    expect(clock.now).toBe(5_000);
    await expect(budgetAt().budget.take('Ethereum', cost(0, UNITS_PER_SECOND + 1), 'payment')).rejects.toThrow(
      'of the second is used up',
    );
  });

  it('asks a network nothing for a minute after a 429, and the others go on', async () => {
    const { budget, clock } = budgetAt();
    budget.block('Ethereum');
    await expect(budget.take('Ethereum', cost(1), 'payment')).rejects.toThrow('asked to wait');
    await budget.take('Base', cost(1), 'payment');
    clock.now += 59_999;
    await expect(budget.take('Ethereum', cost(1), 'payment')).rejects.toThrow('asked to wait');
    clock.now += 1;
    await budget.take('Ethereum', cost(1), 'payment');
  });

  it('waits on the real clock by default', async () => {
    const budget = new ComputeBudget();
    // Read before the first use: a second lies between the two uses, however slowly the test runs.
    const before = Date.now();
    await budget.take('Ethereum', cost(0, UNITS_PER_SECOND), 'payment');
    await budget.take('Ethereum', cost(0, 1), 'payment');
    expect(Date.now() - before).toBeGreaterThanOrEqual(1_000);
  });
});
