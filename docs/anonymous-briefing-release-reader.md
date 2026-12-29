# Anonymous Briefings release-reader pilot

Status: dormant source adapter, not an installed publisher or serving origin.
`NEWS_BRIEFING_RELEASE_READER_ENABLED` is absent by default. Only the exact value
`1` selects the pilot, and `briefingReleaseDependency()` deliberately returns
`undefined`. No URL, token, key, gateway, publisher, database migration or source
writer is configured by this change. Do not enable the flag alone.

## Route and rollback boundary

The only integration is the anonymous `/briefings/[shortId]` server page and its
metadata. With the flag absent, they call the existing `briefingVersion` and
appearance observer with the same arguments. Requests carrying either native
News session-cookie name remain outside the pilot and use the legacy path;
cookie presence is not authentication. Named/private papers, signed-in features,
`/briefings`, `/api/briefings` (including explicit Next), homepage, Wire, RSS,
other APIs and the live publisher are unchanged. This is not a site-wide Neon
cutover. The client component is unchanged; actual browser/hydration requests
and session handling still need qualification.

Rollback is flag absent plus the existing unmounted dependency. Reverting this
source commit restores the previous route import. There is no migration or
custody mutation to undo. Enabling without a dependency fails the request; it
never selects SQL as an availability fallback. The internal unavailable error
has a status field for adapters, but this page does not install an HTTP-503 error
handler: Next's failed-route behavior must be qualified before activation.

## Single dependency boundary

An eventual owner-reviewed implementation may supply only `ReleaseDependency`:

- A pinned Ed25519 public key (not a request-selected key).
- `current({shortId, nonce}, signal)`: a fresh signed authoritative decision for
  that exact alias. The source must resolve collisions and the exact currently
  permitted archived revision, current ownership, editorial approval, approved
  translated display and withdrawal/policy state. It must not infer permission
  from pin existence or this reader's cached manifest.
- `pinnedFile(cid, {releaseId, epoch}, {maximumBytes, signal})`: verified pinned
  bytes for the lease-authorized manifest/display only, with bounded streaming,
  no peer fetch, redirects, arbitrary CIDs or private staging access. Independent
  mirrors need the same current authority and separate verified custody.
- Optional `recordServed(compactReceipt, signal)`: a non-SQL source-owned journal
  for the server's actual observed response time. No document text is included.
  An absent/failed journal means timing coverage is unknown; it never invokes
  the legacy database observer or substitutes generation/pinning timestamps.

Every dependency operation has a one-second deadline with cancellation; a
non-cooperative dependency cannot prolong the awaited operation. A future adapter
must additionally enforce its underlying socket/stream and allocation bounds.
A complete read uses one manifest and one display file (each at most 60 KiB),
a current decision before/after bytes, and another confirmation at each metadata
or page use, even if React memoizes the read. No periodic polling is introduced.

## Immutable projection and mutable authority

The signed envelope is `{value, signature, keyId}`. Signature domains differ for
`news-current-permalink` and `news-permalink-release`; issuer is
`https://news.bittrees.org`, audience is `news:anonymous-briefing-reader`, key ID
is SHA-256 of SPKI DER. Canonical serialization sorts object keys. Exact schemas
reject unknown fields. Current observations bind a fresh nonce and alias, exact
manifest CID/digest, release UUID, epoch, policy digest, unique-match count and
issued/expiry times (at most two seconds). They are per-request observations,
not a permanent expiry attached to otherwise unchanged public content.

A signed manifest binds the original canonical briefing CID and item, exact
revision, publication ID, source/evidence revisions, English/public/approved
status, precise publication timestamp and the display file's CID/digest/length.
Only a separately approved public display projection is accepted; private source
text, drafts and arbitrary extra fields have no representation. English guards
and completeness checks are secondary checks, not semantic approval. The source
remains responsible for exact translation and review decisions.

The original canonical CID is preserved in the page URL and metadata. Display
and manifest files are independently verified against original bytes, using the
existing supported CIDv1/DAG-PB/SHA2-256 inline UnixFS file profile, not JSON
reserialization. Other CID profiles/multi-block files are unavailable in this
pilot. Signed projection claims alone do not prove genuine production custody
or public eligibility without the owner-controlled authority implementation.

No state can fall back to a Neon body when selected: wrong signer/audience/nonce,
expired/ambiguous/stale authority, policy/epoch change, missing/corrupt pin or
revision mismatch fails closed. Known withheld aliases return no item, noindex
metadata and the existing not-found path. A second confirmation detects a
withdrawal after a memoized metadata read. This does not claim a race-free live
withdrawal protocol: the authority/transport must implement documented fencing
at the serving boundary. A short lease or CDN TTL alone is insufficient.

## Qualification and activation holds

Focused tests compile the actual Next route and wrapper in memory, replacing
framework/request/component and source-transport boundaries. The real legacy
SQL timing observer remains in the graph: its database transport is banned for
enabled anonymous reads through full callback drain, with a working legacy SQL
positive control when disabled. Core tests cover signatures, revisions, source
and evidence identity, private/extra fields, incomplete/non-English output,
withdrawal, epoch changes, corruption and ignored cancellation. Framework stubs
do not establish real Next caching, HTTP status, hydration, browser, deployment,
concurrent source-writer correctness or live authority.

