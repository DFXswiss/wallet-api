/**
 * The published drafts the Waystone experiment follows, pinned by commit (docs/waystone-rules.md, "Sources"). Drafts
 * only: none of them is active Bitcoin consensus on any network.
 */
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
 * The rules generation of this service (docs/waystone-rules.md, "Generations"): 1 the demo keys, 2 the triple key of the
 * first chain, 3 the drafts above on a chain of its own ("DFX test network v3"). It is `waystone_rules_version` of the
 * node, `rulesVersion` of the live path and `rules_version` of the rows.
 */
export const WAYSTONE_RULES_VERSION = 3;

/** The generation of every row of the first chain, also of the demo keys of generation 1 that shared it. */
export const WAYSTONE_EARLIER_RULES_VERSION = 2;

/** The genesis block of the chain of generation 3. The first chain had the standard regtest genesis block. */
export const WAYSTONE_GENESIS_HASH = '4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a';
