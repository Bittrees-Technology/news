import type {FencedSemanticReview} from './briefing-listing-editorial-route';
import {publishedReaderItems} from './completed-briefings';
import {briefingSemanticReviewQueue,reviewBriefingSemantics} from './briefing-semantic-review';
import {translationReviewQueue,reviewTranslation} from './translation-review';
import {coverageHistory,reviewDesk,saveCoverage} from './coverage-store';
import {startEmailSubscription, verifyEmailSubscription} from "./email-subscription";
import {authenticationCookieName,currentAuthentication} from './auth';
import {saveAccountPreferences} from './account-preferences';
import {cookie as sharedCookie} from '../shared/sso/client.mjs';
import {rankingColumns} from './ranking-projection';
import {sharedRolesForAccount} from './roles';
import {resolveEditorialReference} from './editorial-reference';
import {accountDeletionSchema} from './account-deletion';
import {qualityQueue,saveQualityReview} from "./quality-review";
import {recordStage} from "./stage-metrics";
import {recordEngagement} from "./engagement";
import {analyticsAudit} from "./analytics-audit";
import {accountDeliveryHistory} from "./delivery-history";
import {processingSnapshot,recordProcessingSample} from "./processing";
import {collect} from "./collect";
import {retryStory,claimStory,saveStory,saveStoryCid} from './story-documents';
import {readerFiltersSchema} from './reader-filters';
import {
  getDraft,
  generateDraft,
  editDraft,
  publishDraft,
  generationReady,
} from "./drafts";
import { deliverySettings, saveSubscription, subscribeDailyEmail } from "./subscriptions";
import { sourceHealth } from "./source-health";
import {
  roles,
  canReview,
  canManageAccess,
  canApprove,
  canScores,
  requireScores,
  scoreVisibility,
} from "./roles";
import {
  withTranslations,
  claimTranslation,
  saveTranslation,
  type TranslationResultReceipt,
  translationResultSchema,
  translationStatus,
} from "./translation";
import { validatePreferences } from "./newspapers";
import { mcp, createMcpToken } from "./mcp";
import { rankingSchema } from "./scoring";
import {
  publicRanked,
  historyFor,
  accountCandidates,
  rankedItems,
  sourceScores,
} from "./ranking";
import {
  buildPersonalEdition,
  addPersonalSource,
  changeSourceSharing,
  publishPersonal,
  recordPersonalRankings,
  personalScheduler,
} from "./curation";
import { newspaperSettings, saveNewspaper, saveFeed } from "./newspapers";
import { walletReady } from "./wallet";
import { emailEvent } from "./webhook";
import {
  claimEditor,
  saveEditorResult,
  editorResultSchema,
} from "./editor-worker";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool, tx } from "./db";
import {
  HttpError,
  preferencesSchema,
  defaults,
  nextDelivery,
  selectItems,
  type Item,
} from "./model";
import {
  startChallenge,
  verifyChallenge,
  authorizeBearer,
  currentAccount,
  checkOrigin,
  hash,
  cookie,
  sessionName,
  setCookie,
  rateLimit,
} from "./auth";
import { sources, topics } from "./catalog";
import { emailReady } from "./mail";
import { safeFetch } from "./safe-fetch";
import { fetchSource, storeItems } from "./collect";
import { latestEdition, prepare, publish } from "./publish";
import {
  queueDigests,
  queueSubscriptions,
  dispatchEmails,
  claimDelivery,
  deliveryAuthorized,
  unsubscribe,
} from "./delivery";
export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}
async function body(r: Request) {
  const text = await r.text();
  if (text.length > 250000) throw new HttpError(413, "Request too large.");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid request.");
  }
}
function translationResultRejection(error: unknown) {
  if (error instanceof z.ZodError) {
    const limits = error.issues.map(issue => {
      if (issue.code !== "too_big" || issue.origin !== "string" || issue.path.length !== 1)
        return null;
      if (issue.path[0] === "title" && issue.maximum === 600) return "title_too_long";
      if (issue.path[0] === "summary" && issue.maximum === 1800) return "summary_too_long";
      return null;
    });
    if (limits.some(limit => limit === null)) return "invalid_schema";
    if (limits.includes("title_too_long") && limits.includes("summary_too_long"))
      return "title_and_summary_too_long";
    return limits[0] ?? "invalid_schema";
  }
  if (!(error instanceof HttpError) || error.status !== 400) return;
  if (error.message === "Invalid request.") return "invalid_json";
  if (error.message === "Translated title and summary are required") return "missing_translated_fields";
  if (error.message === "Source text was not translated") return "unchanged_source";
}
export type FencedTranslationResult=(input:z.infer<typeof translationResultSchema>,
  authorize:()=>Promise<void>,signal:AbortSignal)=>Promise<TranslationResultReceipt>;