Before activation, separately review and prove all of:

1. Source-owned atomic approval/translation/withdrawal generation and alias
   resolution, on-demand current observations, serving-time fencing and outage
   behavior, including a long idle period without scheduled database activity.
2. A genuine News-only authenticated pinned reader/identity and exact approved
   CID attestation. Do not borrow NFTFactory or other applications' credentials,
   gateway routes or authorization. No public raw gateway/staging exposure.
3. Independent verified approved mirror custody and current revocation fencing.
   MyCloud's private verified recovery copy is not itself a public serving origin;
   Pi suitability/News isolation is unproven.
4. Exact real Next first paint, metadata, callback drain and intentional Next,
   cache/HTTP/withdrawal and native-session behavior in an isolated environment
   with no shared production database or credentials.
5. Source-owned appearance journal coverage and accounting; no synthetic timestamp
   is substituted for first observed served time.

No production key/authority/mirror is mounted, no live database/transport is
queried, no publisher is changed and no inference/fetch/pin/backfill is added.

## Draft-review deployment guard

`vercel.json` disables automatic Vercel deployments only for the exact pilot
branch `feat/anonymous-briefing-release-reader`. Other branches and the existing
crons are unchanged. This source guard allows code review without a Preview
deployment. It is not a production feature flag or evidence of Preview isolation.
No merge or manual deployment is authorized by this pilot.

## Pre-header status gate

The default-off anonymous permalink pilot also runs a Node proxy gate before Next
starts a loading stream. It validates the exact pinned projection and reconfirms
current authority: known withheld returns actual 404/no-store; missing authority,
invalid bytes or dependency loss returns actual 503/no-store with Retry-After.
Native-cookie, Feed-host and flag-off requests retain the existing paths. Client
headers are not accepted as approval. No SQL fallback or appearance write is used
by the gate. The page retains all of its own verification checks.

This adds three current-authority calls and a manifest/body read to the normal
metadata/page source envelope (seven current calls and two of each file without
adapter cache sharing). No cost reduction is claimed. A later source or runtime
failure after a successful gate can still occur during page rendering; the gate
does not install a cross-runtime serving lease or buffer the entire Next response.
Production activation still requires the serving-time withdrawal fence and real
browser/RSC race qualification. Do not equate passing cold/warm status cases with
that missing authority. No guard is enabled on the deployed site by this change.


## Unmounted final-response design spike

`lib/briefing-final-response.ts` is an explicit, default-disabled responder, not
an application route or replacement for the existing permalink. It verifies and
buffers the complete anonymous HTML representation, then reconfirms the exact
current release before constructing a non-streaming Response. Known withheld is
404; an authority change, missing replica or failed verification is retryable
503. Both are no-store and return no approved briefing bytes. HEAD has the same
status decision with no body. No source body SQL, timing callback or fallback is
used. The CI-only `/qualification/final/[shortId]` route exercises the real Next
HTTP adapter with synthetic data; it is never added to the application.

This alternative deliberately rejects RSC, router prefetch/state, component
Accept and native-session requests before release reads. It renders a static
public document, with canonical CID link, attribution, source, key points,
context and limitations; it omits the current Header, hydration, save/read
controls and interactive Next. Supporting those features or routing canonical
requests here requires a separate design and review. Stock streaming pages
still cannot change an already committed 200 into 503 after the preflight;
their late-race observations remain a release hold, not superseded proof.

The final confirmation is the linearization decision in the disposable fixture:
no asynchronous rendering or dependency work follows it. A genuine production
source must still implement serving-time fencing/current withdrawal authority;
this function does not atomically couple an external source transaction to a
network socket or recall bytes already delivered. No signature/lease or TTL
alone supplies that missing guarantee. Production identity, independent replica,
withdrawal fencing and interactive route parity remain unverified and unmounted.

## Dormant anonymous listing compiler

`readBriefingListingSnapshot` accepts a source-cut callback on the same
repeatable-read connection as the existing reader gates. The callback must
return a complete cut of affected item IDs, or explicitly request a complete
bootstrap. It must include newly eligible rows that share a publication
timestamp, the effects of translation or source changes, rows that disappeared,
and any closed and reopened approval. A source change advances the cut identity
even when the resulting display and its publication timestamp stay equal.
Wall-clock timestamps, a latest-row query, and a processing cursor alone are
insufficient.

The compiler builds the existing listing registry, eight-item pages, ordered
continuation directory, and exact approved step payloads. Pinned briefings use
the current Briefings alias and retain their original source URL. Eligible
unpinned briefings retain their current story path and null CID. It never uses a
mutable source body as an IPFS document. It preserves the exact PostgreSQL
microsecond plus item-ID sort key. A trusted publication renderer must provide
HTML, with RSC optional. The tests supply a synthetic renderer. A production
renderer, browser-compatible continuation handling, and global short-ID
uniqueness beyond the compiled cohort still need qualification.

