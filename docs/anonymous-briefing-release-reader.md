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
