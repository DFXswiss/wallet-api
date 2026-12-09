import { RECEIVE_ADDRESS_GAP } from '../../src/bitcoin/bitcoin-limits';
import { nextUnused, receiveState, receiveWindow } from '../../src/bitcoin/chain/receive-scan';

const addresses = Array.from({ length: 12 }, (_, index) => `address-${index}`);

describe('the receive scan', () => {
  it('finds the index after the last used address, also with gaps', () => {
    expect(nextUnused(addresses, new Set())).toBe(0);
    expect(nextUnused(addresses, new Set(['address-0', 'address-1']))).toBe(2);
    expect(nextUnused(addresses, new Set(['address-0', 'address-6']))).toBe(7);
    expect(nextUnused(addresses, new Set(['elsewhere']))).toBe(0);
  });

  it('watches the gap after the last used address, at least the gap, at most what was sent', () => {
    expect(RECEIVE_ADDRESS_GAP).toBe(5);
    expect(receiveWindow(50, 0)).toBe(5);
    expect(receiveWindow(50, 3)).toBe(8);
    expect(receiveWindow(50, 48)).toBe(50);
    expect(receiveWindow(3, 0)).toBe(3);
  });

  it('answers the receive address of the window, reused only when every address sent is used', () => {
    expect(receiveState(addresses, 5, new Set())).toEqual({
      receiveIndex: 0,
      receiveAddress: 'address-0',
      receiveAddressReused: false,
      windowComplete: true,
    });
    // A used address beyond the window does not count: the window decides.
    expect(receiveState(addresses, 5, new Set(['address-1', 'address-8']))).toMatchObject({ receiveIndex: 2 });
    expect(receiveState(addresses, 5, new Set(['address-4']))).toMatchObject({
      receiveIndex: 5,
      windowComplete: false,
    });
    expect(receiveState(addresses, 12, new Set(addresses))).toEqual({
      receiveIndex: 11,
      receiveAddress: 'address-11',
      receiveAddressReused: true,
      windowComplete: true,
    });
  });
});
