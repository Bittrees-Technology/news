const origin = 'https://news.bittrees.org';
const itemId = /^[a-f0-9]{64}$/;

export type BriefingListingNavigation = {
 listing: string;
 next: string | null;
};

function stepPath(path: unknown): URL | null {
 if(typeof path!=='string'||!path.startsWith('/api/briefings?')||path.length>400)return null;
 const value=new URL(path,origin);
 return value.origin===origin&&value.pathname==='/api/briefings'&&!value.hash&&
  ['listing','before','proof','position'].every(key=>value.searchParams.getAll(key).length===1)&&
  [...value.searchParams.keys()].length===4?value:null;
}

export async function fetchBriefingListingStep(
 path:string,listing:string,snapshot:string,currentId:string,fetcher:typeof fetch=fetch
){
 const target=stepPath(path);
 if(!target||target.searchParams.get('listing')!==listing)throw Error('Invalid briefing continuation');
 const response=await fetcher(path,{cache:'no-store',redirect:'error'});
 if(response.status===404||response.status===409)return {kind:'restart'} as const;
 if(!response.ok)throw Error('Briefing continuation temporarily unavailable');
 const result=await response.json();
 const next=stepPath(result?.next);
 if(result?.listing!==listing||result.snapshot!==snapshot||result.request!==path||
    !itemId.test(result.item?.id)||result.item.id===currentId||
    (result.next!==null&&(!next||next.searchParams.get('listing')!==listing||result.next===path))){
  throw Error('Invalid briefing continuation response');
 }
 return {kind:'item',item:result.item,next:result.next as string|null} as const;
}
