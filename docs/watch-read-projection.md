# Watch candidate query comparison

Local review candidate based on production merge cbc5a0f3510a6453d927c995db7993ebc8e567a8 (PR #67). No rollout or migration.

The Watch query selects the fields its publication, translation, terms, Breaking, attribution and timing code consumes. When source context and excerpt are exactly equal under C collation, the query returns the excerpt once. The existing evidence and document approval checks already fall back to that excerpt. Distinct context remains intact. Reader and semantic-index queries, coverage approval, conditional responses and cache lifetimes are unchanged. This standalone change still uses SQL briefing documents.

The differential runs the checked-in candidate and the exact #67 source on one disposable PostgreSQL fixture. It compares all pages and their cursors, rendered wire JSON, RSS bytes, release IDs and both appearance timestamps. Cases include identical, distinct and absent source context, a rejected current version with an older archive, private ownership, archive-only entries, approved translation, and a publisher filter. The independent completed-publication check also exercises the FAA provider fields.

On the synthetic 105-item fixture on December 7, four pages and 103 unfiltered public entries matched. Both paths made ten SQL calls. Estimated serialized result bytes fell from 766,326 to 612,619. Parameter bytes fell from 682,403 to 546,136. Seven alternating warm first-page EXPLAIN ANALYZE runs had median execution times of 0.631 and 0.651 ms, respectively, and identical median shared-buffer hits (63) and reads (zero). The sample supports reduced transfer when data repeats. It does not establish lower database CPU, production traffic composition, provider egress charges or savings. JSON size is a proxy for transfer, not a PostgreSQL wire trace.

Run `node --import tsx scripts/checks/watch-projection.mjs` with local PostgreSQL on PATH and the #67 commit available. Rollback is a normal revert of this isolated commit, restoring the #67 Watch query. No state or schema restoration is needed.
