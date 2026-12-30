import {
  ContractFunction,
  ERC20_APPROVE,
  UNLIMITED_AMOUNT,
  decodeCall,
  decodeValues,
  encodeCall,
  exactApproval,
  normalizeAddress,
  selectorOf,
} from '../../src/deuro-frankencoin/calldata';

const TOKEN = '0x52908400098527886E0F7030069857D2E4169EE7';
const SPENDER = '0x1111111111111111111111111111111111111111';
const word = (hex: string) => hex.padStart(64, '0');
const APPROVE_1000 = `0x095ea7b3${word(SPENDER.slice(2))}${word('3e8')}`;

describe('calldata of a contract call', () => {
  // The published selectors of ERC-20.
  it.each<[ContractFunction, string]>([
    [ERC20_APPROVE, '0x095ea7b3'],
    [{ name: 'transfer', inputs: ['address', 'uint256'] }, '0xa9059cbb'],
    [{ name: 'balanceOf', inputs: ['address'] }, '0x70a08231'],
    [{ name: 'totalSupply', inputs: [] }, '0x18160ddd'],
  ])('knows the selector of %j', (fn, selector) => {
    expect(selectorOf(fn)).toBe(selector);
  });

  it('encodes each argument as one word and decodes it again', () => {
    expect(encodeCall(ERC20_APPROVE, [SPENDER, 1000n])).toBe(APPROVE_1000);
    expect(decodeCall(ERC20_APPROVE, APPROVE_1000)).toEqual([SPENDER, 1000n]);
    expect(encodeCall({ name: 'totalSupply', inputs: [] }, [])).toBe('0x18160ddd');
    expect(decodeCall({ name: 'totalSupply', inputs: [] }, '0x18160ddd')).toEqual([]);
  });

  it('reads an address and hex in any case and answers lower case', () => {
    const data = encodeCall(ERC20_APPROVE, [TOKEN, 171n]);
    expect(data).toBe(`0x095ea7b3${word(TOKEN.slice(2).toLowerCase())}${word('ab')}`);
    expect(decodeCall(ERC20_APPROVE, `0x${data.slice(2).toUpperCase()}`)).toEqual([TOKEN.toLowerCase(), 171n]);
  });

  it('takes the whole range of an integer type and nothing beyond', () => {
    const fn: ContractFunction = { name: 'f', inputs: ['uint192'] };
    const max = (1n << 192n) - 1n;
    expect(decodeCall(fn, encodeCall(fn, [max]))).toEqual([max]);
    expect(decodeCall(fn, encodeCall(fn, [0n]))).toEqual([0n]);
    expect(() => encodeCall(fn, [max + 1n])).toThrow('Out of range for uint192');
    expect(() => encodeCall(fn, [-1n])).toThrow('Out of range for uint192');
    expect(() => decodeValues(['uint192'], `0x${word((max + 1n).toString(16))}`)).toThrow('Out of range for uint192');
  });

  it.each(['uint7', 'uint0', 'uint264', 'uint08', 'bytes32', 'uint256[]'])('refuses the type %s', (type) => {
    expect(() => encodeCall({ name: 'f', inputs: [type as 'uint8'] }, [1n])).toThrow(`Unsupported ABI type ${type}`);
  });

  it('takes true and false as 1 and 0 and nothing else', () => {
    const fn: ContractFunction = { name: 'save', inputs: ['uint192', 'bool'] };
    expect(encodeCall(fn, [1n, true])).toBe(`0xa776f78c${word('1')}${word('1')}`);
    expect(decodeValues(['bool', 'bool'], `0x${word('1')}${word('0')}`)).toEqual([true, false]);
    expect(() => decodeValues(['bool'], `0x${word('2')}`)).toThrow('Out of range for bool');
    expect(() => encodeCall(fn, [1n, 1n])).toThrow('A bool must be true or false');
  });

  it('refuses a value of the wrong kind or number', () => {
    expect(() => encodeCall(ERC20_APPROVE, [1n, 1n])).toThrow('An address must be a string');
    expect(() => encodeCall(ERC20_APPROVE, [SPENDER, '1'])).toThrow('Out of range for uint256');
    expect(() => encodeCall(ERC20_APPROVE, [SPENDER])).toThrow('approve takes 2 arguments');
  });

  it.each([
    ['another function', APPROVE_1000.replace('095ea7b3', 'a9059cbb'), 'Not a call of approve'],
    ['no calldata', '0x', 'Not a call of approve'],
    ['a missing byte', APPROVE_1000.slice(0, -2), 'Unexpected length'],
    ['a trailing byte', `${APPROVE_1000}00`, 'Unexpected length'],
    ['a character that is no hex', `${APPROVE_1000.slice(0, -1)}g`, 'Unexpected length or character'],
    ['bytes before an address', APPROVE_1000.replace('095ea7b30', '095ea7b31'), 'Out of range for address'],
  ])('refuses to decode %s', (_case, data, message) => {
    expect(() => decodeCall(ERC20_APPROVE, data)).toThrow(message);
  });

  it.each(['', '0x', SPENDER.slice(2), `${SPENDER}1`, SPENDER.slice(0, -1), `0x${'g'.repeat(40)}`])(
    'refuses %p as an address',
    (address) => {
      expect(() => normalizeAddress(address)).toThrow('Not an EVM address');
    },
  );
});

describe('the approval before a call', () => {
  it('is of exactly the amount', () => {
    expect(exactApproval(TOKEN, SPENDER, 1000n)).toEqual({ to: TOKEN.toLowerCase(), data: APPROVE_1000 });
  });

  it.each([0n, -1n, UNLIMITED_AMOUNT])('is refused for %s', (amount) => {
    expect(() => exactApproval(TOKEN, SPENDER, amount)).toThrow('An approval must be of the exact amount needed');
  });
});
