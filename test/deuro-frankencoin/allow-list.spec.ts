import {
  ALLOWED_CALLS,
  AllowedCall,
  AllowedCallName,
  ConfirmedCall,
  checkCall,
  prepareCall,
} from '../../src/deuro-frankencoin/allow-list';
import { AbiValue, ContractFunction, UNLIMITED_FROM, encodeCall } from '../../src/deuro-frankencoin/calldata';
import { CALLS } from '../../src/deuro-frankencoin/contracts';

const SELF = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';

const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const FPS = '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2';
const WFPS = '0x5052D3Cc819f53116641e89b96Ff4cD1EE80B182';
const DEURO = '0xbA3f535bbCcCcA2A154b573Ca6c5A49BAAE0a3ea';
const SAVINGS_V2 = '0x073493d73258C4BEb6542e8dd3e1b2891C972303';
const SAVINGS_V3 = '0x760233b90e45d186A9A98E911B115F7F4B90d3D9';

const NAMES = Object.keys(ALLOWED_CALLS) as AllowedCallName[];
const APPROVALS = ['approveInvest', 'approveWrap', 'approveSave'] as const;
const CONFIRMED: ConfirmedCall = { self: SELF, amount: 7n, minimum: 5n };

const call = (to: string, fn: ContractFunction, values: AbiValue[]) => ({
  chainId: 1,
  to,
  value: 0n,
  data: encodeCall(fn, values),
});

describe('the allow list', () => {
  it('holds exactly these calls', () => {
    const entries = Object.entries(ALLOWED_CALLS).map(([name, entry]) => [
      name,
      [entry.address, entry.signature, entry.selector, entry.arguments],
    ]);
    expect(Object.fromEntries(entries)).toEqual({
      approveInvest: [ZCHF, 'approve(address,uint256)', '0x095ea7b3', [{ spender: FPS }, 'approvalAmount']],
      invest: [FPS, 'invest(uint256,uint256)', '0xd87aa643', ['amount', 'minimum']],
      redeem: [FPS, 'redeemExpected(address,uint256,uint256)', '0x0e89c370', ['self', 'amount', 'minimum']],
      approveWrap: [FPS, 'approve(address,uint256)', '0x095ea7b3', [{ spender: WFPS }, 'approvalAmount']],
      wrap: [WFPS, 'wrap(uint256)', '0xea598cb0', ['amount']],
      unwrap: [WFPS, 'unwrap(uint256)', '0xde0e9a3e', ['amount']],
      approveSave: [DEURO, 'approve(address,uint256)', '0x095ea7b3', [{ spender: SAVINGS_V3 }, 'approvalAmount']],
      save: [SAVINGS_V3, 'save(uint192)', '0xfd449c14', ['amount']],
      withdrawV3: [SAVINGS_V3, 'withdraw(address,uint192)', '0x1791dc5e', ['self', 'amount']],
      refresh: [SAVINGS_V3, 'refreshMyBalance()', '0x85bd12d1', []],
      claim: [SAVINGS_V3, 'claimInterest(address)', '0x88d742c2', ['self']],
      withdrawV2: [SAVINGS_V2, 'withdraw(address,uint192)', '0x1791dc5e', ['self', 'amount']],
    });
  });

  it('is plain data with a rule for every argument', () => {
    expect(JSON.parse(JSON.stringify(ALLOWED_CALLS))).toEqual(ALLOWED_CALLS);
    for (const entry of Object.values<AllowedCall>(ALLOWED_CALLS)) {
      expect(entry.chainId).toBe(1);
      expect(entry.arguments).toHaveLength(entry.inputs.length);
    }
  });
});

describe.each(NAMES)('the call %s', (name) => {
  const prepared = prepareCall(name, CONFIRMED);

  it('is for Ethereum, sends no native coins and passes its own check', () => {
    expect(prepared).toMatchObject({ chainId: 1, value: 0n });
    expect(() => checkCall(prepared, name, CONFIRMED)).not.toThrow();
    const upperCase = { ...prepared, to: `0x${prepared.to.slice(2).toUpperCase()}` };
    expect(() => checkCall(upperCase, name, CONFIRMED)).not.toThrow();
  });

  it('is refused on another chain, at another contract, with native coins or with further bytes', () => {
    expect(() => checkCall({ ...prepared, chainId: 137 }, name, CONFIRMED)).toThrow('another chain');
    expect(() => checkCall({ ...prepared, to: OTHER }, name, CONFIRMED)).toThrow('another contract');
    expect(() => checkCall({ ...prepared, value: 1n }, name, CONFIRMED)).toThrow('must not send native coins');
    expect(() => checkCall({ ...prepared, data: `${prepared.data}00` }, name, CONFIRMED)).toThrow('Unexpected length');
  });

  it('is refused as any other call', () => {
    for (const other of NAMES.filter((candidate) => candidate !== name)) {
      expect(() => checkCall(prepared, other, CONFIRMED)).toThrow();
    }
  });
});

