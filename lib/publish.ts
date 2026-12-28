import { withTranslations } from "./translation";
import { publicRanked } from "./ranking";
import { pool, tx } from "./db";
import { sourceHealth } from "./source-health";
import { edit, diverse } from "./editor";
import type { Edition, Item } from "./model";
import type {ReaderDb} from './public-reader-snapshot';
export function slotFor(now = new Date()) {
  const h = now.getUTCHours();
  const slot = h < 8 ? 7 : h < 12 ? 11 : 19;
  const at = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      slot,
      57,
    ),
  );
  return { id: at.toISOString().slice(0, 16), at };
}
export async function prepare(now = new Date()) {
  const slot = slotFor(now);
  const claimed = await pool().query(
    "INSERT INTO jobs(id,status) VALUES($1,'running') ON CONFLICT(id) DO UPDATE SET status='running',started_at=now() WHERE jobs.status='failed' OR jobs.status='running' AND jobs.started_at<now()-interval '10 minutes' RETURNING id",
    ["prepare:" + slot.id],
  );
  if (!claimed.rowCount) return { skipped: true };
  try {
    const health = await sourceHealth();
    const stats = {ok:health.healthy,failed:health.unavailable};
    const rows = (
      await pool().query(
        "SELECT * FROM items WHERE owner_id IS NULL AND (published_at>now()-interval '72 hours' OR kind='podcast' AND published_at>now()-interval '7 days') ORDER BY published_at DESC LIMIT 500",
      )
    ).rows as Item[];
    const articles = await publicRanked(
        rows.filter((i) => i.kind !== "podcast"),
      ),
      pods = rows
        .filter((i) => i.kind === "podcast")
        .filter(
          (i, n, a) => a.findIndex((x) => x.source_id === i.source_id) === n,
        )
        .slice(0, 24);
    if (process.env.EDITOR_WORKER === "true") {
      await pool().query(
        "INSERT INTO editor_jobs(id,publish_at,payload) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",
        [
          slot.id,
          slot.at,
          JSON.stringify({
            items: articles.slice(0, 36),
            podcasts: pods,
            stats,
          }),
        ],
      );
      await pool().query(
        "UPDATE jobs SET status='done',finished_at=now(),detail=$2 WHERE id=$1",
        [
          "prepare:" + slot.id,
          JSON.stringify({ ...stats, queuedForEditor: true }),
        ],
      );
      return { id: slot.id, ...stats, queuedForEditor: true };
    }
    const result = await edit(articles);
    await withTranslations([...result.items, ...pods]);
    if (!result.items.length) throw Error("No fresh stories available");
    for (const i of result.items)
      if (i.summary)
        await pool().query(
          "UPDATE items SET summary=$2,summary_kind=$3 WHERE id=$1",
          [i.id, i.summary, i.summary_kind],
        );
    await writeFallbackEdition(pool(),slot,result,pods,stats);
    return { id: slot.id, ...stats, mode: result.mode };
  } catch (e) {
    await pool().query(
      "UPDATE jobs SET status='failed',finished_at=now(),detail=$2 WHERE id=$1",
      [
        "prepare:" + slot.id,
        JSON.stringify({
          error: e instanceof Error ? e.message : "Generation failed",
        }),
      ],
    );
    throw e;
  }
}
// The fallback result and terminal job status can use the caller's existing
// connection. No ranking, provider calls or publication happen here.
export async function writeFallbackEdition(db:Pick<ReturnType<typeof pool>,'query'>,
 slot:ReturnType<typeof slotFor>,result:Awaited<ReturnType<typeof edit>>,pods:Item[],stats:{ok:number;failed:number},requireInsert=false){
    const edition=await db.query(
      "INSERT INTO editions(id,publish_at,brief,data) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING RETURNING id",
      [
        slot.id,
        slot.at,
        result.brief,
        JSON.stringify({
          items: [...result.items, ...pods],
          mode: result.mode,
          feedsOk: stats.ok,
          feedsFailed: stats.failed,
        }),
      ],
    );
    if(requireInsert&&edition.rowCount!==1)throw Error('Fallback edition already exists');
    await db.query(
      "UPDATE jobs SET status='done',finished_at=now(),detail=$2 WHERE id=$1",
      ["prepare:" + slot.id, JSON.stringify(stats)],
    );
}

export async function publish() {
  return tx(async (d) => {
    const r = await d.query(
      "UPDATE editions SET published_at=now() WHERE published_at IS NULL AND publish_at<=now() RETURNING id",
    );
    return { published: r.rows.map((x) => x.id) };
  });
}
export async function latestEdition(id?: string,db?:ReaderDb): Promise<Edition | null> {
  const read=db??pool();
  const r = id
    ? await read.query(
        "SELECT * FROM editions WHERE id=$1 AND published_at IS NOT NULL",
        [id],
      )
    : await read.query(
        "SELECT * FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1",
      );
  const edition = r.rows[0];
  if (!edition) return null;
  // Stored edition snapshots may predate translation review.
  return {...edition,data:{...edition.data,items:edition.data.items.map((item:Item)=>({
    ...item,translation:undefined,translation_key:undefined,
    translation_status:undefined,translation_reviewed:false,
  }))}};
}
