import {pool} from './db';

export type BriefingAppearance={id:string;draft:string;approval:string};

// Only server-produced, public release timestamps reach this function. Do not retain reader data.
const recorded=new Map<string,number>();
const inFlight=new Map<string,Promise<boolean>>();
const maxInFlight=32;
const maxInFlightKeyLength=64_000;
const releaseKey=(r:BriefingAppearance)=>r.id+'|'+r.draft+'|'+r.approval;
let retryAfter=0;

export async function recordBriefingAppearances(releases:BriefingAppearance[],respondedAt:number) {
  if(Date.now()<retryAfter)return false;
  const pending=releases.filter(r=>respondedAt<(recorded.get(releaseKey(r))??Infinity));
  if(!pending.length)return true;
  const payload=JSON.stringify(pending);
  const batchKey=respondedAt+'\n'+payload;
  const existing=inFlight.get(batchKey);
  if(existing)return existing;
  if(inFlight.size>=maxInFlight||batchKey.length>maxInFlightKeyLength){
    return persistBatch(pending,respondedAt,payload);
  }

  // Share only the same SQL input and actual response instant. A different
  // instant or release can still need its own earliest-serve write.
  const write=persistBatch(pending,respondedAt,payload);
  inFlight.set(batchKey,write);
  try{return await write;}
  finally{inFlight.delete(batchKey);}
}

async function persistBatch(pending:BriefingAppearance[],respondedAt:number,payload:string) {
  try {
    await pool().query(`INSERT INTO news_briefing_appearances(item_id,draft_at,approved_at,first_response_at)
      SELECT r.id,r.draft,r.approval,$2::timestamptz FROM jsonb_to_recordset($1::jsonb)
        AS r(id text,draft timestamptz,approval timestamptz)
      WHERE r.draft<=r.approval AND r.approval<=$2::timestamptz
      ORDER BY r.id,r.draft,r.approval
      ON CONFLICT(item_id,draft_at,approved_at) DO UPDATE SET first_response_at=excluded.first_response_at
      WHERE excluded.first_response_at<news_briefing_appearances.first_response_at`,
      [payload,new Date(respondedAt).toISOString()]);
    for(const r of pending){
      // A sub-millisecond clock difference can exclude a release from this insert. Let the next response retry.
      if(Date.parse(r.approval)>=respondedAt)continue;
      recorded.set(releaseKey(r),Math.min(recorded.get(releaseKey(r))??Infinity,respondedAt));
    }
    while(recorded.size>2048)recorded.delete(recorded.keys().next().value!);
    return true;
  } catch {
    retryAfter=Date.now()+60000;
    console.warn('Briefing appearance measurement unavailable');
    return false;
  }
}
