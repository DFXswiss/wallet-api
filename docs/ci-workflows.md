| Workflow                                                                | main       | staging    | develop                  | Ø mm:ss |
| ----------------------------------------------------------------------- | ---------- | ---------- | ------------------------ | ------- |
| [Auto release PR](../.github/workflows/auto-release-pr.yaml)            | —          | push       | push                     | 00:12   |
| [Wallet API CI](../.github/workflows/wallet-api-ci.yml)                 | push       | push       | push + PR after Review 1 | 03:00   |
| [Release PR author](../.github/workflows/release-pr-author.yml)         | release PR | release PR | —                        | 00:03   |
| [Release source branch](../.github/workflows/release-source-branch.yml) | release PR | release PR | —                        | 00:03   |
| [Release PR status](../.github/workflows/release-pr-status.yml)         | —          | —          | schedule + CI run        | 00:11   |
| [Release gate main](../.github/workflows/release-gate-main.yml)         | release PR | —          | —                        | —       |
| [Ensure branches](../.github/workflows/ensure-branches.yml)             | push       | —          | —                        | 00:05   |
| [DEV deploy](../.github/workflows/wallet-api-dev.yml)                   | —          | —          | push                     | 01:11   |
| [STG deploy](../.github/workflows/wallet-api-stg.yml)                   | —          | push       | —                        | 00:46   |
| [PRD deploy](../.github/workflows/wallet-api-prd.yml)                   | push       | —          | —                        | 00:40   |
| [Breez LNURL image](../.github/workflows/breez-lnurl-image.yml)         | —          | —          | push                     | —       |
| [Cancel light](../.github/workflows/cancel-light-wallet-api-ci.yml)     | —          | —          | —                        | —       |
