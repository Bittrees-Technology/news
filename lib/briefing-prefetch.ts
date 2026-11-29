import type {ReadingState} from './reading-sync';

// Fetch the next batch while the reader still has several briefings available.
// An exhausted or unusable batch stops automatic requests until the reader asks.
export function shouldPrefetchBriefings(options:{ready:boolean;loading:boolean;next:string|null;error:string;emptyBatch:boolean;visible:number}) {
 return options.ready && !options.loading && !!options.next && !options.error && !options.emptyBatch && options.visible<=4;
}
export function hasNewUnreadBriefing(entries:{id:string}[],items:{id:string}[],reading:ReadingState,skipped:string[]) {
 const existing=new Set(items.map(i=>i.id)),dismissed=new Set(skipped);
 return entries.some(i=>!existing.has(i.id)&&!dismissed.has(i.id)&&!reading[i.id]?.is_read);
}
