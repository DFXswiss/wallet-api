import { ALLOWED_CALLS, allowedCall } from '../../src/deuro-frankencoin/allow-list';
import {
  AbiValue,
  ContractFunction,
  UNLIMITED_AMOUNT,
  encodeCall,
  selectorOf,
} from '../../src/deuro-frankencoin/calldata';
import { CALLS, CONTRACTS, ETHEREUM_CHAIN_ID, EVENTS, VIEWS, topicOf } from '../../src/deuro-frankencoin/contracts';
import { keccak256 } from '../../src/ens/keccak';

const SELF = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';

const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const FPS = '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2';
const WFPS = '0x5052D3Cc819f53116641e89b96Ff4cD1EE80B182';
const DEURO = '0xbA3f535bbCcCcA2A154b573Ca6c5A49BAAE0a3ea';
const SAVINGS_V2 = '0x073493d73258C4BEb6542e8dd3e1b2891C972303';
const SAVINGS_V3 = '0x760233b90e45d186A9A98E911B115F7F4B90d3D9';

function checksum(address: string): string {
  const hex = address.slice(2).toLowerCase();
  const hash = keccak256(Buffer.from(hex, 'utf8')).toString('hex');
  return `0x${[...hex].map((digit, i) => (parseInt(hash[i], 16) >= 8 ? digit.toUpperCase() : digit)).join('')}`;
}

describe('the contract registry', () => {
  it('has the published addresses on Ethereum', () => {
    expect(ETHEREUM_CHAIN_ID).toBe(1);
    expect(Object.fromEntries(Object.entries(CONTRACTS).map(([name, { address }]) => [name, address]))).toEqual({
      zchf: ZCHF,
      fps: FPS,
      wfps: WFPS,
      deuro: DEURO,
      savingsV2: SAVINGS_V2,
      savingsV3: SAVINGS_V3,
    });
  });

  it.each(Object.entries(CONTRACTS))('has the checksum of %s and names its source', (_name, entry) => {
    expect(checksum(entry.address)).toBe(entry.address);
    expect(entry.source).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{7} \S+$/);
  });

  // Read from the bytecode of the deployed contracts.
  it.each<[ContractFunction, string]>([
    [CALLS.approve, '0x095ea7b3'],
    [CALLS.invest, '0xd87aa643'],
    [CALLS.redeemExpected, '0x0e89c370'],
    [CALLS.wrap, '0xea598cb0'],
    [CALLS.unwrap, '0xde0e9a3e'],
    [CALLS.save, '0xfd449c14'],
    [CALLS.withdraw, '0x1791dc5e'],
    [CALLS.refreshMyBalance, '0x85bd12d1'],
    [CALLS.claimInterest, '0x88d742c2'],
    [VIEWS.canRedeem, '0x151535b9'],
    [VIEWS.holdingDuration, '0xc9f72b67'],
    [VIEWS.price, '0xa035b1fe'],
    [VIEWS.equity, '0x91a0ac6a'],
  ])('has the deployed selector of %j', (fn, selector) => {
    expect(selectorOf(fn)).toBe(selector);
  });

  it.each([
    [EVENTS.trade, '0xd98fb7c2b7c7b545387da80b92c08bc5d2a4b922fb74851c3d27ee07ca897bdf'],
    [EVENTS.saved, '0xf195ce54b48d5147da31c1fc525c8828b8836088b505a329e5de2b35da6731e2'],
    [EVENTS.withdrawn, '0x47cf194f5e559cca0413017d38814a7843cc6f3052bc43c8085938774ae58151'],
    [EVENTS.interestCollectedV2, '0xed3bc1b58411ea8e764b3ef8fa6b654877bc1e796a5a1a2373dfc8f1c0e0ea48'],
    [EVENTS.interestCollectedV3, '0xff644be0d778ef4fcd23923a69e60a49a74abdde416ca21a85f444b9d9929529'],
    [EVENTS.interestClaimed, '0x050a77164c9681c5fd7677ea2acbb7128099ee18d3fc72643d25834fda50ecc6'],
    [EVENTS.rateProposed, '0x004964f2e48bd8a460fb41883098593956d335f36fdded4ca9cbac9252d72b2f'],
    [EVENTS.rateChanged, '0xd76dfbd4c35cffe2a846b6488bc677c511aa4337e1551f3a360427ac7a78de7b'],
  ])('has the topic of %s', (signature, topic) => {
    expect(topicOf(signature)).toBe(topic);
  });
});

