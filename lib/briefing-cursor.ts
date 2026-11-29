// Keep PostgreSQL's microseconds. Converting to a JS Date can skip stories at a page boundary.
const cursorPattern=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)~([a-f0-9]{64})$/;
export const briefingItemId=(value:string)=>/^[a-f0-9]{64}$/.test(value);
export function parseBriefingCursor(value:string){
 const match=cursorPattern.exec(value);
 if(!match)return null;
 const time=new Date(match[1]);
 if(!Number.isFinite(time.valueOf())||time.toISOString()!==match[1].slice(0,23)+'Z')return null;
 return {time:match[1],id:match[2]};
}
export const validBriefingCursor=(value:string)=>briefingItemId(value)||!!parseBriefingCursor(value);
export const briefingCursor=(item:{briefing_published_at:string;id:string})=>item.briefing_published_at+'~'+item.id;
export function olderBriefingsPath(before:string,snapshot?:string){
 const query=new URLSearchParams({before});
 if(snapshot)query.set('snapshot',snapshot);
 return '/briefings?'+query;
}
