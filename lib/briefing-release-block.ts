import {createHash} from 'node:crypto';

// Released Acer import profile: CIDv1, DAG-PB, SHA2-256, inline UnixFS file.
// This accepts original file bytes, never JSON reserialization or a remote gateway URL.
const alphabet='abcdefghijklmnopqrstuvwxyz234567';
export const maximumReleaseFileBytes=60*1024;
function base32(bytes:Uint8Array){
 let value=0,bits=0,result='';
 for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;result+=alphabet[(value>>>bits)&31];}}
 return bits?result+alphabet[(value<<(5-bits))&31]:result;
}
function cidBytes(cid:string){
 if(!/^b[a-z2-7]{58}$/.test(cid))throw Error('Unsupported release CID');
 let value=0,bits=0;const bytes:number[]=[];
 for(const letter of cid.slice(1)){value=(value<<5)|alphabet.indexOf(letter);bits+=5;if(bits>=8){bits-=8;bytes.push((value>>>bits)&255);}}
 const raw=Buffer.from(bytes);
 if(raw.length!==36||raw.readUInt32BE(0)!==0x01701220||'b'+base32(raw)!==cid)throw Error('Noncanonical release CID');
 return raw;
}
function varint(value:number){
 const bytes:number[]=[];while(value>=128){bytes.push(128|(value&127));value>>>=7;}return Buffer.from([...bytes,value]);
}
function field(tag:number,bytes:Buffer){return Buffer.concat([Buffer.from([tag]),varint(bytes.length),bytes]);}
export function verifyReleaseFile(cid:string,body:Buffer){
 if(!Buffer.isBuffer(body)||body.length>maximumReleaseFileBytes)throw Error('Oversized release file');
 const unixfs=Buffer.concat([Buffer.from([8,2]),field(18,body),Buffer.from([24]),varint(body.length)]);
 const block=field(10,unixfs);
 if(!createHash('sha256').update(block).digest().equals(cidBytes(cid).subarray(4)))throw Error('Release CID mismatch');
 return Buffer.from(body);
}