The compiler tracks the last accepted cut and hashes each approved display once.
An unchanged result reuses the entire listing. An additive cut can keep one
previous view. Any replacement, withdrawal, policy change, or intervening loss
of authority retires old views. The runtime fence still verifies today's
authority before using any retained view. At most 128 changed IDs are admitted
per delta, with a complete bootstrap capped at 8,192 rows and 65,536 fetched
candidate rows. File size is capped at 60,000 bytes, and unique release bytes
at 32 MiB. Limits fail the whole candidate. A bootstrap query can still examine
more rows inside PostgreSQL than it returns. These limits do not establish that
a production bootstrap fits. The v1 page descriptor binds its edition and
snapshot. A changed edition rebuilds its bounded page descriptors and exact
navigation representations while reusing unchanged content-addressed steps.
Coalesce source changes into bounded publisher cuts. Per-item rebuilds of
full history should not be scheduled.

### Publication and withdrawal integration

The earliest application-owned mutation seams are:

- `reviewBriefingSemantics` locks the public item and current document, then
  writes the exact fingerprint decision and audit in one transaction.
- `reviewTranslation` locks and checks the exact translation result before its
  decision and audit. Translation settlement in `lib/translation.ts` can
  invalidate a prior result and also needs to map affected items.
- `saveStory` first installs the leased draft and `saveStoryCid` updates the
  pin and inserts its immutable version in their existing transactions.
- `storeItems` changes title, source evidence, metadata and archive selection
  in its own transaction. Public summary writers in `editor-worker.ts` and
  `publish.ts`, separate archive maintenance, and policy/source catalogue
  changes must be reconciled before relying on the journal. The private
  newspaper workflow in `reviewed-publication.ts` is a different authority.

No single current writer owns all these mutations. The live hook is dormant.
An activation needs a complete journal and a current-generation fence that
closes before eligibility changes are externally observable. Begin on the
existing independent fence before changing source visibility. Reconcile
unknown outcomes using current committed readback. Condition source install on
the exact source cut and prior installed generation in one transaction. Sign
the existing shared manifest domain and require private stage and exact byte
readback of its signed manifest and every required descriptor at both independent
stores. Reused CIDs remain in the readback plan. A private staging receipt
carries zero authority to serve. On rollback, a publisher restored behind the
independent fence cannot open a retired view.

Fixture tests use the published reader and its synthetic PostgreSQL approvals,
then separately exercise two private byte stores and the existing signed
observer, atomic fence and listing reader. These tests establish no production
mirror, approval journal, staging capability or serving contract.

## Source mutation journal and guarded install rehearsal

The journal adapter is dormant. Its journal and install DDL lives only in the disposable
PostgreSQL check and is absent from application migrations. A singleton row
serializes committed mutations and stores the last exact install. A bounded operation ledger prevents a later plan from reusing a historic install ID. An event
records a stable operation ID, a content-bound source revision, sorted affected
item IDs, a monotonic position, and a conservative closed-approval marker. The
reviewed caller derives the intent digest from its complete inputs, including
the original revision, lease or decision. The journal carries no source text.
A committed mutation, its position and its journal record share one transaction.
A repeated identical operation returns its receipt without applying the source
write again. Conflicting reuse fails. The rehearsal holds after 4,096 committed
events; a single cut reads at most 128 consecutive events and 128 distinct IDs.
Gaps, stale checkpoints and larger cuts fail closed. No compaction or retention
change is included.

Mutation requires an exact pending **withheld** plan from the same independent
store used by the shared fence. The source transaction binds the plan to the
incarnation, previously installed generation and source revision, mutation
operation and next revision. It writes the editorial mutation and marker
together. While that operation is pending, the independent fence cannot return
serving authority. The held install reconciles only after current PostgreSQL
readback confirms the same operation. Publication then uses a separate exact
pending plan for the installed source cut. A receipt from an older cut, a
different manifest or operation, or a restored older database cannot reopen the
fence. The eventual transport must supply the authenticated linearizable
pending-plan read. The fixture uses an independent in-memory compare-and-swap
store and a separate real PostgreSQL database for source state.

| Writer seam | Current qualification and remaining work |
|---|---|
| `briefing-semantic-review.ts` `reviewBriefingSemantics` | Disposable test uses the real fingerprint, row locks, decision and audit SQL on the journal transaction. The normal route still uses its existing transaction. A production caller must bind the full reviewed decision to the exact pending operation after site authorization. |
| `translation-review.ts` `reviewTranslation` | Disposable test runs the real translation fingerprint, result lock, decision and audit SQL. The trusted origin fixture supplies a reverse mapping for enrolled jobs. Existing diagnostics, review routes and legacy jobs have no production mapping. |
| `translation.ts` result settlement, lease defer/expiry and stale/failed disposition | The dormant adapters resolve the persisted origin and check source, payload and claim in the journal transaction. The fixture proves exact claim and expiry scopes, rollback, and exact reapproval. Legacy or held items without matching origin, idle scheduler turns, and `quality-review.ts` decision replacement still need production coverage. |
| `collect.ts` `storeItems` and direct item writes | The dormant adapter journals only the exact accepted public IDs from the existing upsert. It checks the entire planned set in the same transaction. An unexpected ID, private write or losing provider revision incorrectly included in the plan aborts successful siblings and queue resets. The candidate plans must come from the collector and reconcile safely when they disagree. Other item and lifecycle writers stay unmounted. |
| `story-documents.ts` `saveStory`, `saveStoryCid` | The dormant pin-receipt adapter uses the existing public approval and lease checks, binds the full CID and item, and journals the current-row update, immutable version and outcome atomically. The fixture covers stale leases and rollback. `saveStory`, actual Kubo pin work and maintenance/cleanup stay unmounted. |
| Archive/history operations on Acer or database maintenance | Unwired. Protect archived fallback and aliases during replacement, cleanup, restoration and cutover. No archive or cleanup scripts were run for this check. |
| `editor-worker.ts`, `publish.ts`, `coverage-store.ts` and source or display policy | The extractive summary SQL seam is qualified locally. The actual edition result and fallback publisher are unenrolled. Track any effect on approved display and ordering, including translation keys and future time boundaries. Policy version changes require new qualification; refresh must never renew an obsolete decision. |
| `reviewed-publication.ts` | Private newspaper authority. It is outside this anonymous listing journal. |

