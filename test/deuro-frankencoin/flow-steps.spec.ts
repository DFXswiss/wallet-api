import { ContractCall, UNLIMITED_FROM, encodeCall } from '../../src/deuro-frankencoin/calldata';
import { CALLS, CONTRACTS } from '../../src/deuro-frankencoin/contracts';
import { EXCHANGE_ROUTES, ExchangeQuote, ExchangeRoute } from '../../src/deuro-frankencoin/exchange-quote';
import {
  EXCHANGE_STEPS,
  SavingsPosition,
  WITHDRAW_ALL,
  checkExchangeStep,
  checkSavingsStep,
  prepareExchangeStep,
  prepareSavingsStep,
  savingsSteps,
} from '../../src/deuro-frankencoin/flow-steps';
import { EXCHANGE_RISKS, RISKS, savingsRisks } from '../../src/deuro-frankencoin/risks';
import { SavingsAction, accruedInterest } from '../../src/deuro-frankencoin/savings';

const SELF = '0x1111111111111111111111111111111111111111';
const CONFIRMED = { self: SELF, amount: 7n };
const call = (contract: { address: string }, data: string): ContractCall => ({
  chainId: 1,
  to: contract.address.toLowerCase(),
  value: 0n,
  data,
});
const { zchf, fps, wfps, deuro, savingsV2, savingsV3 } = CONTRACTS;

const APPROVE_FPS = call(zchf, encodeCall(CALLS.approve, [fps.address, 7n]));
const APPROVE_WFPS = call(fps, encodeCall(CALLS.approve, [wfps.address, 7n]));
const APPROVE_SAVINGS = call(deuro, encodeCall(CALLS.approve, [savingsV3.address, 7n]));
const INVEST = call(fps, encodeCall(CALLS.invest, [7n, 5n]));
const REDEEM = call(fps, encodeCall(CALLS.redeemExpected, [SELF, 7n, 5n]));
const WRAP = call(wfps, encodeCall(CALLS.wrap, [7n]));
const UNWRAP = call(wfps, encodeCall(CALLS.unwrap, [7n]));
const SAVE = call(savingsV3, encodeCall(CALLS.save, [7n]));
const WITHDRAW_V2 = call(savingsV2, encodeCall(CALLS.withdraw, [SELF, 7n]));
const WITHDRAW_V3 = call(savingsV3, encodeCall(CALLS.withdraw, [SELF, 7n]));
const REFRESH = call(savingsV3, encodeCall(CALLS.refreshMyBalance, []));
const CLAIM = call(savingsV3, encodeCall(CALLS.claimInterest, [SELF]));

const confirmed = (route: ExchangeRoute, changes: Partial<ExchangeQuote> = {}) => ({
  self: SELF,
  quote: { route, amount: 7n, expected: 6n, minimum: 5n, fee: 0n, spotPrice: null, priceEffectPpm: 0, ...changes },
});

