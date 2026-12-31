/**
 * The oldest contract state a quote and its minimum are computed from, and the age at which the job that stores the
 * state fails: five Ethereum blocks of 12 s and four runs of the head job, the bound the chain head has as well. The
 * trigger that announces the end of a longer gap holds the same bound (migration `1799553700000-DeuroFrankencoinState`).
 */
export const STATE_MAX_AGE_MS = 60_000;