Real writer installation still needs full coverage, lock-order and latency
review, safe capacity/retention with restart reconciliation, and an independent
production fence and mirror. A conservative rewind keeps the independent gate
closed. If a restored source is behind a pending operation, reconcile the
current source and independent state before permitting any recovery write.

The candidate writer intents are size-bounded, stable and built before the
external pending-withheld plan. Each applies the original SQL through the
journal connection. The listing translation lookup covers one current
approved source projection, including the archived fallback when it is the
selected display. A worker result contains a key and lease, but no trusted item
ID. The dormant binding resolves an item from the immutable enqueue association
and verifies the exact current projection. Unknown or obsolete provenance fails
closed, including unrelated or historical-only cohorts. A production scheduler still needs a
source-owned identity and complete coverage of claims, approval changes, and
source/archival mutations. It must not infer ownership by scanning or accepting
provider payload text.

The production entry points still use their original transactions. No caller
mounts the journal, storage adapter, publisher or Kubo writer. The archive test
validates receipt SQL using a synthetic CID. It does not run cleanup, and a
reader withholding after evidence changes does not delete the archive row.

### Translation provenance and additional writer qualification

The dormant producer derives the translation key and exact input from the
current public reader projection. It uses the existing queue insertion SQL
and writes one key-to-item association in the same PostgreSQL transaction.
An existing queue row needs the same payload. The association has foreign keys
to both the queue key and public item, and cannot be rebound by a result
caller. Settlement resolves the key from that association, rechecks current
reader input and verifies the recorded public claim's lease, phase and exact
content revision. Legacy jobs without origin, a changed source, a corrupt
association or payload, and a mismatched claim are held. Nothing scans source
text to guess a historical key.

The candidate claim adapter plans exact keys and resolves their affected IDs
from the origin table. In the journal transaction, the expiry set is bounded
and checked against all eligible terminal expiries. The real scheduler still
chooses by the existing turn, ordering and lease query. A different winner,
an unexpected expiration or missing provenance rolls back the lease, expiry,
job ledger and turn together. Empty turns have no affected IDs and still
belong to the existing unmodified scheduler. Production routing needs complete
enrollment of all public translation producers, planning for idle and legacy
jobs, and lock order/operational review. The exact source preparation uses
PostgreSQL microseconds so a current item written in the same transaction is
eligible for mapping.

The draft adapter locks the public item and verifies its evidence revision and
exact generation claim before calling the existing draft writer. The summary
adapter checks the same source revision, verifies an exact excerpt, then calls
the SQL helper shared with the existing editor. The actual editor result also
enqueues translation through a separate pool path, and the fallback edition
publisher makes separate summary writes. Neither is enrolled. Catalogue
changes, direct evidence/ownership mutations, legacy diagnostics and
historical-only translation producers still need full inventory and review.

The saved Acer `archive-news.mjs` calls
`recovery_control.archive_news_timings` after existing matching backup proof.
The SQL deletes only aged, exact-fingerprint `processing_stages` timing rows.
The disposable check exercised that predicate and left the journal position
and source revision unchanged. It did not run the Acer job or change its
retention. Content-changing archive recovery remains an operator operation
behind the independent fence. An older restore cannot recreate a trusted
origin by inference or advance a newer independent serving generation.

No production writer is connected to these adapters.

### Exact selection and pending release recovery

The dormant compiler uses the PostgreSQL transaction's UTC microsecond
timestamp for eligibility, ordering and the source checkpoint. The exposed
snapshot keeps the existing millisecond ceiling. Crossing a stored eligibility
time can produce an incremental cut under the same journal revision, even when
the public timestamp stays the same. Each cut gets a distinct signed release
identity even when it reuses every prior view and content byte. A replacement
retires the preceding view. The planner also records the next known boundary and stops if the
crossed changes exceed its bound or translation provenance is missing.
No scheduled activity is added. Before binding a real source, qualify the
clock query with realistic indexes and historical data, and enroll all source
writers that can change membership or the next boundary.

The pending adapter stores the exact operation, source position and cutoff,
manifest and artifact together on the independent fence before installation.
A restart recovers that record and requires a fresh exact source check plus
complete byte readback at both custodians. A source receipt can prevent
replaying the install after a lost acknowledgment. It does not open the fence
by itself. The final compare-and-swap conditions atomically on the store
revision and the store's own half-open time window. A read at or after the
boundary is unavailable even with the previous artifact in cache. A window
that closes before the public millisecond activation cannot be installed.
Use the persisted exact operation ID throughout; a replacement restore must
first invalidate the independent revision and keep serving closed.

