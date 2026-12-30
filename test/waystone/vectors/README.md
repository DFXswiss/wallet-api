# BIP-360 reference vectors

The test vectors of BIP-360 (P2MR) 0.13.0, copied unchanged from the bitcoin/bips repository at commit
`01b72c1d9261c9c8fef2708387824180c217ee4f`, directory `bip-0360/ref-impl/common/tests/data/`. They are offline
fixtures of the Waystone regtest experiment (README.md of this repository, "Waystone regtest experiment");
`test/waystone/p2mr-vectors.spec.ts` checks the SHA-256 of each file before it uses it.

| File                         | Source                                                                                                                                         | SHA-256                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `p2mr_construction.json`     | <https://github.com/bitcoin/bips/blob/01b72c1d9261c9c8fef2708387824180c217ee4f/bip-0360/ref-impl/common/tests/data/p2mr_construction.json>     | `6d14251b5812b8c1c990f473db8014aeda892bbbd7fa91659fab116e0e05cdf5` |
| `p2mr_pqc_construction.json` | <https://github.com/bitcoin/bips/blob/01b72c1d9261c9c8fef2708387824180c217ee4f/bip-0360/ref-impl/common/tests/data/p2mr_pqc_construction.json> | `a576c784a52dcd0cf93437c2783dffd34a622cff2c4dfbc61d319eeccc16f758` |
| `p2mr_spending.json`         | <https://github.com/bitcoin/bips/blob/01b72c1d9261c9c8fef2708387824180c217ee4f/bip-0360/ref-impl/common/tests/data/p2mr_spending.json>         | `99f1e3eaf672f1b19370503ac037edd191a54d95692a3aa67e0dc552794ed49e` |

They were fetched from `https://raw.githubusercontent.com/bitcoin/bips/<commit>/<path>`, checked against the hashes
above, and committed unchanged. A new version of BIP-360 comes as new files beside these, with their own source line.
