import {pool} from './db';
import {publishedBriefingEntries} from './briefing-display';

export async function briefingVersion(shortId:string){
 if(!/^(?:[a-z2-7]{12}|[a-z2-7]{20})$/.test(shortId))return null;
 const rows=(await pool().query(`SELECT i.*,v.document,v.cid,
   to_char(coalesce(s.pinned_at,v.created_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS briefing_published_at
   FROM briefing_versions v JOIN items i ON i.id=v.item_id
   LEFT JOIN story_documents s ON s.item_id=i.id AND s.cid=v.cid
   WHERE (v.short_id=$1 OR right(v.cid,12)=$1) AND i.owner_id IS NULL`,[shortId])).rows;
 return (await publishedBriefingEntries(rows))[0]??null;
}