This requires a production store with fresh authoritative time and atomic
deadline-checked CAS, bounded clock skew between that store and PostgreSQL,
an authenticated source observation under the same policy and incarnation,
and verified genuinely independent readback. A disposable check does not
grant any of those bindings or approve serving a restored snapshot.

### Translation and edition enrollment

Legacy origin recovery accepts one authenticated original enqueue receipt
from a future reviewed archive adapter. The receipt must name the exact
public item, source revision, translation key, queued time and immutable
payload digest, and identify the claim used to link that historical job to
the current row. The persisted claim must agree with the exact key, lease
and payload. An absent, conflicting or stale receipt leaves the row held
from enrollment. Re-enqueueing an old key cannot confer provenance.
Enrollment records a digest only and does not change results or approve
translations. The current checked-in enqueue and claim paths do not retain
an independent original enqueue receipt. Synthetic archive evidence tests
the protocol. The dormant compiler also holds translated rows missing the
exact item/key association, even if they have an old editorial approval.
There is no production evidence adapter or backfill.

The candidate editor completion and publisher-excerpts fallback share the
existing SQL for the issue and terminal job. The journal binds the exact
attempt and source inputs, and one transaction writes summaries, compatible
translation queue rows and their origins, issue, terminal status and
journal receipt. Source edits, different attempt times and duplicate issues
abort the candidate write. Jobs with no compatible current briefing,
older unproven queue rows, generated fallback summaries, and an editor
dispatch without independently bound attempt identity stay outside the
candidate. Existing public controllers still use their original path.

The candidate empty translation turn calls the same scheduler with no
allowed expiries and no allowed claim, then stores a replay-safe receipt
with its exact previous and resulting turn. It touches neither listing
revision nor publication gate. An unexpected expiry or claim rolls back
the turn and any job change. The existing oldest-work turn remains in the
scheduler. The candidate stops at receipt capacity; production needs
a bounded retention and restore protocol and an enrolled scheduler owner.

| Callable writer | Candidate coverage and remaining enrollment |
| --- | --- |
| `api /jobs/collect`, `collect`, `storeItems` | Exact public upserts, evidence changes and briefing resets already have a dormant adapter. The subsequent pooled `withTranslations(recentPublicWork(...))` producer still needs routing. |
| `api /editor/claim`, `claimEditor`; `api /editor/result`, `saveEditorResult` | Completion and compatible enqueue have the candidate above. Dispatch still needs an authenticated attempt identity and a handoff to the fenced transaction. |
| `api /jobs/prepare`, `prepare`; `api /jobs/publish`, `publish` | Trusted publisher-excerpt finalization has the candidate above. The initial job claim, queued editor branch, model-generated fallback and edition publication remain outside it. |
| `withTranslations` from RSS, delivery/dispatch, edition API, brief/paper APIs and newspaper selection | These call the pooled enqueue helper. Each producer still needs to stop per-reader writes or issue an independently approved publisher command. Named/private paper data stays out of the public listing. |
| `api /editor/translation/claim`, `claimTranslation` | Nonempty claims and terminal expiry have a dormant affected-key adapter; exact no-work turns now have the receipt adapter. One owner must install and route both, plus separate non-listing translation jobs. |
| `api /editor/translation/result`, `saveTranslation`; `api /staff/translation-reviews`, `reviewTranslation` | Settlement and review SQL are exercised under the journal. Both require trusted key provenance and authenticated live handlers. Read-only translation status does not enroll or settle work. |
| Briefing worker claim, retry, draft/result and archive receipt; `saveStory`, `saveStoryCid` | Dormant draft and exact pin receipt adapters exist. Claim/retry are scheduler and lease writes; production needs coordinated routing and an independently verified pin, with no broadened publication. |
| Staff briefing-semantic review, evidence, catalogue and manual correction paths | Exact review SQL and extractive summary are qualified in fixtures. Source policy changes, diagnostics/manual repairs and direct owner/publisher-field changes still require explicit fenced routing. |
| Priority/tag maintenance, private curation, timing cleanup and archive/restore | Priority and claims can affect future work; tag/display mutations require enrollment. Owner-scoped curation stays outside public source. Timing-only cleanup has no content effect in the fixture. Actual archive import/restore requires fencing and verified reconciliation before replacing input. |

No handler, scheduler, historical import, production fence or offsite
mirror is activated by these additions.

### Read-only translation projection and producer

The dormant bare News RSS and anonymous edition source projections reuse the
existing ranking, completion, English-copy and response code. They read on one
repeatable snapshot and cannot write translation jobs or source observations.
They require the exact translated item/key association in addition to the current
approval. RSS computes its normal body validator after that check. The
qualification handler keeps responses private to the test with no-store.
It does not replace the versioned release reader or the serving-time withdrawal
check. Bare News RSS is distinct from the Feed host wire/RSS routes.

