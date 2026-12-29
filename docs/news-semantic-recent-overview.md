# Dormant unfiltered recent Word Map publication

The only new signed identity is
`https://feed.bittrees.org/semantic.json?view=map&window=72h`, with variant
`semantic-recent-overview` and audience `news:feed-semantic-recent-overview-reader`.
Use the original trusted Feed URL and first decoded parameter values. Only
unfiltered overview aliases map to the exact identity. Source, vocabulary,
term, evidence and cursor cases retain their existing handling. The
all-archive overview keeps its separate signed identity and fence.

The shared selector has no active runtime binding for recent scope. Edge
and origin must read the same durable enrollment decision before activation.
The pre-enrollment default is unmanaged. Once enrolled, an unknown decision
must fail closed and a withdrawn enrollment must remain protected across an
origin or publisher rollback. The `withheld` state denies redirects to the
legacy reader. Rolling back to a reader that lacks the enrollment barrier
requires fencing that origin first.

The compiler accepts at most 60,000 exact approved response bytes and a
single trusted source cut. Its receipt includes the source revision, exact
microsecond snapshot, artifact descriptor and validity deadline. The source
port must compute coverage, focus, rank, pair results, entry/exit timestamps
for the whole eligible cohort and outstanding approval/translation boundaries
inside the same authoritative read. Zero scheduled boundaries require an
explicit null. A matching count or body digest alone cannot extend a lease.
The earliest boundary across those inputs, day buckets and readiness limits
the lease. Round the deadline down. If it is not later than the sampled
millisecond, recompute at a later coherent snapshot. Focus inputs above the
fixture qualification cap stay unavailable. No runtime source adapter or
serving/mirror transport is part of this module.

The separate singleton fence matches the exact source generation and
approval identity before reading mirror bytes, and rechecks after the read.
Withdrawal, restored older source state, gaps and expiry cannot authorize a
body or conditional response. Feed still owns reader integration and the
origin fence. These fixtures do not qualify an ingress, publisher or storage
provider.

The existing periodic processing sample can include validated semantic stage
counts from its existing worker-state read. Its collection receipt already
carries collection counts. These counts do not measure published responses
or ranked-pair readback. The Acer health receipt does not read worker state,
so a future approved local receipt handoff is still required for hourly Acer
monitoring. No new polling or provider binding is installed.

## Source and custody qualification

The dormant publisher now reads the existing coverage and ranking queries
for both scopes through one repeatable-read, read-only transaction. It
requires a current source-owned approval marker on that same connection
and the exact ready index row. Membership bounds use the same current
approval/translation filters as ranking. Only the first incoming and
oldest active timestamps and bounded focus timestamps leave the query.
The publisher retains exact serialized rank bytes and binds each manifest
to the source/index cut and that scope's validity deadline.

Both mirrors must reserve and verify both artifacts and both manifests
before either gate advances. Each gate keeps its own monotonic operation
and source receipt. A failure during gate advance can leave a closed
pending gate. Reconcile only the identical publication operation.
Production needs source-owned atomic invalidation for semantic-index
revisions, approvals and translations, a current install receipt and
already-approved independent stores. The fixture approval adapter and
store ports are deliberately separate from application startup and cron.

The Acer health process cannot see the diagnostic fields just by relaying
its existing receipt. Its existing database result omits the producer
stage rows. The drafted processing sample carries them in its existing
application read, and a private handoff into the hourly health receipt
still needs verified source identity and freshness. No additional poll
or change to the health service is part of this publisher.
