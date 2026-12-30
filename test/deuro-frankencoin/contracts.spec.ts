import { ContractFunction, selectorOf } from '../../src/deuro-frankencoin/calldata';
import { CALLS, CONTRACTS, ETHEREUM_CHAIN_ID, EVENTS, VIEWS, topicOf } from '../../src/deuro-frankencoin/contracts';
import { keccak256 } from '../../src/ens/keccak';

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