| Existing caller | Ownership and candidate treatment |
| --- | --- |
| Bare and named `GET /rss.xml` | Bare source compilation moves to the read-only projection. Named published newspapers and sections remain separate routes. |
| Anonymous `GET /api/edition` | Exact published edition only. The handler's injection is absent from the live route. |
| Signed-in edition, `GET /api/feed` / `personal-feed` and `GET /api/saved` | Authentication, preferences, reading and owner scope stay on the native path. Those paths still use the legacy helper and need independent migration. |
| Newspaper/draft generation | Operator or account-owned workflows stay outside public compilation, even if a particular newspaper is later published. |
| `jobs/deliver` / `jobs/dispatch` and direct digests | Scheduled delivery remains a separate write-capable producer with its existing consent and recipient gates. It is not a public reader. |
| `jobs/collect`, editor results and fallback prepare | Candidate collection, draft, extractive summary, pin and semantic review wake the producer in their source transaction. Candidate editor/fallback settle compatible jobs in their own transaction. Their existing live pooled paths remain unenrolled. |
| `staff/quality` | Candidate translation diagnostics use a separate exact-attempt record so they cannot replace an editorial approval or rejection. The current live endpoint still needs a reviewed migration. |

The producer has no route or schedule. It consumes at most sixteen exact
wake operations from the indexed durable queue under the same journal and
closed publication fence. One per-item wake is written in the committed
source transaction. A missing current briefing or unproven legacy key
stays recorded with a reason until an authorized source or enrollment
change wakes it. A native English or newly private item produces no job.
A current public foreign-language item enters the existing leased translation
queue with immutable origin. The exact wake is acknowledged in that same
transaction. The normal claim/settlement/approval gates still apply in
sequence. Full public-source enrollment, a controlled historical cohort
reconciliation, and an operator wake/retention policy are required before
replacing existing producers. No automatic replay, backfill, model access,
or change to live approval rules is added by this branch.

### Time-driven translation wakes and writer ownership

The dormant scheduler reads the exact installed release operation and
source-cut evidence through the independent current-control adapter. The
scheduler can observe a recorded activation after its public time window
has expired. That observation cannot authorize a public response. A
pending, withdrawn, mismatched or unproved control state cannot schedule.
The journal locks the same source singleton as other candidate mutations
and rechecks the control state before committing scheduling metadata.

A sweep freezes one PostgreSQL microsecond interval and pages over at most
sixteen distinct item IDs at a time. It records the frozen endpoint and
cursor through a restart, persists the exact operation receipt with its
wakes, and checks prior generation, incarnation and source position before
resuming from a newer release. A newer release cannot jump the last fully
swept interval. A wake that is already due keeps its original place in
the queue. Unknown translation origins are recorded as held for the exact
interval. The producer's authoritative source checks still decide whether
to create a translation job. No claim, approval, edition, or release pointer
is written by the temporal sweep. A held race after the final verification
can leave only scheduling metadata. The separate producer still needs
the exact new fenced transaction to create queue work.

All candidate production writers should enter through the existing
authenticated handler, derive their affected IDs from exact current data,
close or verify independent authority as appropriate, and commit their SQL
and operation receipt on one source connection. A later receipt readback
is required before reopening publication. Source transactions are not
authorized by a result body, browser read, lease UUID alone, or restored DB.

| Callable writer | Candidate and remaining activation work |
| --- | --- |
| `api /editor/story/claim` → `claimStory` | Existing selector, per-lane fairness and ledger are exercised. Candidate dispatch still needs an exact selected-ID plan and durable lease delivery receipt before a run may be acknowledged or replayed. |
| `api /editor/story/retry` → `retryStory` | Candidate uses the real retry SQL with exact artifact, source digest, phase and active lease. Outcome and backoff commit with the operation receipt. The live handler still needs authenticated routing through the journal. |
| `api /editor/story/result` and `/pinned` | Candidate draft and exact pin adapters exist. Route enrollment must retain server-derived evidence, lease and independent verified CID custody. |
| Semantic review, translation review and diagnostic review | Reviewer capability and exact current fingerprint remain mandatory. Semantic decision wakes inside the candidate transaction. Diagnostics use a separate record. All live review entry points need routing before the switch. |
| `jobs/collect`, `scheduleCatalogSources`, `storeItems` and source fixes | Exact public source/evidence upsert and invalidating reset have a candidate. Catalogue scheduler state alone is administrative. Source language, visibility, trusted content policy, attribution and manual repairs need a reviewed policy-digest update and before-write withdrawal rule. |
| Editor/fallback, per-reader enqueues and delivery | Existing adapter coverage is as above. Candidate public SQL is compiler input only. Scope-specific owners must remove pooled request writes, route necessary publisher events, and keep private/account/delivery objects outside the public release. |
| Historical reconcile, backfills and restore | Proved queue origins only. A rollback of source, policy or fence identity cannot reauthorize an older release. Operator duties, durable receipts and restart integration remain gated by verified recovery. |

No process or schedule is enabled. Qualify the boundary-query plans and
receipt retirement at realistic scale before an actual binding. The first
production proof still needs one authenticated News-owned current-control
and pin path, independent readback of approved bytes, real withdrawal and
outage behavior before cache, and verified rollback. MyCloud remains private.

### Authenticated story-claim delivery

The dormant claim path plans against the existing selector and per-lane
scheduler. Before issuing a lease it re-runs that selector under the
original locks and requires the exact item, lane, and bounded worker-input
digest. It also checks the independent currently active publication proof
and the worker's server-authenticated identity and grant. The authority
window used for dispatch must still be active. A historical activation
visible to the administrative clock is insufficient for delivery.

