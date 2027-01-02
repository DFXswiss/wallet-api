| Workflow                                                                | PR      | develop                     | staging        | main           |
| ----------------------------------------------------------------------- | ------- | --------------------------- | -------------- | -------------- |
| [Wallet API CI](../.github/workflows/wallet-api-ci.yml)                 | 3.9 min | 3.7 min                     | not measured   | not measured   |
| [Auto release PR](../.github/workflows/auto-release-pr.yaml)            | –       | not measured                | not measured   | –              |
| [Release PR status](../.github/workflows/release-pr-status.yml)         | –       | not measured                | –              | –              |
| [Release PR author](../.github/workflows/release-pr-author.yml)         | –       | –                           | not measured   | not measured   |
| [Release source branch](../.github/workflows/release-source-branch.yml) | –       | –                           | not measured   | not measured   |
| [Release gate main](../.github/workflows/release-gate-main.yml)         | –       | –                           | –              | not measured   |
| [Ensure branches](../.github/workflows/ensure-branches.yml)             | –       | –                           | –              | not measured   |
| [DEV deploy](../.github/workflows/wallet-api-dev.yml)                   | –       | (1.8 min)                   | –              | –              |
| [STG deploy](../.github/workflows/wallet-api-stg.yml)                   | –       | –                           | (not measured) | –              |
| [PRD deploy](../.github/workflows/wallet-api-prd.yml)                   | –       | –                           | –              | (not measured) |
| [Breez LNURL image](../.github/workflows/breez-lnurl-image.yml)         | –       | not measured (not measured) | –              | –              |
| Total                                                                   | 3.9 min | ≥ 3.7 min                   | not measured   | not measured   |

Starts nothing by itself: `cancel-light-wallet-api-ci.yml`.
