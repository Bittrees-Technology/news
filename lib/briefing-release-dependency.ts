import type {ReleaseDependency} from './briefing-release-reader';

// The sole server-owned integration boundary. No transport, identity, key or mirror
// is installed. A separate owner review must bind this to current fenced News authority
// and bounded pinned-only reads. Missing configuration must never select SQL fallback.
export function briefingReleaseDependency():ReleaseDependency|undefined{return undefined;}