A successful claim commits the usual lease, scheduler turn, and job ledger
with a compact receipt keyed by worker and sequence. Request identity,
policy-bound publisher operation, and worker grant are part of the receipt
digest. No source body or credential is stored with it. A separated
after-commit read rehydrates the smallest necessary worker fields from the
exact current source row, locks it, and checks active lease, deadline, source
authorization, grant, and authority again before handing over work. A lost
acknowledgment can recover that exact lease with the same sequence and
plan. Changes after data already crossed the handoff cannot recall it.
No command is dispatched by the receipt read itself.

One authenticated worker has at most one outstanding deliverable lease.
An expired receipt is undeliverable. New authorized claims remove at most
sixteen expired receipt rows at a time. The fixture accepts at most 256
receipts and 16 distinct worker streams. Stream high-water marks survive
receipt retirement, so a replay cannot create a fresh lease. Capacity
exhaustion holds. Restores require outside revocation and reconciliation of
worker sequence state before resuming; never roll back an active stream by
restoring source rows alone. Production sizing and stream retirement are
separate operational reviews.

The existing bearer handler and workers still use the legacy path. To
enroll them, the News worker owner must bind authenticated, lane-scoped
stable worker identity and grant epochs, persist the exact plan before
request and the lease before work, and use the registered replay sequence
for retries. Withdrawals, source eligibility changes and policy changes
must already use the independent authority and journal gates. Nothing here
enables network calls, pins, model work, or permission to serve a briefing.

### Fenced semantic review route

The dormant binding uses the existing News staff POST, native session,
effective staff capability, and same-origin check. It requires a UUID
`Idempotency-Key` for one decision. Only the authenticated account, the
normalized exact decision, and the request key can form that mutation.
Existing routes supply no binding. The staff client must persist the same
key before sending a decision if this path is eventually enrolled.

The candidate verifies the original fingerprint without changing editorial
state, closes the exact independent generation, then rechecks actor and
fingerprint before the real approval/withdrawal SQL. The decision, audit,
producer wake and source journal receipt commit together. The journal
reconfirms the exact pending gate before commit. Recovery after an
uncertain begin, source commit, or final close reads the same operation.
A replay cannot change the prior decision, open a newer generation, or
schedule legacy index callbacks. A conflicting key is rejected. An old
operation superseded by newer independent state requires reconciliation
rather than inventing historic confirmation.

A successful review leaves the authority withheld until the authorized
publisher compiles the new current source cut, verifies approvals and
independent bytes, and installs the exact signed release separately.
A stale source or revoked reviewer after the gate closes leaves it held.
No automatic rollback to an older public view is allowed. Remaining
enrollment includes the client key, reviewer/publisher routing, audited
recovery for stuck operations, safe downstream indexing and the verified
offsite serving and monotonic authority bindings.

### Local operator proof for one existing pin

The dormant `proveLocalBriefingPin` adapter accepts an operator permit for
one exact archived original CID and its signed approved public display CID.
The permit must come from the authorized News operator context with the
same current release ID, epoch, display length and digest. Supply the verified
local manifest and the existing signed current reference and independent
withdrawal observer. The adapter has no listener. Operator identity must come
from an authenticated local binding. A request header or shared service user
does not establish that identity.

A permit expires within five minutes and uses one durable marker in a private
local state directory provisioned by the operator. A failed or ambiguous
attempt consumes its permit. The runner must establish that both fixed
loopback endpoints belong to the same primary Kubo instance and prevent
configuration drift for the duration before issuing a permit. The adapter
checks recursive pinning and `Gateway.NoFetch` before and after the single
bounded gateway GET. It checks the signed publication again before returning
only a digest/length receipt. It cannot grant access, pin a file, serve a
public request, or provide an independent offsite mirror.

### Final authority observation and HTTP handoff

For a future D1-backed reader, the last observation must read the authoritative
primary after the mirror body is buffered and verified. Use the primary-only
database binding or a **new** `withSession('first-primary')` with that read as
its first statement. An existing session can read a replica on its second
statement, and a bookmark supplies a lower bound. Keep comparing the complete
signed head against the independent, non-restored high-water authority. A
primary read alone cannot detect an older database restored in place.

The handler admits a response at its last successful current-authority
decision. A withdrawal that closes the gate before this decision prevents
admission, even when the request already holds an old ETag and verified mirror
bytes. Divergent, missing or unavailable authority yields 503. Fresh coherent
withdrawal yields 404. Neither path returns any protected payload, old 304,
or first-serve work. Confirming at the handler does not cover intervening edge
caches or the runtime's later HTTP handoff.

The loopback qualification pauses after the handler has admitted and buffered
a response, before Node writes its headers. The next request sees the committed
withdrawal and is denied. The paused response can still be written after
withdrawal. A stronger promise that the server emits no previously admitted
bytes after acknowledging withdrawal requires a shared admission and drain
fence. The writer must close admission first, wait for or cancel admitted
responses through their tracked handoff, and acknowledge only when the drain
is complete. If that cannot be established, the gate stays closed and drain
remains unconfirmed. Already delivered bytes and bytes buffered outside the
server's control cannot be recalled. No drain or D1 binding is mounted here.

