import type {PoolClient} from 'pg';
import type {Item} from './model';
import {editorialBase} from './editorial-priority';
import {rankingColumns} from './ranking-projection';
import {briefingListingTranslationInput} from './briefing-feed';
import {enqueuePublicTranslations} from './translation';

const samePayload=(left:unknown,right:{title:string;summary:string})=>{
 const row=left as Partial<typeof right>|null;
 return !!row&&Object.keys(row).length===2&&row.title===right.title&&row.summary===right.summary;
};

// The candidate producer calls this with its selected public item. It writes
// the job and immutable reverse identity on the same connection. Never add
// an origin by searching old queue payload text or by trusting a result caller.
export async function enqueueListingTranslation(db:PoolClient,itemId:string){
 const input=await briefingListingTranslationInput(db,itemId);
 if(!input)throw Error('No current public translation input for this briefing');
 const source=await db.query<Item>(`SELECT ${rankingColumns} FROM items WHERE id=$1 AND owner_id IS NULL`,[itemId]);
 if(source.rows.length!==1)throw Error('Public translation source changed');
 await enqueuePublicTranslations(db,[{...input,priority:editorialBase(source.rows[0]),item_published_at:source.rows[0].published_at}]);
 const job=await db.query<{payload:unknown}>('SELECT payload FROM translations WHERE key=$1 FOR UPDATE',[input.key]);
 if(!samePayload(job.rows[0]?.payload,input.payload))throw Error('Public translation job input changed');
 await db.query(`INSERT INTO news_briefing_translation_origins(translation_key,item_id)
  VALUES($1,$2) ON CONFLICT(translation_key) DO NOTHING`,[input.key,itemId]);
 if(await requireListingTranslationOrigin(db,input.key)!==itemId)throw Error('Conflicting public translation origin');
 return input.key;
}

export async function requireListingTranslationOrigin(db:PoolClient,key:string){
 const bound=(await db.query<{item_id:string}>(`SELECT item_id FROM news_briefing_translation_origins
  WHERE translation_key=$1`,[key])).rows[0];
 if(!bound)throw Error('Missing trusted public translation origin');
 const current=await briefingListingTranslationInput(db,bound.item_id);
 if(current?.key!==key)throw Error('Translation origin is outside the current briefing listing');
 const job=await db.query<{payload:unknown;item_id:string}>(`SELECT t.payload,o.item_id FROM translations t
  JOIN news_briefing_translation_origins o ON o.translation_key=t.key WHERE t.key=$1 FOR UPDATE OF t`,[key]);
 if(job.rows[0]?.item_id!==bound.item_id||!samePayload(job.rows[0]?.payload,current.payload))
  throw Error('Public translation job input changed');
 return bound.item_id;
}
