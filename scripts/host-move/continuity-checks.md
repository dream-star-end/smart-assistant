# Migration continuity probes (M-24 / M-26 / M-28)

These are independent tests of the code that consumes restored state. They
**create new fixtures**, not a proof about an existing checkpoint. Never run
them against a source, a restored database, the shared site PG service or
any other persistent database. Do not start them from the admin HTTP handler.

## Isolation and prerequisites

Use the repository root, Node + tsx from the pinned checkout, an empty private
temporary directory, and a disposable Linux environment with **loopback only**.
Do not import service environments or credentials. No real providers, DNS
records, webhook subscriptions, SMTP or paid workers are required.

Inside that environment, create a **new PG16 cluster** as an unprivileged OS
user, with pgcrypto available, and create an empty database named
`openclaude_test`. Use a fixture-only role able to create databases and install
the migrations. Set `TEST_DATABASE_URL` explicitly to that temporary database.
The URL must have a literal loopback hostname and an `_test` database name;
for socket-only PG, use a URL-encoded private socket directory in the
`host` query parameter with the correct port. Independently confirm the
connected cluster's data directory, database and role before running tests.
A database name ending in `_test` by itself is **not** isolation.

The org and site payment helpers create, terminate connections to, and drop
their own fixed-name test databases. Studio and payment reset the public
schema, while sites and media create temporary schemas. Their setup hooks
load migrations; no preloaded business records are needed. The HTTP edge and
simulated worker listen on ephemeral loopback ports. Run the files serially.
Use the normal repository lock and respect a deployment hold.

## Focused run

Run **only inside the disposable environment above**:

```bash
export NODE_ENV=test REQUIRE_TEST_DB=1
: "${TEST_DATABASE_URL:?dedicated disposable PG16 required}"
bash scripts/test-mutex.sh commercial '
  node --import tsx --import ./scripts/lib/test-blocking-stdio.mjs \
    --test --test-concurrency=1 --test-timeout=180000 \
    --test-name-pattern="三级角色|管理员可改预算|外租户 ID|签后改流水|并发重放|0347 migration:|PG collaborators|in-progress waits beyond|an accepted submit with" \
    packages/commercial/src/__tests__/{orgRoleAndTenantIsolation,sitePayWebhookAndSweeper,studioOrchestrator,mediaGeneration}.integ.test.ts \
    packages/commercial/src/sites/__tests__/sitesRepoPg.integ.test.ts'
```

Check the TAP **names and assertions**, not just the exit status. Expect nine
selected tests. A filtered-out, cancelled or skipped selection is not evidence.

* **M-24, four tests.** SitesService and the loopback Edge verify a unique
  custom domain using synthetic TXT answers, preserve encrypted environment
  data across rename and recovery, and enforce collaborator permissions and
  single-use invite semantics. Studio retains the same execution ID over eight
  in-progress responses and settles once against a fake provider ledger. The
  media worker loses a submit response, then returns an ambiguous 404: the
  service keeps the job reconnecting without a second submission.
* **M-26, three tests.** Real signed synthetic credentials enter
  `dispatchOrgRoute` and `requireOrgRole`. Mutating a role invalidates the
  old privilege immediately. A foreign organization ID cannot widen reads,
  change a member's budget, remove a member or transfer ownership. Both
  organizations remain accessible to their own owners. Mail is forbidden;
  the rate limiter is a test double.
* **M-28, two site payment tests.** The site payment HTTP callback enters
  provider verification and the PostgreSQL freeze transaction. Tampered
  input, a different merchant and the wrong amount are rejected. Concurrent
  and subsequent callbacks for one synthetic order produce exactly one
  frozen earnings entry; reusing a provider transaction across orders fails.

## Additional platform checkout probes

Site receipts are **not** platform recharge receipts. For the latter, add a
new, private, disposable Redis inside the same environment. Set
`TEST_REDIS_URL` explicitly; teardown calls **FLUSHDB**. Never point this at
an existing Redis, even using a different database number.

```bash
export NODE_ENV=test REQUIRE_TEST_DB=1
: "${TEST_DATABASE_URL:?dedicated disposable PG16 required}"
: "${TEST_REDIS_URL:?disposable Redis required}"
bash scripts/test-mutex.sh commercial '
  node --import tsx --import ./scripts/lib/test-blocking-stdio.mjs \
    --test --test-concurrency=1 --test-timeout=180000 \
    --test-name-pattern="签名错:400|重复回调:200|微信单过期后|双保险：微信单" \
    packages/commercial/src/__tests__/payment.integ.test.ts'
```

Expect four selections: bad signature, duplicate paid callback, delayed
verified WeChat notification after mock reconciliation, and late fulfillment
of an expired order versus refusal of a canceled order. The test handler uses
a loopback server, generated test keys and provider doubles.

Keep the revision, selected names, results and cleanup evidence outside the
fixture. Tear down the disposable environment even on failure. No outcome
grants cutover. Actual restored tenant data and sessions, DNS/TLS and old
connections, external provider state, ledger reconciliation across a freeze,
and durable acknowledgement during a real cutover remain separate checks.
