/**
 * A device session not seen for this long is not live: the endpoints report it as not live, and the sync service closes
 * its SDK instance. One value for both sides, so they never disagree about a session.
 */
export const SPARK_SESSION_LIVE_SECONDS = 60;

/**
 * The first line of the identity proof the device signs (docs/spark-spike.md, section 9). Shared with the sync service:
 * its proxy signer never forwards a `signMessage` that starts with it, so no sign request can ask the device for a
 * proof; the device signs one only in its own flow, for a challenge it fetched for its own account.
 */
export const SPARK_IDENTITY_PROOF_TITLE = 'DFX wallet: prove Spark identity';
