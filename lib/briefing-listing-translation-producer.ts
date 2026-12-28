import type {PoolClient} from 'pg';
import {briefingListingTranslationInput} from './briefing-feed';
import {enqueueListingTranslation} from './briefing-listing-translation-origin';
import {sourceIsEnglish} from './translation';
import {canonical} from './news-publication-authority.mjs';

const batchLimit=16;
type Due={item_id:string;wake_operation:string};

// The trusted source writer calls this in the journal transaction. Only IDs
// and the exact wake operation are stored. No request path calls this helper.
export async function wakeListingTranslations(db:PoolClient,operationId:string,ids:readonly string[],preserveDue=false){
 await db.query(`INSERT INTO news_briefing_translation_due(item_id,wake_operation)
  SELECT id,$1 FROM items WHERE id=ANY($2::text[]) AND owner_id IS NULL AND source_id NOT LIKE 'private:%'
  ON CONFLICT(item_id) DO UPDATE SET wake_operation=EXCLUDED.wake_operation,state='due',queued_at=now()
  WHERE news_briefing_translation_due.wake_operation<>EXCLUDED.wake_operation
   AND (NOT $3 OR news_briefing_translation_due.state='waiting_for_briefing')`,[operationId,ids,preserveDue]);
}

export async function dueListingTranslations(db:PoolClient,lock=false){
 return (await db.query<Due>(`SELECT item_id,wake_operation FROM news_briefing_translation_due
  WHERE state='due' ORDER BY queued_at,item_id LIMIT $1${lock?' FOR UPDATE':''}`,[batchLimit])).rows;
}

export async function settleListingTranslationWake(db:PoolClient,expected:readonly Due[]){
 const due=await dueListingTranslations(db,true);
 if(canonical(due)!==canonical(expected))throw Error('Translation producer batch changed before commit');
 for(const wake of due){
  const source=(await db.query<{source_id:string;owner_id:string|null}>(
   'SELECT source_id,owner_id FROM items WHERE id=$1 FOR UPDATE',[wake.item_id])).rows[0];
  const scoped=source&&!source.owner_id&&!source.source_id.startsWith('private:');
  if(scoped&&!sourceIsEnglish(source)){
   const current=await briefingListingTranslationInput(db,wake.item_id);
   if(!current){
    await hold(db,wake,'waiting_for_briefing');
    continue;
   }
   const old=(await db.query<{item_id:string|null}>(`SELECT o.item_id FROM translations t
    LEFT JOIN news_briefing_translation_origins o ON o.translation_key=t.key WHERE t.key=$1 FOR UPDATE OF t`,[current.key])).rows[0];
   if(old&&old.item_id!==wake.item_id){
    await hold(db,wake,'held_legacy_origin');
    continue;
   }
   await enqueueListingTranslation(db,wake.item_id);
  }
  await db.query('DELETE FROM news_briefing_translation_due WHERE item_id=$1 AND wake_operation=$2',
   [wake.item_id,wake.wake_operation]);
 }
}

async function hold(db:PoolClient,wake:Due,state:'waiting_for_briefing'|'held_legacy_origin'){
 await db.query('UPDATE news_briefing_translation_due SET state=$3 WHERE item_id=$1 AND wake_operation=$2',
  [wake.item_id,wake.wake_operation,state]);
}