export type FencedStoryResult=(input:unknown,authorize:()=>Promise<void>,signal:AbortSignal)=>Promise<unknown>;
export type FencedStoryPin=(input:unknown,authorize:()=>Promise<void>,signal:AbortSignal)=>Promise<{ok:boolean}>;
export function api(r: Request) {return apiWithReviewReceipt(r);}
// Optional route-local receipt. No caller-supplied ID or response payload controls indexing.
export async function apiWithReviewReceipt(r: Request, committedReview?:(itemId:string)=>void,
  projectPublicEdition?:(request:Request)=>Promise<Response>, fencedSemanticReview?:FencedSemanticReview,
  fencedStoryPin?:FencedStoryPin,fencedStoryResult?:FencedStoryResult,fencedTranslationResult?:FencedTranslationResult) {
  try {
    const url = new URL(r.url),
      path = url.pathname.replace(/^\/api\//, ""),
      method = r.method;
    if (path === "mcp") return mcp(r);
    if (path === "email/events" && method === "POST")
      return json(await emailEvent(r));
    if (path === "health") {
      const edition = (await pool().query("SELECT published_at FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1")).rows[0];
      return json({
        ok: true,
        publishedAt: edition?.published_at || null,
        contentRevision: (await pool().query("SELECT concat_ws('|',(SELECT max(fetched_at) FROM items WHERE owner_id IS NULL),(SELECT max(generated_at) FROM story_documents),(SELECT max(completed_at) FROM translations WHERE status='done')) AS revision")).rows[0].revision,
        sourceCount: sources.length,
        email: emailReady(),
        walletMessaging: await walletReady(),
        publicationTimes: ["07:57", "11:57", "19:57"],
        timezone: "UTC",
      });
    }
    if (path === "sources" && method === "GET") {
      const statuses = (await pool().query("SELECT * FROM sources")).rows;
      const viewer = await currentAccount(r, false);
      const scored = canScores(viewer?.role)
        ? await sourceScores()
        : { scores: {} as Record<string, number> };
      return json({
        sources: sources.map((s) => ({
          ...s,
          ...statuses.find((d) => d.id === s.id),
          ...(canScores(viewer?.role)
            ? { source_score: scored.scores[s.id] ?? null }
            : {}),
        })),
        topics,
      });
    }
    if (path === "edition" && method === "GET") {
      if(projectPublicEdition)return projectPublicEdition(r);
      const viewer = await currentAccount(r, false);
      const edition = await latestEdition(url.searchParams.get("id") || undefined);
      if (edition) edition.data.items = await publishedReaderItems(await withTranslations(edition.data.items));
      return json(scoreVisibility(edition, viewer?.role));
    }
    if (path === "editions" && method === "GET")
      return json(
        (
          await pool().query(
            "SELECT id,publish_at,published_at FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 100",
          )
        ).rows,
      );
    if (path.startsWith("jobs/")) {
      authorizeBearer(r, "CRON_SECRET");
      if (path === "jobs/personal") return json(await personalScheduler());
      if (path === "jobs/collect") {const result=await collect();await recordProcessingSample();return json(result);}
      if (path === "jobs/prepare") return json(await prepare());
      if (path === "jobs/publish") return json(await publish());
      if (path === "jobs/deliver")
        return json({ ...(await queueDigests()), ...(await dispatchEmails()) });
      if (path === "jobs/dispatch") return json({queued:await queueSubscriptions(),...(await dispatchEmails())});
    }
    if (path === "translations/status" && method === "POST") {
      checkOrigin(r);
      const b = z
        .object({ keys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100) })
        .parse(await body(r));
      return json(await translationStatus(b.keys));
    }
    if(path==='editor/telemetry' && method==='POST'){
      authorizeBearer(r,'EDITOR_SECRET');
      const data=z.object({completed:z.number().int().min(0).max(100000),failed:z.number().int().min(0).max(100000),median_seconds:z.number().min(0).max(10000).nullable(),managed_model:z.string().max(100).nullable(),smtp_local:z.boolean().optional(),smtp_public_route:z.boolean().optional(),event_samples:z.number().int().min(0).max(1000).optional(),benchmark_samples:z.number().int().min(0).max(1000).optional(),unknown_samples:z.number().int().min(0).max(1000).optional(),sample_start:z.string().datetime().nullable().optional(),sample_end:z.string().datetime().nullable().optional()}).parse(await body(r));
      await pool().query("INSERT INTO worker_state(id,data) VALUES('news-models',$1) ON CONFLICT(id) DO UPDATE SET updated_at=now(),data=EXCLUDED.data",[JSON.stringify(data)]);return json({ok:true});
    }
    if(path === "editor/metrics" && method === "POST"){authorizeBearer(r,"EDITOR_SECRET");return json(await recordStage(await body(r)));}
    if (path === "editor/translation/claim" && method === "POST") {
      authorizeBearer(r, "EDITOR_SECRET");
      return json(await claimTranslation());
    }
    if (path === "editor/translation/result" && method === "POST") {
      authorizeBearer(r, "EDITOR_SECRET");
      try {
        const settlement = translationResultSchema.parse(await body(r));
        const receipt = fencedTranslationResult
          ? await fencedTranslationResult(settlement, async()=>authorizeBearer(r,"EDITOR_SECRET"), r.signal)
          : await saveTranslation(settlement);
        return json(r.headers.get("X-News-Translation-Receipt") === "1" ? receipt : { ok: receipt.ok });
      } catch (error) {
        const rejection = translationResultRejection(error);
        if (!rejection) throw error;
        const message = error instanceof HttpError ? error.message : "Please check the supplied fields.";
        return json({ error: message }, 400, { "X-News-Translation-Rejection": rejection });
      }
    }
    if(path.startsWith('editor/story/') && method==='POST'){
      authorizeBearer(r,'EDITOR_SECRET');
      if(path==='editor/story/retry')return json(await retryStory(await body(r)));
      if(path==='editor/story/claim')return json(await claimStory(await body(r)));
      if(path==='editor/story/result'){
        const input=await body(r);
        return json(fencedStoryResult
          ?await fencedStoryResult(input,async()=>authorizeBearer(r,'EDITOR_SECRET'),r.signal)
          :await saveStory(input));
      }
      if(path==='editor/story/pinned'){
        const input=await body(r);
        return json(fencedStoryPin
          ?await fencedStoryPin(input,async()=>authorizeBearer(r,'EDITOR_SECRET'),r.signal)
          :await saveStoryCid(input));
      }
    }
    if (path === "editor/claim" && method === "POST") {
      authorizeBearer(r, "EDITOR_SECRET");
      return json(await claimEditor());
    }
    if (path === "editor/result" && method === "POST") {
      authorizeBearer(r, "EDITOR_SECRET");
      return json(
        await saveEditorResult(editorResultSchema.parse(await body(r))),
      );
    }
    if (path === "worker/validate" && method === "POST") {
      authorizeBearer(r, "WORKER_SECRET");
      const b = z.object({ id: z.uuid() }).parse(await body(r));
      const delivery = (
        await pool().query(
          "SELECT q.* FROM deliveries q JOIN destinations d ON d.id=q.destination_id WHERE q.id=$1 AND q.status='sending' AND d.kind='wallet' AND d.enabled=true AND d.reachable=true AND q.revision=d.revision",
          [b.id],
        )
      ).rows[0];
      return json({
        valid: !!delivery && (await deliveryAuthorized(delivery)),
      });
    }
    if (path === "worker/claim" && method === "POST") {
      authorizeBearer(r, "WORKER_SECRET");
      return json(await claimDelivery("wallet"));
    }
    if (path === "worker/ack" && method === "POST") {
      authorizeBearer(r, "WORKER_SECRET");
      const b = z
        .object({
          id: z.uuid(),
          status: z.enum(["sent", "uncertain", "failed"]),
          providerId: z.string().max(200).optional(),
        })
        .parse(await body(r));
      await pool().query(
        "UPDATE deliveries SET status=$2,provider_id=$3,sent_at=CASE WHEN $2='sent' THEN now() ELSE NULL END WHERE id=$1 AND status='sending'",
        [b.id, b.status, b.providerId],
      );
      return json({ ok: true });
    }
    if (path === "worker/state" && method === "POST") {
      authorizeBearer(r, "WORKER_SECRET");
      const b = z
        .object({
          sender: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
          ready: z.boolean(),
        })
        .parse(await body(r));
      if (
        b.sender.toLowerCase() !==
        process.env.XMTP_SENDER_ADDRESS?.toLowerCase()
      )
        throw new HttpError(403, "Sender mismatch");
      await pool().query(
        "INSERT INTO worker_state(id,data) VALUES('xmtp',$1) ON CONFLICT(id) DO UPDATE SET updated_at=now(),data=$1",
        [JSON.stringify(b)],
      );
      return json({ ok: true });
    }
    if (path === "worker/destinations" && method === "GET") {
      authorizeBearer(r, "WORKER_SECRET");
      return json(
        (
          await pool().query(
            "SELECT id,value FROM destinations WHERE kind='wallet' LIMIT 1000",
          )
        ).rows,
      );
    }
    if (path === "worker/reachability" && method === "POST") {
      authorizeBearer(r, "WORKER_SECRET");
      const b = z
        .object({ id: z.uuid(), reachable: z.boolean() })
        .parse(await body(r));
      await pool().query(
        "UPDATE destinations SET reachable=$2 WHERE id=$1 AND kind='wallet'",
        [b.id, b.reachable],
      );
      return json({ ok: true });
    }
    if (path === "unsubscribe" && method === "POST") {
      const b = url.searchParams.size
        ? Object.fromEntries(url.searchParams)
        : await body(r);
      const d = z
        .object({ id: z.uuid(), token: z.string().length(64) })
        .parse(b);
      return json({ ok: await unsubscribe(d.id, d.token) });
    }
    if ((path === "subscribe/start" || path === "subscribe/verify") && method === "POST") {
      const v = path === "subscribe/start" ? await startEmailSubscription(r,await body(r)) : await verifyEmailSubscription(r,await body(r));
      return json(v.body,200,{"Set-Cookie":v.cookie});
    }
    if (path === "auth/start" && method === "POST") {
      const b = z
        .object({
          kind: z.enum(["email", "wallet"]),
          value: z.string().max(254),
          purpose: z.enum(["login", "link", "destination"]).default("login"),
          chainId: z.number().int().positive().max(100000000).optional(),
        })
        .parse(await body(r));
      const v = await startChallenge(r, b);
      return json(v.body, 200, { "Set-Cookie": v.cookie });
    }
    if (path === "auth/verify" && method === "POST") {
      const b = z
        .object({ id: z.uuid(), proof: z.string().min(1).max(2000) })
        .parse(await body(r));
      const v = await verifyChallenge(r, b);
      const response=json(v.body,200,{"Set-Cookie":v.cookie});if(v.authenticationCookie)response.headers.append("Set-Cookie",v.authenticationCookie);return response;
    }
    if (path === "auth/logout" && method === "POST") {
      checkOrigin(r);
      await pool().query("DELETE FROM sessions WHERE hash=$1", [
        hash(cookie(r, sessionName)),
      ]);
      const response=json({ok:true},200,{"Set-Cookie":setCookie(sessionName,"",0)});
      response.headers.append('Set-Cookie',setCookie(authenticationCookieName,'',0));
      const sharedOrigin=process.env.APP_URL||new URL(r.url).origin;
      response.headers.append('Set-Cookie',sharedCookie('bt-sso-skip','1',604800,sharedOrigin));
      response.headers.append('Set-Cookie',sharedCookie('bt-sso-published','',0,sharedOrigin));
      return response;
    }
    if (path === "session" && method === "GET") {
      const a = await currentAccount(r, false);
      return json({
        account: a ? { id: a.id, role: a.role, availableRoles:a.availableRoles } : null,
        emailReady: emailReady(),
      });
    }
    if (path === "account" && method === "GET") {
      const a = await currentAccount(r, false);
      if (!a) return json({ account: null, emailReady: emailReady() });
      const [
        identities,
        destinations,
        connections,
        deliveries,
        walletAvailable,
      ] = await Promise.all([
        pool().query(
          "SELECT kind,value,verified_at FROM identities WHERE account_id=$1",
          [a.id],
        ),
        pool().query(
          "SELECT id,kind,value,enabled,cadence,reachable FROM destinations WHERE account_id=$1",
          [a.id],
        ),
        pool().query("SELECT * FROM connections WHERE account_id=$1", [a.id]),
        accountDeliveryHistory(a.id),
        walletReady(),
      ]);
      return json({
        account: { id: a.id, role: a.role, availableRoles:a.availableRoles },
        preferences: preferencesSchema.parse(a.preferences),
        identities: identities.rows,
        destinations: destinations.rows.map((d) => ({
          ...d,
          nextDelivery: d.enabled ? nextDelivery(d.cadence) : null,
        })),
        connections: connections.rows,
        deliveries: deliveries.rows,
        emailReady: emailReady(),
        walletReady: walletAvailable,
      });
    }
    const a = await currentAccount(r);
    if(path==='staff/analytics' && method==='GET'){requireScores(a!.role);return json(await analyticsAudit());}
    if(path==='staff/processing' && method==='GET'){
      requireScores(a!.role);return json({...await processingSnapshot(),sampleCount:(await pool().query('SELECT count(*)::int count FROM processing_samples')).rows[0].count});
    }
    if (path === "analytics" && method === "GET") {
      const edition = await latestEdition();
      if (edition && canScores(a!.role))
        edition.data.items = await publicRanked(edition.data.items);
      return json({
        health: await sourceHealth(),
        edition: scoreVisibility(edition, a!.role),
      });
    }
    if (method !== "GET") checkOrigin(r);
    if(path==='session/role'&&method==='POST'){
      const b=z.object({role:z.enum(roles)}).strict().parse(await body(r));
      if(!a!.availableRoles.includes(b.role))throw new HttpError(403,'This role is not available to your account.');
      const changed=await pool().query('UPDATE sessions SET active_role=$1 WHERE hash=$2 AND account_id=$3 AND expires_at>now() RETURNING hash',[b.role,hash(cookie(r,sessionName)),a!.id]);
      if(!changed.rowCount)throw new HttpError(401,'Sign in again to switch roles.');
      return json({ok:true,role:b.role});
    }
    if(path === "engagement" && method === "POST"){await rateLimit("engagement:"+a!.id,600);return json(await recordEngagement(a!.id,await body(r)));}
    if(path === "staff/coverage"){
      if(!canReview(a!.role))throw new HttpError(403,"Editorial review access required.");
      if(method==="GET"){
        const params=new URL(r.url).searchParams;
        const id=params.get('event');
        return json(id?await coverageHistory(id):await reviewDesk(params.get('sample')==='1'));
      }
      if(method==="POST"){
        if(!canApprove(a!.role))throw new HttpError(403,"Editorial approval required.");
        return json(await saveCoverage(a!.id,await body(r)));
      }
    }
    if(path === "staff/briefing-semantic-reviews") {
      requireScores(a!.role);
      if(method === "GET") return json(await briefingSemanticReviewQueue());
      if(method === "POST"){
        const decision=await body(r);
        if(fencedSemanticReview){
          const actorId=a!.id;
          const {ok}=await fencedSemanticReview({actorId,operationId:r.headers.get('idempotency-key'),decision,signal:r.signal,
            async authorize(){
              const confirmed=await currentAccount(r);
              if(!confirmed||confirmed.id!==actorId)throw new HttpError(403,'Editorial authority changed.');
              requireScores(confirmed.role);
            }});
          return json({ok});
        }
        const {ok,itemId}=await reviewBriefingSemantics(a!.id,decision);
        committedReview?.(itemId); // tx has committed the fingerprint-checked decision and audit row.
        return json({ok});
      }
    }
    if(path === "staff/translation-reviews") {
      requireScores(a!.role);
      if(method === "GET") return json(await translationReviewQueue());
      if(method === "POST") return json(await reviewTranslation(a!.id,await body(r)));
    }
    if(path === "staff/quality"){requireScores(a!.role);if(method === "GET")return json(await qualityQueue());if(method === "POST")return json(await saveQualityReview(a!.id,await body(r)));}
    if (path === "subscriptions/email" && method === "POST")
      return json(await subscribeDailyEmail(a!.id, await body(r)));
    if (path === "subscriptions" && method === "GET")
      return json(await deliverySettings(a!.id));
    if (path === "subscriptions" && method === "POST")
      return json(await saveSubscription(a!.id, await body(r)));
    if (path === "newspaper/draft" && method === "GET")
      return json(scoreVisibility(await getDraft(a!.id), a!.role));
    if (path === "newspaper/draft" && method === "POST")
      return json(
        scoreVisibility(await editDraft(a!.id, await body(r)), a!.role),
      );
    if (path === "newspaper/generate" && method === "POST") {
      await rateLimit("draft:" + a!.id, 10);
      return json(scoreVisibility(await generateDraft(a!.id), a!.role));
    }
    if (path === "newspaper/publish-draft" && method === "POST") {
      const b = z
        .object({ revision: z.number().int().min(0) })
        .parse(await body(r));
      return json(await publishDraft(a!.id, b.revision));
    }

    if (path === "staff/roles") {
      const authentication=await currentAuthentication(r);
      const shared=await sharedRolesForAccount(a!.id,authentication?.kind==='ethereum'?authentication.identity:null);
      if(shared.enrolled){if(!canManageAccess(a!.role))throw new HttpError(403,'Super-admin access required.');if(method==='GET')return json({centralized:true,managedAt:'https://roles.bittrees.org',grants:[]});throw new HttpError(409,'Manage shared staff assignments at https://roles.bittrees.org. Private newspaper ownership stays in News.');}
      if (!canManageAccess(a!.role))
        throw new HttpError(403, "Super-admin access required.");
      if (method === "GET")
        return json(
          (
            await pool().query(
              "SELECT kind,value,role,protected FROM news_role_grants ORDER BY protected DESC,value",
            )
          ).rows,
        );
      if (method === "POST") {
        const b = z
          .object({
            kind: z.enum(["email", "wallet"]),
            value: z.string().min(3).max(254),
            role: z.enum(roles),
          })
          .parse(await body(r));
        b.value = b.value.trim().toLowerCase();
        await tx(async (db) => {
          if (
            !(
              await db.query(
                "SELECT 1 FROM identities WHERE kind=$1 AND value=$2",
                [b.kind, b.value],
              )
            ).rowCount
          )
            throw new HttpError(
              400,
              "This identity must sign in and verify first.",
            );
          const saved = await db.query(
            "INSERT INTO news_role_grants(kind,value,role) VALUES($1,$2,$3) ON CONFLICT(kind,value) DO UPDATE SET role=$3,updated_at=now() WHERE NOT news_role_grants.protected RETURNING value",
            [b.kind, b.value, b.role],
          );
          if (!saved.rowCount)
            throw new HttpError(
              403,
              "Protected super-admin identities cannot be changed here.",
            );
          await db.query(
            "INSERT INTO news_staff_audit(id,actor,action,detail) VALUES($1,$2,'set_role',$3)",
            [randomUUID(), a!.id, JSON.stringify(b)],
          );
        });
        return json({ ok: true });
      }
    }
    if(path==='staff/flags'){
      if(!canApprove(a!.role))throw new HttpError(403,'Editor access required.');
      if(method==='GET'){
        const target=await resolveEditorialReference(pool(),url.searchParams.get('reference')||'');
        const r=await pool().query("SELECT 1 FROM news_reviews WHERE item_id=$1 AND briefing_cid IS NOT DISTINCT FROM $2 AND status='flagged'",[target.item_id,target.briefing_cid]);
        return json({flagged:!!r.rowCount});
      }
      if(method==='POST'){
        const b=z.object({reference:z.string().min(1).max(300),note:z.string().trim().max(2000).optional()}).strict().parse(await body(r));
        await tx(async db=>{
          const target=await resolveEditorialReference(db,b.reference);
          await db.query("INSERT INTO news_reviews(item_id,status,note,actor,briefing_cid) VALUES($1,'flagged',coalesce(nullif($4,''),'Flagged from the briefing page.'),$2,$3) ON CONFLICT(item_id) DO UPDATE SET status='flagged',briefing_cid=$3,actor=$2,note=CASE WHEN nullif($4,'') IS NULL THEN news_reviews.note ELSE news_reviews.note||E'\n\nFlag note: '||$4 END,updated_at=now()",[target.item_id,a!.id,target.briefing_cid,b.note||'']);
          await db.query("INSERT INTO news_staff_audit(id,actor,action,detail) VALUES($1,$2,'flag_briefing',$3)",[randomUUID(),a!.id,JSON.stringify({...target,note:b.note||null,actor_role:a!.role})]);
        });return json({ok:true,flagged:true});
      }
    }
    if(path==='staff/reviews/history'&&method==='GET'){
      if(!canReview(a!.role))throw new HttpError(403,'Editorial staff access required.');
      const target=await resolveEditorialReference(pool(),url.searchParams.get('reference')||'');
      const before=z.uuid().nullable().parse(url.searchParams.get('before'));
      const rows=(await pool().query(`SELECT id,actor,action,created_at,detail->>'status' status,detail->>'note' note,detail->>'briefing_cid' briefing_cid,detail->>'actor_role' actor_role FROM news_staff_audit WHERE action IN ('flag_briefing','review_article') AND detail->>'item_id'=$1 AND ($2::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM news_staff_audit WHERE id=$2 AND detail->>'item_id'=$1)) ORDER BY created_at DESC,id DESC LIMIT 51`,[target.item_id,before])).rows;
      const entries=rows.slice(0,50).map(row=>({...row,is_you:row.actor===a!.id,status:row.action==='flag_briefing'?'flagged':row.status}));
      return json({entries,next:rows.length>50?entries.at(-1)?.id:null});
    }
    if (path === "staff/reviews") {
      if (!canReview(a!.role))
        throw new HttpError(403, "Editorial staff access required.");
      if (method === "GET") {
        const reference=url.searchParams.get('reference');
        if(reference){const target=await resolveEditorialReference(pool(),reference);const review=(await pool().query('SELECT status,updated_at FROM news_reviews WHERE item_id=$1 AND briefing_cid IS NOT DISTINCT FROM $2',[target.item_id,target.briefing_cid])).rows[0];return json({...target,review_status:review?.status||null,review_updated_at:review?.updated_at||null});}
        return json((await pool().query("SELECT r.item_id,r.status,r.note,r.updated_at,r.briefing_cid,coalesce(v.document->>'title',i.title) title,i.url,s.cid current_cid FROM news_reviews r JOIN items i ON i.id=r.item_id LEFT JOIN story_documents s ON s.item_id=i.id LEFT JOIN briefing_versions v ON v.cid=r.briefing_cid WHERE i.owner_id IS NULL ORDER BY r.updated_at DESC LIMIT 100")).rows);
      }
      if (method === "POST") {
        const b = z
          .object({
            item_id: z.string().min(1).max(300),
            expected_cid:z.string().regex(/^b[a-z2-7]{30,120}$/).nullable().optional(),
            status: z.enum(["flagged", "reviewed", "approved"]),
            note: z.string().trim().max(2000).default(""),
          })
          .parse(await body(r));
        if (b.status === "approved" && !canApprove(a!.role))
          throw new HttpError(
            403,
            "Editor or administrator approval required.",
          );
        await tx(async (db) => {
          const target=await resolveEditorialReference(db,b.item_id);
          if(b.expected_cid!==undefined&&b.expected_cid!==target.briefing_cid)throw new HttpError(409,"The briefing changed. Look it up again before saving your review.");
          await db.query(
            "INSERT INTO news_reviews(item_id,status,note,actor,briefing_cid) VALUES($1,$2,$3,$4,$5) ON CONFLICT(item_id) DO UPDATE SET status=$2,note=$3,actor=$4,briefing_cid=$5,updated_at=now()",
            [target.item_id,b.status,b.note,a!.id,target.briefing_cid],
          );
          await db.query(
            "INSERT INTO news_staff_audit(id,actor,action,detail) VALUES($1,$2,'review_article',$3)",
            [randomUUID(), a!.id, JSON.stringify({...b,item_id:target.item_id,briefing_cid:target.briefing_cid,actor_role:a!.role})],
          );
        });
        return json({ ok: true });
      }
    }
    if (path === "ranking" && method === "GET")
      return json({
        profile: rankingSchema.parse(
          (
            await pool().query("SELECT ranking FROM accounts WHERE id=$1", [
              a!.id,
            ])
          ).rows[0].ranking,
        ),
        history: canScores(a!.role) ? await historyFor(a!.id) : [],
      });
    if (path === "ranking" && method === "POST") {
      const b = rankingSchema.parse(await body(r));
      await pool().query("UPDATE accounts SET ranking=$2 WHERE id=$1", [
        a!.id,
        JSON.stringify(b),
      ]);
      return json({ ok: true });
    }
    if (path === "ranking/refresh" && method === "POST") {
      await rateLimit("personal-refresh:" + a!.id, 5);
      await recordPersonalRankings(a!.id);
      return json({ ok: true });
    }
    if (path === "newspaper/publish" && method === "POST")
      return json(await publishPersonal(a!.id));
    if (path === "connections/share" && method === "POST") {
      const b = z
        .object({ id: z.uuid(), share: z.boolean() })
        .parse(await body(r));
      return json(await changeSourceSharing(a!.id, b.id, b.share));
    }
    if (path === "mcp/tokens" && method === "GET")
      return json({
        tokens: (
          await pool().query(
            "SELECT id,name,scopes,expires_at,last_used_at,validated_at FROM mcp_tokens WHERE account_id=$1 ORDER BY created_at DESC",
            [a!.id],
          )
        ).rows,
        audit: (
          await pool().query(
            "SELECT action,status,created_at FROM curation_audit WHERE account_id=$1 ORDER BY created_at DESC LIMIT 30",
            [a!.id],
          )
        ).rows,
      });
    if (path === "mcp/tokens" && method === "POST")
      return json(await createMcpToken(a!.id, await body(r)));
    if (path === "mcp/tokens" && method === "DELETE") {
      const b = z.object({ id: z.uuid() }).parse(await body(r));
      await pool().query(
        "DELETE FROM mcp_tokens WHERE id=$1 AND account_id=$2",
        [b.id, a!.id],
      );
      return json({ ok: true });
    }
    if (path === "newspaper" && method === "GET")
      return json(await newspaperSettings(a!.id));
    if (path === "newspaper" && method === "POST")
      return json(await saveNewspaper(a!.id, await body(r)));
    if (path === "newspaper/feeds/preview" && method === "POST") {
      const b = z.object({ id: z.uuid() }).parse(await body(r));
      if (!(await generationReady(a!.id)))
        throw new HttpError(
          403,
          "Connect and validate an AI connection with curation permission before generating a feed preview.",
        );
      const owned = await pool().query(
        "SELECT id FROM newspaper_feeds WHERE id=$1 AND account_id=$2",
        [b.id, a!.id],
      );
      if (!owned.rowCount) throw new HttpError(404, "Feed not found");
      await rateLimit("feed-preview:" + a!.id, 10);
      const edition = await buildPersonalEdition(a!.id);
      return json(
        scoreVisibility(
          {
            ...edition.feeds.find((f) => f.id === b.id),
            builtAt: edition.builtAt,
          },
          a!.role,
        ),
      );
    }
    if (path === "newspaper/feeds" && method === "POST")
      return json(await saveFeed(a!.id, await body(r)));
    if (path === "newspaper/feeds" && method === "DELETE") {
      const b = z.object({ id: z.uuid() }).parse(await body(r));
      const result = await pool().query(
        "DELETE FROM newspaper_feeds WHERE id=$1 AND account_id=$2 RETURNING id",
        [b.id, a!.id],
      );
      if (!result.rowCount) throw new HttpError(404, "Feed not found");
      return json({ ok: true });
    }
    if(path === "topic-settings" && method === "POST") {
      const b=z.object({preferences:preferencesSchema.pick({topics:true,interests:true,blocked:true,length:true}),blocks:readerFiltersSchema.pick({excludedTopics:true,excludedCountries:true,excludedRegions:true})}).parse(await body(r));
      // Blocking wins for legacy or conflicting input; unrelated settings stay untouched.
      b.preferences.topics=b.preferences.topics.filter(t=>!b.blocks.excludedTopics.includes(t));
      await validatePreferences(preferencesSchema.parse(b.preferences),a!.id);
      await pool().query("UPDATE accounts SET preferences=coalesce(preferences,'{}'::jsonb)||$2::jsonb,reader_filters=coalesce(reader_filters,'{}'::jsonb)||$3::jsonb WHERE id=$1",[a!.id,JSON.stringify(b.preferences),JSON.stringify(b.blocks)]);
      return json({ok:true});
    }
    if (path === "preferences" && method === "POST") {
      const p = preferencesSchema.parse(await body(r));
      await validatePreferences(p, a!.id);
      await saveAccountPreferences(a!.id,p);
      return json({ ok: true });
    }
    if ((path === "personal-feed" || path === "feed") && method === "GET") {
      const c = await accountCandidates(a!.id);
      return json(
        await publishedReaderItems(await withTranslations(
          scoreVisibility(
            await rankedItems(c.items, c.preferences, c.profile, a!.id),
            a!.role,
          ),
        )),
      );
    }
    if(path === "reader-order" && method === "POST"){
      const {ids}=z.object({ids:z.array(z.string().length(64)).max(2000)}).parse(await body(r));
      const items=(await pool().query(`SELECT ${rankingColumns} FROM items WHERE id=ANY($1::text[]) AND (owner_id IS NULL OR owner_id=$2)`,[ids,a!.id])).rows;
      const account=(await pool().query("SELECT preferences,ranking FROM accounts WHERE id=$1",[a!.id])).rows[0];
      const ranked=await rankedItems(items,preferencesSchema.parse(account.preferences),rankingSchema.parse(account.ranking||{}),a!.id,2000);
      return json(ranked.map(i=>i.id));
    }
    if(path === "reader-filters" && method === "GET")return json(readerFiltersSchema.parse((await pool().query("SELECT reader_filters FROM accounts WHERE id=$1",[a!.id])).rows[0].reader_filters));
    if(path === "reader-view-default" && method === "POST"){
      const view = readerFiltersSchema.pick({topics:true,countries:true,regions:true,hideRead:true})
        .extend({accountId:z.uuid()}).strict().parse(await body(r));
      if(view.accountId !== a!.id) throw new HttpError(409,"Your account changed. Refresh this view.");
      const {accountId,...choices}=view;
      await pool().query("UPDATE accounts SET reader_filters=coalesce(reader_filters,'{}'::jsonb)||$2::jsonb WHERE id=$1",[accountId,JSON.stringify(choices)]);
      return json({ok:true});
    }
    if(path === "reader-filters" && method === "POST"){
      const filters=readerFiltersSchema.parse(await body(r));
      await pool().query("UPDATE accounts SET reader_filters=$2 WHERE id=$1",[a!.id,JSON.stringify(filters)]);
      return json({ok:true});
    }
    if(path === "feedback" && method === "GET")return json(Object.fromEntries((await pool().query("SELECT item_id,value FROM article_feedback WHERE account_id=$1",[a!.id])).rows.map(r=>[r.item_id,r.value])));
    if(path === "feedback" && method === "POST"){
      const b=z.object({id:z.string().length(64),value:z.union([z.literal(-1),z.literal(0),z.literal(1)])}).parse(await body(r));
      await rateLimit("feedback:"+a!.id,120);
      const allowed=await pool().query("SELECT 1 FROM items i WHERE i.id=$1 AND (i.owner_id IS NULL OR i.owner_id=$2 OR EXISTS(SELECT 1 FROM connections c JOIN newspapers n ON n.account_id=c.account_id WHERE 'private:'||c.id::text=i.source_id AND c.share_public=true AND n.published=true))",[b.id,a!.id]);
      if(!allowed.rowCount)throw new HttpError(404,"Story not found");
      if(b.value===0)await pool().query("DELETE FROM article_feedback WHERE account_id=$1 AND item_id=$2",[a!.id,b.id]);
      else await pool().query("INSERT INTO article_feedback(account_id,item_id,value) VALUES($1,$2,$3) ON CONFLICT(account_id,item_id) DO UPDATE SET value=$3,updated_at=now()",[a!.id,b.id,b.value]);
      return json({ok:true});
    }
    if (path === "reading" && method === "GET")
      return json(
        (
          await pool().query(
            "SELECT item_id,is_read,saved FROM reading WHERE account_id=$1",
            [a!.id],
          )
        ).rows,
      );
    if (path === "saved" && method === "GET")
      return json(
        await publishedReaderItems(await withTranslations(
          (
            await pool().query(
              "SELECT i.* FROM reading r JOIN items i ON i.id=r.item_id WHERE r.account_id=$1 AND r.saved=true AND (i.owner_id IS NULL OR i.owner_id=$1) ORDER BY i.published_at DESC LIMIT 500",
              [a!.id],
            )
          ).rows,
        )),
      );
    if (path === "reading" && method === "POST") {
      const b = z
        .object({
          id: z.string().length(64),
          field: z.enum(["is_read", "saved"]),
          value: z.boolean(),
        })
        .parse(await body(r));
      const allowed = (
        await pool().query(
          "SELECT 1 FROM items WHERE id=$1 AND (owner_id IS NULL OR owner_id=$2)",
          [b.id, a!.id],
        )
      ).rowCount;
      if (!allowed) throw new HttpError(404, "Story not found");
      await pool().query(
        `INSERT INTO reading(account_id,item_id,${b.field}) VALUES($1,$2,$3) ON CONFLICT(account_id,item_id) DO UPDATE SET ${b.field}=$3`,
        [a!.id, b.id, b.value],
      );
      return json({ ok: true });
    }
    if (path === "destinations" && method === "POST") {
      const b = z
        .object({
          id: z.uuid(),
          enabled: z.boolean(),
          cadence: z.enum(["daily", "weekly", "monthly"]),
        })
        .parse(await body(r));
      await tx(async (d) => {
        const dest = (
          await d.query(
            "SELECT * FROM destinations WHERE id=$1 AND account_id=$2 FOR UPDATE",
            [b.id, a!.id],
          )
        ).rows[0];
        if (!dest) throw new HttpError(404, "Destination not found");
        if (
          b.enabled &&
          dest.kind === "wallet" &&
          (!(await walletReady()) || !dest.reachable)
        )
          throw new HttpError(
            409,
            "Wallet delivery awaits sender activation and an available XMTP inbox.",
          );
        if (b.enabled && dest.kind === "email" && !emailReady())
          throw new HttpError(409, "Email delivery is unavailable");
        await d.query(
          "UPDATE destinations SET enabled=$3,cadence=$4,revision=revision+1 WHERE id=$1 AND account_id=$2",
          [b.id, a!.id, b.enabled, b.cadence],
        );
        await d.query(
          "UPDATE deliveries SET status='cancelled' WHERE destination_id=$1 AND status='pending'",
          [b.id],
        );
      });
      return json({ ok: true });
    }
    if (path === "destinations" && method === "DELETE") {
      const b = z.object({ id: z.uuid() }).parse(await body(r));
      await pool().query(
        "DELETE FROM destinations WHERE id=$1 AND account_id=$2",
        [b.id, a!.id],
      );
      return json({ ok: true });
    }
    if (path === "connections" && method === "POST") {
      await rateLimit("feed:" + a!.id, 5);
      return json(await addPersonalSource(a!.id, await body(r)));
    }
    if (path === "connections" && method === "DELETE") {
      const b = z.object({ id: z.uuid() }).parse(await body(r));
      return json(await changeSourceSharing(a!.id, b.id, false, true));
    }
    if (path === "account" && method === "DELETE") {
      accountDeletionSchema.parse(await body(r));
      await tx(async d=>{
        await d.query("DELETE FROM ranking_history WHERE owner_key=$1",[a!.id]);
        await d.query("DELETE FROM accounts WHERE id=$1",[a!.id]);
      });
      return json({ ok: true }, 200, {
        "Set-Cookie": setCookie(sessionName, "", 0),
      });
    }
    throw new HttpError(404, "Not found");
  } catch (e) {
    if (e instanceof z.ZodError)
      return json({ error: "Please check the supplied fields." }, 400);
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(
      "[news]",
      e instanceof Error ? e.message : "Unexpected error",
    );
    return json(
      { error: "This operation could not be completed. Please try again." },
      503,
    );
  }
}