describe('the check of a call', () => {
  it.each<[string, AllowedCallName, string, ContractFunction, AbiValue[]]>([
    ['a sale to another address', 'redeem', FPS, CALLS.redeemExpected, [OTHER, 7n, 5n]],
    ['a sale of another amount', 'redeem', FPS, CALLS.redeemExpected, [SELF, 8n, 5n]],
    ['a sale with a lower minimum', 'redeem', FPS, CALLS.redeemExpected, [SELF, 7n, 4n]],
    ['a purchase of another amount', 'invest', FPS, CALLS.invest, [8n, 5n]],
    ['a purchase with a lower minimum', 'invest', FPS, CALLS.invest, [7n, 1n]],
    ['a withdrawal to another address', 'withdrawV3', SAVINGS_V3, CALLS.withdraw, [OTHER, 7n]],
    ['interest for another address', 'claim', SAVINGS_V3, CALLS.claimInterest, [OTHER]],
    ['an approval for another spender', 'approveSave', DEURO, CALLS.approve, [OTHER, 7n]],
    ['an approval for the former savings contract', 'approveSave', DEURO, CALLS.approve, [SAVINGS_V2, 7n]],
    ['an approval above the amount of its call', 'approveSave', DEURO, CALLS.approve, [SAVINGS_V3, 8n]],
    ['an unlimited approval', 'approveWrap', FPS, CALLS.approve, [WFPS, UNLIMITED_FROM]],
  ])('refuses %s', (_case, name, to, fn, values) => {
    expect(() => checkCall(call(to, fn, values), name, CONFIRMED)).toThrow('is not the confirmed one');
  });

  it.each<[string, ContractFunction, AbiValue[]]>([
    [SAVINGS_V2, CALLS.save, [7n]],
    [SAVINGS_V2, CALLS.refreshMyBalance, []],
    [SAVINGS_V2, CALLS.claimInterest, [SELF]],
    [SAVINGS_V2, { name: 'adjust', inputs: ['uint192'] }, [7n]],
    [SAVINGS_V3, { name: 'adjust', inputs: ['uint192'] }, [7n]],
    [SAVINGS_V3, { name: 'save', inputs: ['address', 'uint192'] }, [SELF, 7n]],
    [SAVINGS_V3, { name: 'save', inputs: ['uint192', 'bool'] }, [7n, true]],
    [FPS, { name: 'redeem', inputs: ['address', 'uint256'] }, [SELF, 7n]],
    [WFPS, { name: 'unwrapAndSell', inputs: ['uint256'] }, [7n]],
    [WFPS, { name: 'depositFor', inputs: ['address', 'uint256'] }, [SELF, 7n]],
    [WFPS, { name: 'withdrawTo', inputs: ['address', 'uint256'] }, [SELF, 7n]],
    [WFPS, CALLS.approve, [FPS, 7n]],
    [OTHER, CALLS.approve, [SELF, 7n]],
  ])('passes no call of %s as any name: %j', (to, fn, values) => {
    for (const name of NAMES) {
      expect(() => checkCall(call(to, fn, values), name, CONFIRMED)).toThrow();
    }
  });
});

describe('the amounts of a call', () => {
  it.each(APPROVALS)('of %s end below what a token takes as unlimited', (name) => {
    const { to } = prepareCall(name, CONFIRMED);
    for (const amount of [UNLIMITED_FROM, 2n ** 256n - 1n]) {
      const confirmed = { self: SELF, amount };
      expect(() => prepareCall(name, confirmed)).toThrow('must not be unlimited');
      const [{ spender }] = ALLOWED_CALLS[name].arguments as unknown as [{ spender: string }];
      expect(() => checkCall(call(to, CALLS.approve, [spender, amount]), name, confirmed)).toThrow('unlimited');
    }
    expect(() => prepareCall(name, { self: SELF, amount: UNLIMITED_FROM - 1n })).not.toThrow();
  });

  it.each(NAMES.filter((name) => !['refresh', 'claim'].includes(name)))('of %s are above zero and named', (name) => {
    expect(() => prepareCall(name, { ...CONFIRMED, amount: 0n })).toThrow('must be above zero');
    expect(() => prepareCall(name, { self: SELF, minimum: 5n })).toThrow('must be above zero');
  });

  it.each(['invest', 'redeem'] as const)('of %s include a minimum above zero', (name) => {
    expect(() => prepareCall(name, { ...CONFIRMED, minimum: 0n })).toThrow('minimum must be above zero');
    expect(() => prepareCall(name, { self: SELF, amount: 7n })).toThrow('minimum must be above zero');
  });
});
