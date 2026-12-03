import {createHash, timingSafeEqual} from 'node:crypto';

type Channel = 'wire' | 'rss';
type Snapshot = {body:string; etag:string; servedAt:number};
const opens = Date.parse('2026-12-04T07:13:55.188Z');
const expires = Date.parse('2026-12-06T08:47:15Z');
const maxAge = 10 * 60 * 1000;
// At most two retained strings, each at most 384 KiB of UTF-16 content.
const maxUnits = 192 * 1024;
const privateHeaders = {
  'Cache-Control':'private, no-store',
  'Vercel-CDN-Cache-Control':'no-store',
  'X-Robots-Tag':'noindex, nofollow',
};

export class ServedFeedProbe {
  private latest: Partial<Record<Channel,Snapshot>> = {};

  constructor(private readonly tokenDigest:Buffer) {}

  remember(channel:Channel, body:string, etag:string, now:number) {
    if (now < opens || now >= expires || body.length > maxUnits) {
      delete this.latest[channel];
      return;
    }
    this.latest[channel] = {body, etag, servedAt:now};
  }

  read(channel:Channel, authorization:string|null, now:number) {
    if (now >= expires) this.latest = {};
    const token = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? '')?.[1];
    if (now < opens || now >= expires || !token ||
        !timingSafeEqual(createHash('sha256').update(token).digest(),this.tokenDigest)) {
      return new Response(null,{status:404,headers:privateHeaders});
    }
    const snapshot = this.latest[channel];
    const headers = {...privateHeaders,'X-TBN-Audit':'served-v1','X-TBN-Audit-Channel':channel};
    if (!snapshot || now < snapshot.servedAt || now - snapshot.servedAt > maxAge) {
      delete this.latest[channel];
      return new Response(null,{status:204,headers});
    }
    return new Response(snapshot.body,{headers:{
      ...headers,
      'Content-Type':channel === 'wire' ? 'application/json; charset=utf-8' : 'application/rss+xml; charset=utf-8',
      'X-TBN-Audit-Served-At':new Date(snapshot.servedAt).toISOString(),
      'X-TBN-Audit-ETag':snapshot.etag,
    }});
  }
}

export const servedFeedProbe = new ServedFeedProbe(Buffer.from('9e0cd2dea51c53638de73413a504d22701081df058eb951123e71c0482b115dc','hex'));