### Binary custody and restore capacity

The dormant custody adapter models the documented D1 Workers binding
conversion: an exact ArrayBuffer parameter is stored as a BLOB and read
back as an array of bytes. The disposable SQLite tests use the same
parameterized statements and model only that boundary conversion. Readback
checks the complete CID, digest and length before permitting the caller to
use the bytes. A 60,000-byte BLOB needs 120,003 SQL characters as a bare hex
literal even before adding the statement, beyond D1's 100,000-byte SQL
statement limit. The earlier 49-byte console test provides no evidence for
that transport. The shared reader limit stays 60,000 bytes. A valid
61,440-byte legacy UnixFS block is still outside this adapter's scope.

Budget each custodian separately for the distinct union of all manifest
and artifact CIDs in active, staged and last-safe rollback views. Count an
identical reference once per store, charge explicit per-file overhead, add
actual other storage and reserve space. Measure real database page/index
and backup overhead separately and take a fresh provider usage reading
before any use. Serialize admissions so two staging operations cannot
independently spend the same headroom. The forecast neither creates a store
nor deletes data. Keeping old bytes for rollback does not authorize them
after a withdrawal or superseded generation.

### Reserved private staging

The same permalink publisher now derives a stable release and operation ID
from the exact signer, alias, approval fingerprint, epoch, policy and
previous install. The optional custody adapter binds that identity to the
ordered verified file descriptors and one store. The existing retention
owner must supply a linearizable snapshot of active, staged and last-safe
views, capacity policy and outstanding reservations. Its CAS must compare
the revision of that entire snapshot and verify the exact current source
authority atomically. A store unable to supply those guarantees has no
binding. The adapter does not replace the publication fence or its
existing install and receipt checks.

Admission precedes any private BLOB write; a lost acknowledgment leaves
the reservation counted. An exact replay probes for verified bytes and
copies only confirmed missing files. An unavailable or corrupt read is not
evidence of absence. A same-operation descriptor mismatch or an unapproved
reserve change fails closed. Source authority is checked again around
staging and on readback. A revocation racing storage may leave private
bytes or an uncertain reservation held; only the publisher's guarded
installation can establish public eligibility. No automatic release,
eviction, TTL, or policy update is supplied. Recovery must reconcile
outstanding reservations with the existing owner and actual custody before
removing them. Simultaneous retries of an absent file can still make
idempotent duplicate transfer attempts; no at-most-once network claim is
made.

An existing 61,440-byte legacy permalink cannot use this 60,000-byte
staging boundary. Hold it until an independently validated, approved
recompile produces a new exact artifact with its own immutable identity.
Never truncate or alter the approved artifact in custody. The fixture
exercises SQLite CAS and crash/replay with no production authority,
credential, binding or resource attached.

### Registered source-filtered Feed scopes

The dormant Feed source selector takes the active public catalog IDs
(excluding private and retired sources) and an explicit approved subset
of at most 64 IDs. Catalog membership alone grants no permission or legacy
fallback. Use the selector only on the provider-authenticated original
HTTPS URL before rewriting or caching. Wire and RSS respect the first
decoded source value, including accepted legacy encodings and repeats.
An empty or unknown first value cannot be rescued by later values.
Known but unregistered IDs get a separate denial classification.

Only the exact canonical URL containing one source parameter may be
signed or passed to the shared verifier. The existing current-decision
and manifest signatures cover this full URL and the exact artifact
CID/digest/length. A source may share immutable body bytes with another
source while their manifests and authorities remain distinct. The
existing independent fence can advance a Wire/RSS pair only for one
matching source, including the existing unfiltered pair. Withdrawal or
a restored generation follows the same fail-closed rules. There is no
production registry, binding, route activation or signer change.

## Dormant Feed History multipart contract

Register up to eight exact `https://feed.bittrees.org/history.json` URLs in
`createFeedSourcePublicationScope`. Each uses the existing microsecond
`before` cursor and may carry one registered public `source`. Resolve the
legacy first decoded values at trusted original ingress before any response
cache. Use the resulting canonical URL and the `news:feed-history-reader`
audience for signing. The reader accepts only canonical URLs. A bookmark is
an ordering position even if its anchor is withdrawn. An inner withdrawal
must close or replace the current generation for affected pages.

`packFeedHistory` packages the exact approved JSON as 1–4 contiguous files
of at most 60,000 bytes, plus a canonical v1 index of at most 4,096 bytes.
The signed manifest names the index by CID, digest and length. The index
names each ordered part and commits to the complete byte count and hash.
Place the manifest, index and parts in the same custody reservation and
verify all retained files before installing the generation. The original
body and SHA-256 ETag survive assembly unchanged. Unsupported or oversized
artifacts are held. No truncated or re-encoded response is produced.

`createFeedHistoryResponse` checks signed current authority and an
independent fence before the read and again before admitting the response.
Only verified bytes can yield a 200 or 304. Known withholding yields 404
and unavailable, expired or inconsistent custody/authority yields retryable
503. The adapter sends no-store headers and has no legacy reader fallback.
The final decision controls response admission. Bytes already handed off
cannot be recalled. The default route has no binding to this adapter.
