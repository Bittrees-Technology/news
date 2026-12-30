// The full CID remains authoritative. The short suffix is a database-checked alias.
export const briefingCidPattern='^b[a-z2-7]{30,120}$';
const briefingCidExpression=new RegExp(briefingCidPattern);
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
