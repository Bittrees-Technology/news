import type {Edition} from './model';
import {unstable_cache} from 'next/cache';
import {pool} from './db';
import {displayedTopThree,publicLeadCandidates} from './top-three-public';
import {globalEdition} from './top-three';
import {feedDisplays,publicFeedPage,publicFeedWindow} from './public-feed';
import {feedOrder} from './feed-order';
type HomeEdition = Omit<Edition,'data'> & {
 prepared_at:string;
 data:Omit<Edition['data'],'items'>|null;
};

// The live feed replaces the stored item list. Keep the edition shell and
// require the same array shape as latestEdition before composing the page.
async function latestHomeEdition(){
 const {rows}=await pool().query<HomeEdition>(`SELECT id,publish_at,prepared_at,published_at,brief,
  CASE WHEN jsonb_typeof(data->'items')='array' THEN data-'items' END AS data
  FROM editions WHERE published_at IS NOT NULL ORDER BY publish_at DESC LIMIT 1`);
 const edition=rows[0];
 if(edition?.data===null)throw new Error('Published edition is missing its item list');
 return edition;
}

// Public editorial data only. Session verification and preferences remain outside.
export const publicHome=unstable_cache(async():Promise<Edition|null>=>{
 const snapshot=new Date().toISOString();
 const [edition,ranking,window]=await Promise.all([latestHomeEdition(),publicLeadCandidates(globalEdition,new Date(snapshot)),publicFeedWindow(snapshot,null,'all',true)]);
 if(!edition)return null;
 const [rankedDisplay,feedDisplay]=await feedDisplays([ranking.shortlist,window.slice(0,120)]);
 const leads=displayedTopThree(globalEdition,ranking,rankedDisplay).items;
 const batch=publicFeedPage(window,feedDisplay,snapshot);
 const leadIds=leads.map(i=>i.id);
 return JSON.parse(JSON.stringify({...edition,data:{...edition.data,items:feedOrder([...leads,...batch.items],leadIds)},feedPage:{next:batch.next,snapshot,leadIds,balanced:true}}));
},['public-home-v6'],{revalidate:30});
