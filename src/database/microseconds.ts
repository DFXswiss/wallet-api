/**
 * SQL of a time in whole microseconds since 1970 as text: exact, and the same whatever the time zone of a connection. As
 * a number it stays exact until the year 2255.
 */
export const microsecondsOf = (time: string): string => `(extract(epoch FROM ${time}) * 1000000)::bigint::text`;
