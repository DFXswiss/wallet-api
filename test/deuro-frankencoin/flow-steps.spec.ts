import { encodeCall } from '../../src/deuro-frankencoin/calldata';
import { CALLS, CONTRACTS } from '../../src/deuro-frankencoin/contracts';
import { EXCHANGE_ROUTES, ExchangeRoute } from '../../src/deuro-frankencoin/exchange-quote';
import {
  EXCHANGE_STEPS,
  FlowStep,
  SavingsPosition,
  WITHDRAW_ALL,
  savingsSteps,
} from '../../src/deuro-frankencoin/flow-steps';
import { EXCHANGE_RISKS, RISKS, SAVINGS_RISKS } from '../../src/deuro-frankencoin/risks';
import { SavingsAction } from '../../src/deuro-frankencoin/savings';

const SELF = '0x1111111111111111111111111111111111111111';
const ARGS = { self: SELF, amount: 7n, minimum: 5n };
const to = (contract: { address: string }) => contract.address.toLowerCase();
const { zchf, fps, wfps, deuro, savingsV2, savingsV3 } = CONTRACTS;

const APPROVE_FPS = { to: to(zchf), data: encodeCall(CALLS.approve, [fps.address, 7n]) };
const APPROVE_WFPS = { to: to(fps), data: encodeCall(CALLS.approve, [wfps.address, 7n]) };
const APPROVE_SAVINGS = { to: to(deuro), data: encodeCall(CALLS.approve, [savingsV3.address, 7n]) };
const INVEST = { to: to(fps), data: encodeCall(CALLS.invest, [7n, 5n]) };
const REDEEM = { to: to(fps), data: encodeCall(CALLS.redeemExpected, [SELF, 7n, 5n]) };
const WRAP = { to: to(wfps), data: encodeCall(CALLS.wrap, [7n]) };
const UNWRAP = { to: to(wfps), data: encodeCall(CALLS.unwrap, [7n]) };
const SAVE = { to: to(savingsV3), data: encodeCall(CALLS.save, [7n]) };
const WITHDRAW_V2 = { to: to(savingsV2), data: encodeCall(CALLS.withdraw, [SELF, 7n]) };
const WITHDRAW_V3 = { to: to(savingsV3), data: encodeCall(CALLS.withdraw, [SELF, 7n]) };
const REFRESH = { to: to(savingsV3), data: encodeCall(CALLS.refreshMyBalance, []) };
const CLAIM = { to: to(savingsV3), data: encodeCall(CALLS.claimInterest, [SELF]) };

const prepared = (steps: readonly FlowStep[]) => steps.map((step) => [step.kind, step.prepare(ARGS)]);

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
    expect(prepared(EXCHANGE_STEPS[route])).toEqual(expected);
  });

  it.each([
    ['zchfToFps', 1],
    ['fpsToZchf', 0],
    ['wfpsToZchf', 1],
  ] as const)('of %s are not prepared without a minimum above zero', (route, index) => {
    const step = EXCHANGE_STEPS[route][index];
    expect(() => step.prepare({ self: SELF, amount: 7n, minimum: 0n })).toThrow('is not allowed');
    expect(() => step.prepare({ self: SELF, amount: 7n })).toThrow('Out of range');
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
    ['interest of the former contract', 'collect', v2, [['withdraw', WITHDRAW_V2]]],
    ['interest added to the savings', 'collect', v3, [['withdraw', WITHDRAW_V3]]],
    ['interest set aside', 'collect', aside, [['claim', CLAIM]]],
    ['interest set aside and settled', 'collect', { ...aside, accrued: 0n, claimable: 1n }, [['claim', CLAIM]]],
    [
      'interest set aside before the account changed its mode',
      'collect',
      { ...v3, claimable: 1n },
      [
        ['withdraw', WITHDRAW_V3],
        ['claim', CLAIM],
      ],
    ],
    ['reinvesting', 'reinvest', v3, [['refresh', REFRESH]]],
    [
      'reinvesting interest set aside',
      'reinvest',
      aside,
      [
        ['claim', CLAIM],
        ['approve', APPROVE_SAVINGS],
        ['save', SAVE],
      ],
    ],
  ])('for %s', (_case, action, position, expected) => {
    expect(prepared(savingsSteps(action, position))).toEqual(expected);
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
    expect(step.prepare({ self: SELF, amount: WITHDRAW_ALL }).data).toBe(
      encodeCall(CALLS.withdraw, [SELF, 2n ** 192n - 1n]),
    );
  });
});

describe('the risks', () => {
  it('are named for every action, each only once', () => {
    for (const risks of [...Object.values(EXCHANGE_RISKS), ...Object.values(SAVINGS_RISKS)]) {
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
