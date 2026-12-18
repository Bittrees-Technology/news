// Evidence gate only; absence of a marker is not evidence that a body was captured.
export const approvedMarker='Synthetic approved English briefing';
export function appendCapture(row,bytes){
 const chunk=Buffer.from(bytes),prior=row.captureTail||Buffer.alloc(0),joined=Buffer.concat([prior,chunk]);
 row.captureBytes=(row.captureBytes||0)+chunk.length;
 row.markerSeen=!!row.markerSeen||joined.includes(Buffer.from(approvedMarker));
 row.captureTail=joined.subarray(Math.max(0,joined.length-Buffer.byteLength(approvedMarker)+1));
}
export function captureBody(row,bytes,source='getResponseBody'){
 row.captureTail=Buffer.alloc(0);row.captureBytes=0;appendCapture(row,bytes);
 row.bodyCaptured=true;row.captureSource=source;row.approvedTitle=!!row.markerSeen;
}
export function cleanFailure(row,expectedStatus){
 return !!row.requestId&&row.status===expectedStatus&&row.terminal==='finished'&&row.bodyCaptured===true&&row.markerSeen===false&&!row.redirected;
}
export function assessRequests(rows){
 const evidence=rows.map(row=>({requestId:row.requestId,status:row.status,terminal:row.terminal||'unknown',body:row.bodyCaptured?'captured':row.bodyUnavailable?'unreadable':'unknown',delivery:row.fromDiskCache||row.fromServiceWorker?'cache':'network',phase:row.requestPhase,markerSeen:!!row.markerSeen,clean:cleanFailure(row,row.requestPhase==='expired-authority-resume'?503:row.status===410?410:404)}));
 return {passed:evidence.length>0&&evidence.every(r=>r.clean),evidence,unknown:evidence.filter(r=>!r.clean&&!r.markerSeen),markers:evidence.filter(r=>r.markerSeen)};
}
export function publicEvidence(row){return Object.fromEntries(Object.entries(row).filter(([key])=>!['captureTail','streamPending','streamSetup'].includes(key)));}
