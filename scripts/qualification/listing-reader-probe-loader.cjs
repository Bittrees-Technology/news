// Only the isolated Next qualification config uses this loader.
module.exports = function listingReaderProbeLoader(source) {
 const replacements = [
  [
   "type Batch={entries:any[];next:string|null;snapshot:string;selectedId?:string};",
   `type Batch={entries:any[];next:string|null;snapshot:string;selectedId?:string};
function listingReaderProbe(event:string,mode:string){
 if(typeof window==='undefined')return;
 const scope=window as Window & {__newsReaderProbe?:Array<{event:string;mode:string}>};
 const events=scope.__newsReaderProbe??=[];
 if(events.length<40)events.push({event,mode});
}
listingReaderProbe('module','shared');`,
  ],
  [
   " useEffect(()=>{\n  let active=true,version=0,pending=false;",
   " useEffect(()=>{\n  const probeMode=listingId?'release':'legacy';listingReaderProbe('readingEffect',probeMode);\n  let active=true,version=0,pending=false;",
  ],
  [
   "const session=await call('session');const value=await loadReading(!!session.account);\n    if(active&&request===version){setSigned",
   "listingReaderProbe('sessionStart',probeMode);const session=await call('session');listingReaderProbe('sessionComplete',probeMode);const value=await loadReading(!!session.account);listingReaderProbe('readingComplete',probeMode);if(active&&request===version){listingReaderProbe('readingCommit',probeMode);setSigned",
  ],
  [
   "catch{if(active&&request===version){setError('Could not load read and save controls.');setReady(false);}}",
   "catch{listingReaderProbe('readingError',probeMode);if(active&&request===version){setError('Could not load read and save controls.');setReady(false);}}",
  ],
  [
   " async function advance(id:string,mark:boolean){",
   " async function advance(id:string,mark:boolean){\n  listingReaderProbe('advance',listingId?'release':'legacy');",
  ],
 ];
 if (!source.startsWith("'use client';")) throw Error('Reader client directive did not match');
 for (const [needle, replacement] of replacements) {
  if (source.split(needle).length !== 2) throw Error('Reader fixture changed at ' + needle.slice(0, 60));
  source = source.replace(needle, replacement);
 }
 return source;
};
