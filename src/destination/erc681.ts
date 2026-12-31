/** The parts of a payment request of ERC-681, as they are written. */
export type Erc681Request = {
  /** The address, or the ENS name in its place, that the request is about. */
  target: string;
  /** Undefined when the request names no chain. */
  chainId?: bigint;
  /** The contract function it calls; undefined for a payment in the native coin. */
  functionName?: string;
  /** The native coin that is paid. */
  value?: string;
  /** The arguments of the function in their order, each named by its type. */
  arguments: { type: string; value: string }[];
};

const SCHEME = /^ethereum:/i;
const REQUEST = /^ethereum:(?:pay-)?([^@/?]+)(?:@(\d+))?(?:\/([^?]*))?(?:\?(.*))?$/i;
const NUMBER = /^\+?(\d*)(?:\.(\d+))?(?:e(\d*))?$/i;
/** The parameters of the transaction in ERC-681; every other one is an argument of the function, named by its type. */
const TRANSACTION_PARAMETERS = ['value', 'gas', 'gasLimit', 'gasPrice'];
const MAX_UINT256 = (1n << 256n) - 1n;
/** 2^256 has 78 digits, so a larger exponent never gives a number that fits. */
const MAX_EXPONENT = 78;

export function isErc681(text: string): boolean {
  return SCHEME.test(text);
}

/**
 * `ethereum:[pay-]<target>[@<chain id>][/<function>][?<parameters>]`; null for text that does not have this form, and for
 * a parameter of the transaction that is given twice: it says two things. Its gas is read past; the wallet sets its own.
 */
export function parseErc681(text: string): Erc681Request | null {
  const match = REQUEST.exec(text);
  if (!match) {
    return null;
  }
  const [, target, chainId, functionName, query] = match;
  const request: Erc681Request = {
    target,
    ...(chainId === undefined ? {} : { chainId: BigInt(chainId) }),
    ...(functionName === undefined ? {} : { functionName }),
    arguments: [],
  };
  const read = new Set<string>();
  for (const pair of (query ?? '').split('&').filter((text) => text !== '')) {
    const at = pair.indexOf('=');
    const name = at < 0 ? pair : pair.slice(0, at);
    let value: string;
    try {
      value = at < 0 ? '' : decodeURIComponent(pair.slice(at + 1));
    } catch {
      return null;
    }
    if (!TRANSACTION_PARAMETERS.includes(name)) {
      request.arguments.push({ type: name, value });
      continue;
    }
    if (read.has(name)) {
      return null;
    }
    read.add(name);
    if (name === 'value') {
      request.value = value;
    }
  }
  return request;
}

/**
 * A number of ERC-681, also with a fraction and an exponent (`2.014e18`), read digit by digit. Null for one that is not
 * a whole number of at most 256 bits.
 */
export function parseErc681Number(text: string): bigint | null {
  const match = NUMBER.exec(text);
  if (!match) {
    return null;
  }
  const [, whole, fraction = '', exponentText] = match;
  const digits = whole + fraction;
  const exponent = Number(exponentText || 0) - fraction.length;
  if (digits === '' || exponent > MAX_EXPONENT) {
    return null;
  }
  const number = BigInt(digits);
  const scale = 10n ** BigInt(Math.abs(exponent));
  if (exponent < 0 && number % scale !== 0n) {
    return null;
  }
  const value = exponent < 0 ? number / scale : number * scale;
  return value <= MAX_UINT256 ? value : null;
}
