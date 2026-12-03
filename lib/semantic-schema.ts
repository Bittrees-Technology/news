// A derived index. Generation and publication never write to it.
export const semanticSchema = `
CREATE TABLE IF NOT EXISTS news_semantic_documents (
  item_id text PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  revision text NOT NULL, translation_key text, translation_revision text NOT NULL,
  format integer NOT NULL, published_at timestamptz, source_id text, publisher text,
  family text, origin text, copy_key text, title text, url text, terms jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS news_semantic_time ON news_semantic_documents(published_at DESC) WHERE published_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS news_semantic_terms ON news_semantic_documents USING gin(terms);

CREATE INDEX IF NOT EXISTS news_semantic_word_search ON news_semantic_documents
  USING gin(jsonb_to_tsvector('simple'::regconfig,terms,'["string"]'::jsonb));

-- Readers compare the indexed input versions in the same snapshot as the aggregate.
-- Enumerate documents rather than every ingested item. Unpublished inputs cannot contribute.
CREATE OR REPLACE VIEW news_semantic_state AS
WITH documents AS (
  SELECT item_id,xmin::text AS xid,cid,coalesce(generated_at,pinned_at) AS activity
  FROM story_documents WHERE document IS NOT NULL
  UNION ALL
  (SELECT DISTINCT ON (v.item_id) v.item_id,v.xmin::text,v.cid,v.created_at FROM briefing_versions v
   WHERE NOT EXISTS(SELECT 1 FROM story_documents s WHERE s.item_id=v.item_id AND s.document IS NOT NULL)
   ORDER BY v.item_id,v.created_at DESC,v.cid DESC)
)
SELECT i.id, concat_ws('|',i.xmin::text,i.source_id,b.xid,coalesce(b.cid,'-'),
  coalesce(q.xmin::text,'-'),coalesce(q.category,'-'),coalesce(extract(epoch FROM q.reviewed_at)::text,'-')) AS revision,
  concat_ws('|',coalesce(tr.xmin::text,'-'),coalesce(tq.xmin::text,'-')) AS translation_revision,
  greatest(i.fetched_at,b.activity,q.reviewed_at) AS activity
FROM documents b JOIN items i ON i.id=b.item_id
LEFT JOIN quality_reviews q ON q.artifact_id=i.id AND q.task='briefing_semantics'
LEFT JOIN news_semantic_documents d ON d.item_id=i.id
LEFT JOIN translations tr ON tr.key=d.translation_key
LEFT JOIN quality_reviews tq ON tq.artifact_id=d.translation_key AND tq.task='translation'
WHERE i.owner_id IS NULL;
`;
