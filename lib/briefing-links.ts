// The full CID remains authoritative. The short suffix is a database-checked alias.
export const briefingCidRules={
 prefix:'b',alphabet:'abcdefghijklmnopqrstuvwxyz234567',minBytes:31,maxBytes:121,
} as const;
const {prefix,alphabet,minBytes,maxBytes}=briefingCidRules;
const briefingCidExpression=new RegExp(`^${prefix}[${alphabet}]{${minBytes-1},${maxBytes-1}}$`);
export const validBriefingCid=(cid:string)=>briefingCidExpression.test(cid);
export function briefingShortId(cid:string){
 if(!validBriefingCid(cid))throw Error('Invalid briefing CID');
 return cid.slice(-12);
}
export function briefingPathForLocator(itemId:string|null,shortId:string|null){
 if(shortId!==null)return `/briefings/${shortId}`;
 if(itemId===null)throw Error('Invalid briefing CID');
 return `/story/${itemId}`;
}
export function briefingPath(item:{id:string;cid?:string|null}){
 return briefingPathForLocator(item.id,item.cid?briefingShortId(item.cid):null);
}
