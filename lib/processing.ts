import {periodicMaintenance} from "./periodic-maintenance";
import {queueHealth} from "./queue-health";
import {stageMetrics} from "./stage-metrics";
import {recordDiversityShadow} from "./shadow-record";
import {pool} from './db';
import {reconcileUnreportedClaims} from './job-ledger';
export async function processingSnapshot(){
 const [translations,stories,editions,collection,workers]=await Promise.all([
  pool().query("SELECT status,count(*)::int count,round(extract(epoch FROM now()-min(created_at))/60)::int oldest_minutes FROM translations GROUP BY status"),
  pool().query("SELECT CASE WHEN cid IS NOT NULL THEN 'archived' WHEN attempts>=3 THEN 'review' WHEN document IS NOT NULL THEN 'awaiting archive' WHEN claimed_at>now()-interval '30 minutes' THEN 'working' ELSE 'pending' END status,count(*)::int count FROM story_documents GROUP BY 1"),
  pool().query("SELECT id,publish_at,published_at,round(extract(epoch FROM published_at-publish_at))::int delay_seconds FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 12"),
  pool().query("SELECT updated_at,data FROM worker_state WHERE id='collection'"),
  pool().query("SELECT id,updated_at,data FROM worker_state WHERE id IN ('news-models','semantic-index')")
 ]);
 // Reuse the existing worker-state read and sample write. Keep the legacy
 // workers collection limited to the model row.
 const semantic=workers.rows.find(row=>row.id==='semantic-index');
 const semanticData=semantic?.data,semanticStages=semanticData?.stages;
 const semanticIndex=semanticStages?.version===1 &&
  [semanticData.format,semanticData.processed,semanticStages.watchEligible,semanticStages.projectedWithTerms]
   .every(value=>Number.isSafeInteger(value)&&value>=0) &&
  semanticStages.projectedWithTerms<=semanticStages.watchEligible && semanticStages.watchEligible<=semanticData.processed &&
  typeof semanticData.caughtUp==='boolean' && Number.isFinite(new Date(semantic.updated_at??'').valueOf())
  ? {updatedAt:semantic.updated_at,format:semanticData.format,caughtUp:semanticData.caughtUp,processed:semanticData.processed,
     watchEligible:semanticStages.watchEligible,projectedWithTerms:semanticStages.projectedWithTerms}
  : null;
 return {outcomes:(await pool().query("SELECT c.task,e.event,count(*)::int count FROM public_job_events e JOIN public_job_claims c USING(lease) WHERE e.recorded_at>now()-interval '7 days' GROUP BY c.task,e.event ORDER BY c.task,e.event")).rows,eligibleQueues:await queueHealth(),stages:await stageMetrics(),at:new Date().toISOString(),translations:translations.rows,stories:stories.rows,editions:editions.rows,collection:collection.rows[0]||null,workers:workers.rows.filter(row=>row.id==='news-models'),semanticIndex};
}
export async function recordProcessingSample(){
 return periodicMaintenance(pool(), async () => {
 await pool().query("DELETE FROM reader_events WHERE bucket<(now() AT TIME ZONE 'UTC')::date-29");
 await pool().query("DELETE FROM processing_stages WHERE recorded_at<now()-interval '30 days'");
 await pool().query("DELETE FROM delivery_events WHERE received_at<now()-interval '90 days'");
 await pool().query("DELETE FROM public_job_claims WHERE claimed_at<now()-interval '30 days' AND deadline<now()");
 await reconcileUnreportedClaims(pool());
 await recordDiversityShadow();
 const snapshot=await processingSnapshot();
 await pool().query("INSERT INTO processing_samples(bucket,data) VALUES(to_timestamp(floor(extract(epoch FROM now())/300)*300),$1) ON CONFLICT(bucket) DO UPDATE SET data=EXCLUDED.data",[JSON.stringify(snapshot)]);
 await pool().query("DELETE FROM processing_samples WHERE bucket<now()-interval '30 days'");
 return snapshot;
 });
}
