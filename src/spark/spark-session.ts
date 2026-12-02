/**
 * A device session not seen for this long is not live: the endpoints report it as not live, and the sync service closes
 * its SDK instance. One value for both sides, so they never disagree about a session.
 */
export const SPARK_SESSION_LIVE_SECONDS = 60;
