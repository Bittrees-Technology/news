import type {MetadataRoute} from 'next';
import {pool} from '@/lib/db';
import {siteUrl} from '@/lib/seo';
import {briefingCidRules,briefingPathForLocator} from '@/lib/briefing-links';
import {heldBriefingCids} from '@/lib/briefing-search-review';
export const dynamic='force-dynamic';
export default async function sitemap():Promise<MetadataRoute.Sitemap>{
 const entries:MetadataRoute.Sitemap=['','/about','/privacy','/terms','/archive','/briefings'].map(path=>({url:siteUrl+path}));
 const editions=(await pool().query('SELECT id,published_at FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1000')).rows;
 if(editions[0])entries[0].lastModified=editions[0].published_at;
 for(const e of editions)entries.push({url:siteUrl+'/archive?id='+encodeURIComponent(e.id),lastModified:e.published_at});
 const papers=(await pool().query("SELECT n.slug,n.last_published_at,jsonb_path_query_array(n.snapshot::jsonb, '$.feeds[*].slug') AS snapshot_feed_slugs,COALESCE((SELECT json_agg(f.slug) FROM newspaper_feeds f WHERE f.account_id=n.account_id),'[]'::json) AS feed_slugs FROM newspapers n WHERE n.published=true AND n.snapshot IS NOT NULL ORDER BY n.slug LIMIT 5000")).rows;
 for(const p of papers){
 const url=siteUrl+'/'+encodeURIComponent(p.slug);
 entries.push({url,lastModified:p.last_published_at||undefined});
 for(const slug of p.feed_slugs)if(p.snapshot_feed_slugs?.includes(slug))entries.push({url:url+'/'+encodeURIComponent(slug),lastModified:p.last_published_at||undefined});
 }
 // Match holds against the full CID, then return only the locator used by the URL.
 // A malformed nonempty CID has no locator and still fails generation.
 // The CID alphabet is ASCII. Use a byte-length check and strip that alphabet
 // instead of running a PostgreSQL regex on every candidate.
 const {prefix,alphabet,minBytes,maxBytes}=briefingCidRules;
 const stories=(await pool().query<{item_id:string|null;short_id:string|null;generated_at:Date|null}>(`
  SELECT CASE WHEN s.cid IS NULL OR s.cid COLLATE "C"='' THEN s.item_id END AS item_id,
    CASE WHEN octet_length(s.cid) BETWEEN $4 AND $5 AND starts_with(s.cid,$2)
      AND translate(s.cid,$3,'') COLLATE "C"='' THEN right(s.cid,12) END AS short_id,s.generated_at
  FROM story_documents s JOIN items i ON i.id=s.item_id
  WHERE s.document IS NOT NULL AND i.owner_id IS NULL AND (s.cid IS NULL OR s.cid <> ALL($1::text[]))
  ORDER BY s.generated_at DESC,s.item_id LIMIT 5000`,[heldBriefingCids,prefix,alphabet,minBytes,maxBytes])).rows;
 for(const s of stories)entries.push({url:siteUrl+briefingPathForLocator(s.item_id,s.short_id),lastModified:s.generated_at??undefined});
 return entries;
}