describe('the allow list', () => {
  it('holds exactly these calls', () => {
    expect(ALLOWED_CALLS.map((call) => [call.address, call.signature, call.selector, call.arguments])).toEqual([
      [ZCHF, 'approve(address,uint256)', '0x095ea7b3', [{ spender: FPS }, 'exactApproval']],
      [FPS, 'invest(uint256,uint256)', '0xd87aa643', ['positive', 'positive']],
      [FPS, 'redeemExpected(address,uint256,uint256)', '0x0e89c370', ['self', 'positive', 'positive']],
      [FPS, 'approve(address,uint256)', '0x095ea7b3', [{ spender: WFPS }, 'exactApproval']],
      [WFPS, 'wrap(uint256)', '0xea598cb0', ['positive']],
      [WFPS, 'unwrap(uint256)', '0xde0e9a3e', ['positive']],
      [DEURO, 'approve(address,uint256)', '0x095ea7b3', [{ spender: SAVINGS_V3 }, 'exactApproval']],
      [SAVINGS_V3, 'save(uint192)', '0xfd449c14', ['positive']],
      [SAVINGS_V3, 'withdraw(address,uint192)', '0x1791dc5e', ['self', 'positive']],
      [SAVINGS_V3, 'refreshMyBalance()', '0x85bd12d1', []],
      [SAVINGS_V3, 'claimInterest(address)', '0x88d742c2', ['self']],
      [SAVINGS_V2, 'withdraw(address,uint192)', '0x1791dc5e', ['self', 'positive']],
    ]);
  });

  it('is plain data with a rule for every argument', () => {
    expect(JSON.parse(JSON.stringify(ALLOWED_CALLS))).toEqual(ALLOWED_CALLS);
    for (const call of ALLOWED_CALLS) {
      expect(call.chainId).toBe(1);
      expect(call.arguments).toHaveLength(call.inputs.length);
    }
  });

  const call = (to: string, fn: ContractFunction, values: AbiValue[]) => ({ to, data: encodeCall(fn, values) });

  it('returns an allowed call, whatever the case of its addresses', () => {
    const redeem = call(FPS.toLowerCase(), CALLS.redeemExpected, [SELF, 1n, 1n]);
    expect(allowedCall(redeem, SELF)).toBe(redeem);
    const max = call(SAVINGS_V2, CALLS.withdraw, [SELF, (1n << 192n) - 1n]);
    expect(allowedCall(max, SELF)).toBe(max);
  });

  it.each<[string, string, ContractFunction, AbiValue[]]>([
    ['a sale to another address', FPS, CALLS.redeemExpected, [OTHER, 1n, 1n]],
    ['a sale without a minimum', FPS, CALLS.redeemExpected, [SELF, 1n, 0n]],
    ['a purchase without a minimum', FPS, CALLS.invest, [1n, 0n]],
    ['a purchase of nothing', FPS, CALLS.invest, [0n, 1n]],
    ['a withdrawal to another address', SAVINGS_V3, CALLS.withdraw, [OTHER, 1n]],
    ['interest for another address', SAVINGS_V3, CALLS.claimInterest, [OTHER]],
    ['an approval for another spender', DEURO, CALLS.approve, [OTHER, 1n]],
    ['an approval for the former savings contract', DEURO, CALLS.approve, [SAVINGS_V2, 1n]],
    ['an unlimited approval', DEURO, CALLS.approve, [SAVINGS_V3, UNLIMITED_AMOUNT]],
    ['an approval of nothing', DEURO, CALLS.approve, [SAVINGS_V3, 0n]],
  ])('refuses %s', (_case, to, fn, values) => {
    expect(() => allowedCall(call(to, fn, values), SELF)).toThrow(`An argument of ${fn.name} is not allowed`);
  });

  it.each<[string, ContractFunction, AbiValue[]]>([
    [SAVINGS_V2, CALLS.save, [1n]],
    [SAVINGS_V2, CALLS.refreshMyBalance, []],
    [SAVINGS_V2, CALLS.claimInterest, [SELF]],
    [SAVINGS_V2, { name: 'adjust', inputs: ['uint192'] }, [1n]],
    [SAVINGS_V3, { name: 'adjust', inputs: ['uint192'] }, [1n]],
    [SAVINGS_V3, { name: 'save', inputs: ['address', 'uint192'] }, [SELF, 1n]],
    [SAVINGS_V3, { name: 'save', inputs: ['uint192', 'bool'] }, [1n, true]],
    [FPS, { name: 'redeem', inputs: ['address', 'uint256'] }, [SELF, 1n]],
    [WFPS, { name: 'unwrapAndSell', inputs: ['uint256'] }, [1n]],
    [WFPS, { name: 'depositFor', inputs: ['address', 'uint256'] }, [SELF, 1n]],
    [WFPS, { name: 'withdrawTo', inputs: ['address', 'uint256'] }, [SELF, 1n]],
    [WFPS, CALLS.approve, [FPS, 1n]],
    [OTHER, CALLS.approve, [SELF, 1n]],
  ])('has no call of %s: %j', (to, fn, values) => {
    expect(() => allowedCall(call(to, fn, values), SELF)).toThrow('This contract call is not on the allow list');
  });

  it('refuses calldata longer than its arguments', () => {
    const { to, data } = call(WFPS, CALLS.wrap, [1n]);
    expect(() => allowedCall({ to, data: `${data}00` }, SELF)).toThrow('Unexpected length');
  });
});