describe('the steps of an exchange', () => {
  it.each<[ExchangeRoute, unknown[]]>([
    [
      'zchfToFps',
      [
        ['approve', APPROVE_FPS],
        ['invest', INVEST],
      ],
    ],
    ['fpsToZchf', [['redeem', REDEEM]]],
    [
      'fpsToWfps',
      [
        ['approve', APPROVE_WFPS],
        ['wrap', WRAP],
      ],
    ],
    ['wfpsToFps', [['unwrap', UNWRAP]]],
    [
      'wfpsToZchf',
      [
        ['unwrap', UNWRAP],
        ['redeem', REDEEM],
      ],
    ],
  ])('of %s', (route, expected) => {
    const steps = EXCHANGE_STEPS[route].map(({ kind }) => [kind, prepareExchangeStep(kind, confirmed(route))]);
    expect(steps).toEqual(expected);
  });

  it.each(EXCHANGE_ROUTES)('of %s pass the check of the confirmed quote', (route) => {
    for (const { kind } of EXCHANGE_STEPS[route]) {
      const prepared = prepareExchangeStep(kind, confirmed(route));
      expect(() => checkExchangeStep(prepared, kind, confirmed(route))).not.toThrow();
    }
  });

  it.each([
    ['invest', 'zchfToFps'],
    ['redeem', 'fpsToZchf'],
    ['redeem', 'wfpsToZchf'],
  ] as const)('refuse %s of %s with another minimum or amount than the quote', (kind, route) => {
    // The minimum is still above zero, so only the quote can refuse it.
    const lowered = prepareExchangeStep(kind, confirmed(route, { minimum: 1n }));
    expect(() => checkExchangeStep(lowered, kind, confirmed(route))).toThrow('is not the confirmed one');
    const changed = prepareExchangeStep(kind, confirmed(route, { amount: 8n }));
    expect(() => checkExchangeStep(changed, kind, confirmed(route))).toThrow('is not the confirmed one');
  });

  it.each([
    ['zchfToFps', 'approve'],
    ['fpsToWfps', 'approve'],
    ['fpsToWfps', 'wrap'],
    ['wfpsToFps', 'unwrap'],
    ['wfpsToZchf', 'unwrap'],
  ] as const)('of %s refuse %s for another amount', (route, kind) => {
    const changed = prepareExchangeStep(kind, confirmed(route, { amount: 8n }));
    expect(() => checkExchangeStep(changed, kind, confirmed(route))).toThrow('is not the confirmed one');
  });

  it('refuse the call of another action', () => {
    expect(() => checkExchangeStep(REDEEM, 'invest', confirmed('zchfToFps'))).toThrow('Not a call of invest');
    expect(() => checkExchangeStep(WRAP, 'redeem', confirmed('fpsToZchf'))).toThrow('another contract');
    expect(() => checkExchangeStep(REDEEM, 'redeem', confirmed('wfpsToFps'))).toThrow('has no step redeem');
    expect(() => prepareExchangeStep('save', confirmed('zchfToFps'))).toThrow('has no step save');
  });

  it('are not prepared without a minimum above zero', () => {
    expect(() => prepareExchangeStep('invest', confirmed('zchfToFps', { minimum: 0n }))).toThrow('above zero');
    expect(() => prepareExchangeStep('redeem', confirmed('fpsToZchf', { minimum: 0n }))).toThrow('above zero');
  });

  it('approve no amount the token takes as unlimited', () => {
    const unlimited = confirmed('fpsToWfps', { amount: UNLIMITED_FROM });
    expect(() => prepareExchangeStep('approve', unlimited)).toThrow('must not be unlimited');
  });
});

