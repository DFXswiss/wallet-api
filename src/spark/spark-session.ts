/**
 * A device session not seen for this long is not live: the endpoints report it as not live, and the sync service closes
 * its SDK instance. One value for both sides, so they never disagree about a session.
 */
export const SPARK_SESSION_LIVE_SECONDS = 60;

/**
 * The first line of the identity proof the device signs (docs/spark-spike.md, section 9). Shared with the sync service:
 * its proxy signer forwards a request that signs caller-chosen bytes with the identity key (`signMessage`,
 * `signAuthenticationChallenge`, and the `userStatement` of `prepareStaticDepositClaim`, `startStaticDepositRefund`
 * and `startWatchtowerExitRecovery`) only when those bytes are a `Uint8Array` or an array of integers 0 to 255 that
 * does not contain it anywhere (a `signMessage` it forwards in no case), and a Breez signer request that signs a digest only on a strict child derivation path
 * (a primitive string `[m/]<index>[']/...`, never the root, the identity key, and never another value), so no sign
 * request can ask the device for a proof; the device signs one only in its own flow, for a challenge it fetched for its
 * own account.
 */
export const SPARK_IDENTITY_PROOF_TITLE = 'DFX wallet: prove Spark identity';
