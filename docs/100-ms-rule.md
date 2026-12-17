# Every API call of app.dfx.swiss within 100 ms

This is the decision record of the rule in this repository. [CONTRIBUTING.md](../CONTRIBUTING.md) states it in its
section "Every API call within 100 ms", and every review checks it.

## The owner's words

> die 100 ms regel will ich auch für app.dfx.swiss

> Ich will keine RUnner Schwankungs ausreden, ich will eine top performante api

The rule is the one of agent.dfx.swiss, carried over as it is written there (DFXswiss/agent, rule E-87 and its
ADR-1191, "every API call answers within 100 ms"). DFXswiss/app holds the same rule for its pages
(`docs/100-ms-rule.md` there), and front-api holds it for the routes it answers itself (its README).

## Decision

### 1. The rule

No call of this service that app.dfx.swiss sends (`/v1/wallet/*` through front-api) may take longer than 100 ms, for
every single request of every route. One request over 100 ms breaks the rule. A median, a 95th or a 99th percentile is
only an aid for reports, never the bound. A database statement behind such a call that alone takes longer than 100 ms
breaks the rule, also when the call answers in time by chance. The sync service and the other jobs are no calls, but
they must not hold a connection, a lock or another resource a call needs so long that the call waits beyond the bound.

### 2. What is measured

The measure starts when the service has received the request line and the headers and ends when it has handed the last
byte of the answer to the transport. Everything in between counts: waiting for the event loop or a database
connection, receiving the body, the session check, every statement, every call to another system (a chain backend, a
price source, Spark) and sending the answer.

### 3. Rebuild, never exempt

Work that needs longer is rebuilt so that the call answers within the bound: an index or a better query, a figure the
sync service keeps up to date in the database, a result prepared in the background and stored, accept and return, or a
call to another system moved out of the request into a job whose result the request reads.

Not allowed: raising the bound for a route, a client or an environment; a list of exemptions that anyone other than the
owner fills; measuring something narrower than section 2; dropping data or cutting an answer below what the wallet
needs.

The live account events (`text/event-stream`) and a wait route hold their request on purpose: the opening of the
stream, the preparation of every event, and the answer of a wait route once the awaited event is there hold the bound;
the time the stream stays open or the route waits does not count. No other call is exempt, and only the owner adds one.

### 4. A violation is a product defect

A call or a statement over the bound is a product defect. It is repaired in a pull request of its own, with the
figures before and after, measured as section 2 says. It is never explained with the noise of a CI runner and never
answered with a higher bound: the calls are made fast enough to stay far under 100 ms on the runners the CI uses.

### 5. Enforcement

A timing test in the light CI checks fails when a single request of a covered call, or a statement behind it, takes
longer than 100 ms, measured as section 2 says.

## Measured

Measured 2026-12-17 on `develop` (b1b46a3) in the full-stack harness of DFXswiss/app, while a signed-in customer and a
staff member opened every page of the app: the app called only `GET /v1/wallet/config`, which answered in 6.1 to
6.7 ms in the browser through front-api. The calls of the passkey wallet need a passkey ceremony and were not measured;
production's figures were not measured either.
