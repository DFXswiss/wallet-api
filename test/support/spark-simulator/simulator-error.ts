/**
 * The codes of the Spark simulator (docs/sync-service.md, "Spark simulator: a test double only"). A simulator that
 * cannot serve fails with one of these; it never falls back to the SDK. They stay on the error (`code`) for the tests:
 * the sync service does not store them. It stores `sparkErrorCode` of the error (src/sync/spark/spark-wallets.ts), which
 * knows no simulator and reads only the message; no code here may contain a word it reads as another failure
 * (`insufficient`, `below the minimum`, `expired`, `invalid`, `unsupported`, `parse`), so each is stored as `unknown`.
 */
export const SIMULATOR_ERRORS = {
  /** Its storage cannot be read or written (the database or directory of `SPARK_STORAGE` is unreachable). */
  unavailable: 'simulator-unavailable',
  /** Its stored state is no ledger of this simulator (a foreign or damaged document). */
  stateDamaged: 'simulator-state-damaged',
  /** The device's answer to the simulated operator login does not verify with the session's identity key. */
  loginRefused: 'simulator-login-refused',
  /** A signed package that the simulator did not build, built for another wallet, or published before. */
  packageUnknown: 'simulator-package-unknown',
  /** A signature that has not the shape of the device's signed transfer. */
  signatureMalformed: 'simulator-signature-malformed',
  /** A call after `disconnect`. */
  closed: 'simulator-closed',
} as const;

export type SimulatorErrorCode = (typeof SIMULATOR_ERRORS)[keyof typeof SIMULATOR_ERRORS];

export class SparkSimulatorError extends Error {
  constructor(readonly code: SimulatorErrorCode) {
    super(`spark simulator: ${code}`);
  }
}
