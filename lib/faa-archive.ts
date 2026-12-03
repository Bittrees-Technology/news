import type {Source} from './catalog';
import {safeFetchResponse} from './safe-fetch';

export function faaArchiveDates(now:Date, lastSuccess?:string|Date) {
  const today = now.toISOString().slice(0,10);
  if (lastSuccess && new Date(lastSuccess).toISOString().slice(0,10) === today) return [today];
  return [today,new Date(+now-86_400_000).toISOString().slice(0,10)];
}

export async function fetchFaaArchive(s:Source, now:Date, lastSuccess?:string|Date) {
  const pages:string[] = [];
  let bytes = 0;
  // Include yesterday once after midnight or a collection gap. Never use an
  // HTTP validator from another date against today's archive page.
  for (const date of faaArchiveDates(now,lastSuccess)) {
    const url = new URL(s.url);
    url.searchParams.set('date',date);
    const response = await safeFetchResponse(url.href,s.maxResponseBytes);
    if (!/GROUND STOPS/i.test(response.body) || !/GROUND DELAY PROGRAMS/i.test(response.body)) {
      throw Error('FAA advisory archive is unavailable');
    }
    pages.push(response.body);
    bytes += response.bytes;
  }
  return {body:pages.join('\n'),bytes,etag:null,lastModified:null,notModified:false};
}
