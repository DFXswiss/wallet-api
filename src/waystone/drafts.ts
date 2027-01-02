/**
 * Copies of values of the standard of the Waystone test network, which waystoneinfo/waystone.info alone defines
 * (https://waystone.info/standard/, `harness/sources.json` of that repository). This service follows it: on a difference
 * waystone.info is right. So are the sizes, versions, tags and limits in the other files of this folder and the
 * coinbase maturity: copies, no rule of this service. The commit they are taken from is named in
 * `test/waystone/standard/pin.json`, beside an unchanged copy of the file, with which `standard.spec.ts` compares them.
 * Nothing asks waystone.info at runtime.
 */

/** The drafts of the standard (`drafts` of `sources.json`). None of them is active Bitcoin consensus on any network. */
export const WAYSTONE_DRAFTS = {
  waystone: {
    repository: 'BitcoinWaystone/bips',
    commit: 'e656aaba7c9838165a531de302e754f3c4307cac',
    file: 'bip-waystone.md',
  },
  wayscript: {
    repository: 'BitcoinWaystone/bips',
    commit: '411ae09456b249a0410ce0a06d2600cd4137f228',
    file: 'bip-wayscript.md',
  },
  schnorrSecp521r1: {
    repository: 'BitcoinWaystone/bips',
    commit: '32ad551193791e36c4aad572d3f42951129798d9',
    file: 'bip-schnorr-secp521r1.md',
  },
  shrincs: {
    repository: 'bitcoin/bips',
    commit: '19e39029f73ff8a1b096ec67798d8d9675955406',
    file: 'bip-0363.md',
  },
} as const;

/**
 * The rules version of the standard (`rulesVersion`): `waystone_rules_version` of the node, `rulesVersion` of the live
 * path and `rules_version` of the rows (docs/waystone-rules.md, "Generations").
 */
export const WAYSTONE_RULES_VERSION = 3;

/** The genesis block of the chain of the standard (`chain.genesis.hash`). */
export const WAYSTONE_GENESIS_HASH = '4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a';

/** What a coinbase creates before the first halving (`chain.initialSubsidySats`), and the blocks between two halvings. */
export const WAYSTONE_INITIAL_SUBSIDY_SATS = 5_000_000_000;
export const WAYSTONE_HALVING_INTERVAL = 210_000;

/** The sats the coinbase of the block at `height` creates; 0 once the subsidy has halved to nothing. */
export function waystoneSubsidySats(height: number): number {
  return Math.floor(WAYSTONE_INITIAL_SUBSIDY_SATS / 2 ** Math.floor(height / WAYSTONE_HALVING_INTERVAL));
}
