# Vectors of the Waystone experiment

Offline fixtures of the Waystone regtest experiment (README.md of this repository, "Waystone regtest experiment"). The
rules are those of the standard on <https://waystone.info/standard/>. The commits below name where each file comes from.

## Copied unchanged

The tests check the SHA-256 of each file before they use it.

| File                               | Source                                                                                                                                     | SHA-256                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `secp521r1/test-vectors.csv`       | BitcoinWaystone/bips at `32ad551193791e36c4aad572d3f42951129798d9`, `bip-schnorr-secp521r1/test-vectors.csv`                               | `267485e0d764665fefdad9537921c5f97eefc82226266f02aa3417e874b0f2ae` |
| `secp521r1/point-test-vectors.csv` | BitcoinWaystone/bips at `32ad551193791e36c4aad572d3f42951129798d9`, `bip-schnorr-secp521r1/point-test-vectors.csv`                         | `dbaa44680b2885bdead66eca6523fb558846c9c3dc2f733807a969ba90b227be` |
| `p2mr_construction.json`           | bitcoin/bips at `01b72c1d9261c9c8fef2708387824180c217ee4f`, `bip-0360/ref-impl/common/tests/data/p2mr_construction.json` (BIP-360, 0.13.0) | `6d14251b5812b8c1c990f473db8014aeda892bbbd7fa91659fab116e0e05cdf5` |

The Waystone draft builds the output of a script tree as BIP-360 does, so the leaf hashes, roots, addresses and Merkle
paths of `p2mr_construction.json` hold for it; the first byte of the control blocks is the one difference.

## Written by `generate.py`

BIP 363, Wayscript and the Waystone draft publish no vectors. `generate.py` writes `shrincs.json` and `wayscript.json`
from the reference implementations of BIP 363 (`bip-0363/impl/shrincs.py`) and of the secp521r1 draft
(`bip-schnorr-secp521r1/reference.py`), unchanged and at the commits the standard names. The output, the transactions and the
signature message are written in it from the text of the two other drafts, without the code of this service. Every key
comes from a fixed label, so the files are the same on every run, and is worthless and public.

- `shrincs.json`: stateful signatures of unbalanced and balanced trees and one stateless signature.
- `wayscript.json`:
  - `spends`: spends of every hash type and every combination of the three schemes, with and without a Merkle path and
    annexes, each with its signature message and its hash;
  - `walletPayment` and `largestPayment`: signed payments of the live path with two and with eight inputs;
  - `syntheticSpend`: the answer of `POST /v1/wallet/waystone/regtest/prepare` for a triple key, with its signature.

They are written again with `python3 -I generate.py <reference.py> <shrincs.py> <this directory>`.
