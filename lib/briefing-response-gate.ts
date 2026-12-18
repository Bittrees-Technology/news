import {createBriefingReleaseReader,type ReleaseDependency} from './briefing-release-reader';

// A response decision, never a cached permission or an alternative SQL reader.
// This must finish before Next can start its loading/HTML stream.
export async function briefingResponseGate(id:string,dependency:ReleaseDependency|undefined):Promise<200|404|503>{
 if(!dependency)return 503;
 try{
  const read=await createBriefingReleaseReader(dependency).read(id);
  if(!read.item)return 404;
  await read.confirm();
  return 200;
 }catch{return 503;}
}
