'use strict';

/*
 * The maximum response time of an endpoint, the only place of the code that knows the default. Each row of
 * docs/response-times.csv holds the maximum of its endpoint (`max_ms`, whole milliseconds) and the reason of one above
 * the default (`max_reason`). The rule: docs/response-time-rule.md.
 */

const DEFAULT_MAX_MS = 500;

const MAXIMUM = /^[1-9]\d{0,8}$/;

// The maximum in a cell. One nobody can read counts as the default here; the check is red for it (maximumProblem).
const maximumOf = (cell) => (MAXIMUM.test(cell) ? Number(cell) : DEFAULT_MAX_MS);

// What is wrong with the maximum of a row and its reason, or undefined.
function maximumProblem(max, reason = '') {
  if (!max) return 'max_ms is missing';
  if (!MAXIMUM.test(max)) return `max_ms is no positive whole number: ${max}`;
  if (reason.includes('"')) return 'max_reason holds a quote';
  if (Number(max) > DEFAULT_MAX_MS && !reason.trim())
    return `max_ms ${max} is above ${DEFAULT_MAX_MS} without a reason`;
  return undefined;
}

module.exports = { DEFAULT_MAX_MS, maximumOf, maximumProblem };