describe('the steps of a savings action', () => {
  const v2: SavingsPosition = { version: 'v2', nonCompounding: false, accrued: 7n, claimable: 0n };
  const v3: SavingsPosition = { ...v2, version: 'v3' };
  const aside: SavingsPosition = { ...v3, nonCompounding: true };

  it.each<[string, SavingsAction, SavingsPosition, unknown[]]>([
    [
      'a deposit',
      'deposit',
      v3,
      [
        ['approve', APPROVE_SAVINGS],
        ['save', SAVE],
      ],
    ],
    ['a withdrawal', 'withdraw', v3, [['withdraw', WITHDRAW_V3]]],
    ['a withdrawal from the former contract', 'withdraw', v2, [['withdraw', WITHDRAW_V2]]],
    ['interest of the former contract', 'collect', v2, [['collect', WITHDRAW_V2]]],
    ['interest added to the savings', 'collect', v3, [['collect', WITHDRAW_V3]]],
    ['interest set aside', 'collect', aside, [['claim', CLAIM]]],
    ['interest set aside and settled', 'collect', { ...aside, accrued: 0n, claimable: 1n }, [['claim', CLAIM]]],
    [
      'interest set aside before the account changed its mode',
      'collect',
      { ...v3, claimable: 1n },
      [
        ['collect', WITHDRAW_V3],
        ['claim', CLAIM],
      ],
    ],
    ['reinvesting', 'reinvest', v3, [['refresh', REFRESH]]],
    ...(
      [
        ['reinvesting interest set aside', aside],
        ['reinvesting only interest set aside before the account changed its mode', { ...v3, accrued: 0n, claimable: 1n }],
        ['reinvesting it together with accrued interest', { ...v3, claimable: 1n }],
      ] as [string, SavingsPosition][]
    ).map(([name, position]): [string, SavingsAction, SavingsPosition, unknown[]] => [
      name,
      'reinvest',
      position,
      [
        ['claim', CLAIM],
        ['approve', APPROVE_SAVINGS],
        ['save', SAVE],
      ],
    ]),
  ])('for %s', (_case, action, position, expected) => {
    const steps = savingsSteps(action, position);
    expect(steps.map((step) => [step.kind, prepareSavingsStep(step, CONFIRMED, 7n)])).toEqual(expected);
    for (const step of steps) {
      expect(() => checkSavingsStep(prepareSavingsStep(step, CONFIRMED, 7n), step, CONFIRMED)).not.toThrow();
    }
  });

  it('save exactly what the claim paid, not what was shown before', () => {
    const [, approve, save] = savingsSteps('reinvest', { ...v3, claimable: 6n });
    const payout = { self: SELF, amount: 7n };
    expect(prepareSavingsStep(approve, payout)).toEqual(APPROVE_SAVINGS);
    expect(prepareSavingsStep(save, payout)).toEqual(SAVE);
    const shown = prepareSavingsStep(approve, { self: SELF, amount: 6n });
    expect(() => checkSavingsStep(shown, approve, payout)).toThrow('is not the confirmed one');
  });

  it('are none without interest', () => {
    const none = { accrued: 0n, claimable: 0n };
    expect(savingsSteps('collect', { ...v2, ...none })).toEqual([]);
    for (const position of [v3, aside]) {
      expect(savingsSteps('collect', { ...position, ...none })).toEqual([]);
      expect(savingsSteps('reinvest', { ...position, ...none })).toEqual([]);
    }
  });

  it.each<SavingsAction>(['deposit', 'reinvest'])('refuse a %s at the former contract', (action) => {
    expect(() => savingsSteps(action, v2)).toThrow(`The savings contract v2 has no ${action}`);
  });

  it('withdraw everything with the largest amount', () => {
    const [step] = savingsSteps('withdraw', v3);
    expect(prepareSavingsStep(step, { self: SELF, amount: WITHDRAW_ALL }).data).toBe(
      encodeCall(CALLS.withdraw, [SELF, 2n ** 192n - 1n]),
    );
  });

  it.each([v2, v3])('collect no more than the interest left when the equity falls after the quote: $version', (position) => {
    const account = { saved: 1000n * 10n ** 18n, ticks: 1n };
    const ticks = 1n + 70_000n * 31_536_000n;
    const quoted = accruedInterest(account, ticks, 100n * 10n ** 18n).interest;
    const [collect] = savingsSteps('collect', { ...position, accrued: quoted });
    const agreed = { self: SELF, amount: quoted };
    expect(prepareSavingsStep(collect, agreed, quoted).data).toBe(encodeCall(CALLS.withdraw, [SELF, quoted]));

    // More interest than confirmed changes nothing; less refuses the step.
    expect(prepareSavingsStep(collect, agreed, quoted + 1n).data).toBe(encodeCall(CALLS.withdraw, [SELF, quoted]));
    const left = accruedInterest(account, ticks, 30n * 10n ** 18n).interest;
    expect(left).toBeLessThan(quoted);
    expect(() => prepareSavingsStep(collect, agreed, left)).toThrow('less than the confirmed amount');
    expect(() => prepareSavingsStep(collect, agreed)).toThrow('less than the confirmed amount');
  });

  it('name the risk of a fixed withdrawal exactly where interest is withdrawn that way', () => {
    const risks = (action: SavingsAction, position: SavingsPosition) =>
      savingsRisks(action, savingsSteps(action, position));
    expect(risks('collect', v2)).toContain('fixedWithdrawal');
    expect(risks('collect', { ...v3, claimable: 1n })).toContain('fixedWithdrawal');
    expect(risks('collect', aside)).not.toContain('fixedWithdrawal');
    expect(risks('withdraw', v3)).not.toContain('fixedWithdrawal');
    expect(risks('reinvest', v3)).not.toContain('fixedWithdrawal');
  });
});

describe('the risks', () => {
  it('are named for every action, each only once', () => {
    const actions = ['deposit', 'withdraw', 'collect', 'reinvest'] as const;
    for (const risks of [...Object.values(EXCHANGE_RISKS), ...actions.map((action) => savingsRisks(action, []))]) {
      expect(risks.length).toBeGreaterThan(0);
      expect(new Set(risks).size).toBe(risks.length);
      expect(RISKS).toEqual(expect.arrayContaining([...risks]));
    }
  });

  it('name the holding time wherever the wallet receives FPS, and the fee wherever there is one', () => {
    const routesWith = (risk: (typeof RISKS)[number]) =>
      EXCHANGE_ROUTES.filter((route) => EXCHANGE_RISKS[route].includes(risk));
    expect(routesWith('holdingTime')).toEqual(['zchfToFps', 'wfpsToFps', 'wfpsToZchf']);
    expect(routesWith('exchangeFee')).toEqual(['zchfToFps', 'fpsToZchf', 'wfpsToZchf']);
  });
});
