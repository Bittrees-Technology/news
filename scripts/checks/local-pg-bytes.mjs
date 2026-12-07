// Test instrumentation for a single dedicated, already-authenticated local socket.
// Record counts only. No SQL values, emails, bodies, credentials or packet captures.
import assert from 'node:assert/strict';
export function wireMeter(client){
 const con=client.connection,socket=con.stream;
 assert.equal(socket.remoteAddress,undefined,'Unix socket expected');
 let active=false,rows=0,payload=0,rowFrames=0;
 const onRow=m=>{if(active){
  rows++;rowFrames+=1+m.length; // message tag plus int32 length (length already includes that int32)
  payload+=m.length-4-2-4*m.fieldCount;
 }};
 con.on('dataRow',onRow);
 return {
 async query(sql,args){
  assert.ok(!active,'Queries must be serialized on this measured connection');
  const startRead=socket.bytesRead,startWrite=socket.bytesWritten;
  active=true;rows=payload=rowFrames=0;
  try{
   const result=await client.query(sql,args);
   return {result,bytes:{queries:1,rows,fieldBytes:payload,dataRowBytes:rowFrames,serverBytes:socket.bytesRead-startRead,clientBytes:socket.bytesWritten-startWrite}};
  }finally{active=false;}
 },
 close(){con.off('dataRow',onRow);}
 };
}
export const emptyBytes=()=>({queries:0,rows:0,fieldBytes:0,dataRowBytes:0,serverBytes:0,clientBytes:0});
export function addBytes(sum,v){for(const k of Object.keys(sum))sum[k]+=v[k];}
