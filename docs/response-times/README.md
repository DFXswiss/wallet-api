# Entries of `response-times.csv`

Every renewed row of [`response-times.csv`](../response-times.csv) is a line of one file here: `<time of the entry>-<mark>.csv`, without a header, with the columns `mark,measured_at,duration_ms,ignored_until,endpoint`.
Only `scripts/response-times/update.js` adds and removes them; nobody changes one by hand.
The list is the file with its entries, and the newest run of a row counts: `node scripts/response-times/update.js --show` prints it.
Why there is one file per entry says [ADR-3245 of DFXswiss/agent](https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/3245-two-branches-never-conflict-in-a-result-list.md).

## The maximum of an endpoint

The columns of [`response-times.csv`](../response-times.csv) are `endpoint,duration_ms,measured_at,ignored_until,max_ms,max_reason`, and every row has all six cells.
The last two hold the maximum response time of the endpoint and the reason of one above the default ([the rule](../response-time-rule.md)).
No entry holds them: a renewed row keeps both, and a new endpoint gets the default without a reason. The nightly measuring run gives the default also to a row whose two cells are both empty.
No script changes a maximum that is there. Whoever changes a maximum edits these two cells of the row in `response-times.csv` in a pull request, whose reviews judge the reason.
`max_ms` is a positive whole number of milliseconds. `max_reason` is plain English in one line without a comma and without a quote; a maximum up to the default needs none.
`node scripts/response-times/check.js` is red for a row without a maximum, for one above the default without a reason, and for one without exactly six cells.
It is also red when `response-times.csv` is missing, has not exactly these columns in its first line or has no line break at its end, whatever the entries say; in a pull request also when no endpoint is touched.
