# News producer stage diagnostics

The editor logs a fixed phase, category and status on an existing failed
cycle. Separate codes distinguish API claim and result response validation
from checkpoint reads, curation and checkpoint writes. Failure lines omit
exception messages, URLs, credentials, IDs and response or checkpoint bodies.
An invalid result response means acknowledgment is unknown. A cycle issues
one result submission at most. Only the server's affirmative acknowledgment
produces the existing edition-completed message. The normal server claim
and conflict rules still own reconciliation. A corrupt checkpoint stays on
disk. Duplicate IDs in a checkpoint or claim are reduced to the first
current grounded passage, matching the server's first-source lookup. Legacy
claim payloads have no new byte cap. Only the small result acknowledgment
and local checkpoint have client limits. Checkpoint replacement is atomic against a partial write within the
worker.

The existing collection receipt now carries versioned counts for distinct
seen IDs and public ranking candidates. IDs may be repeats or provider
revisions that made no database change. These counts do not measure unique
ingest, accepted classification or publication. The cron response stays
the same. An existing global semantic heartbeat adds counts for watch-eligible
rows and projections with at least one term. Its processed count includes
withheld revisions. A targeted refresh or an uncommitted global refresh does
not advance the global receipt. Global progress does not measure actual
ranked pairs, which require an observed rank response and its separate
current eligibility and independent reporting checks.

No new read or write is needed to emit these fields. Reuse an existing
approved aggregate receipt rather than polling the database to populate
these counters. Curation acknowledgment, briefing approval, scheduled
edition publication and public response readback are distinct observations.
A missing receipt, or a receipt whose runtime target cannot be verified,
leaves the associated measurement unknown.
