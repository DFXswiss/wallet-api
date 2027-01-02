const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;
const BECH32_ADDRESS = /^[a-z]{1,83}1[02-9ac-hj-np-z]{6,}$/;

/**
 * The form in which two addresses are compared, by the rules of their chain: an EVM address in hex (`0x` and 40 hex
 * digits) without letter case, because its checksum is only the case of its letters; a bech32 or bech32m address
 * (Bitcoin `bc1…`, `tb1…`, `bcrt1…`, Spark) in lower case when it is all lower or all upper case, the two forms BIP-173
 * allows; every other address (base58, Monero, …) exactly as it is, because there the case is part of the address.
 */
export function addressKey(address: string): string {
  const trimmed = address.trim();
  if (EVM_ADDRESS.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const lower = trimmed.toLowerCase();
  if ((trimmed === lower || trimmed === trimmed.toUpperCase()) && BECH32_ADDRESS.test(lower)) {
    return lower;
  }
  return trimmed;
}
