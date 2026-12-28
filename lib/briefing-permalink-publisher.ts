import { createHash, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { manifestDomain, referenceDomain, releaseCanonical, releaseDigest,
  createBriefingReleaseReader, type ReleasedPermalink, type ReleaseTransport } from './briefing-release-reader';
import { maximumReleaseFileBytes, verifyReleaseFile } from './briefing-release-block';

// Adapter seam for one anonymous permalink. The owner must supply a linearizable
// source observation, atomic install and private staging with independent custody.
// This module has no database, network, environment or production route binding.
type Display = NonNullable<ReleasedPermalink['item']>;
type Approved = { status: 'approved'; epoch: number; policyDigest: string; publicationId: string;
  revision: number; sourceRevision: string; display: Display };
type Withdrawn = { status: 'withheld'; epoch: number; policyDigest: string };
type PublicDecision = Withdrawn | { status: 'approved'; epoch: number; policyDigest: string; approvalDigest: string };
type Installed = { epoch: number; policyDigest: string; approvalDigest: string; releaseId: string;
  manifestCid: string; manifestDigest: string; displayCid: string };
type File = { cid: string; body: Buffer };
type StageAttempt = {releaseId: string; epoch: number; approvalDigest: string; policyDigest: string;
  expectedPreviousReleaseId: string | null; assertCurrent: (signal: AbortSignal) => Promise<void>};
type Stage = { receipt: string; read(cid: string, maximumBytes: number): Promise<Buffer | null> };
type Custodian = {
  // The actual deployment must attest these represent independently operated stores.
  id: string;
  stage(files: readonly File[], attempt: StageAttempt): Promise<Stage>;
  readInstalled(releaseId: string, cid: string, maximumBytes: number, signal: AbortSignal): Promise<Buffer | null>;
};
type Observation = { decision: PublicDecision; installed: Installed | null; observedAt: number };
type Source = {
  observe(shortId: string, signal?: AbortSignal): Promise<Observation>;
  readApprovedProjection(shortId: string): Promise<Approved | null>;
  installIfCurrent(shortId: string, proposed: Installed, expectedReleaseId: string | null, receipts: readonly string[]): Promise<boolean>;
};

// Generate the same inline UnixFS file CID verified by the #74 decoder.
function file(body: Buffer): File {
  if (!body.length || body.length > maximumReleaseFileBytes) throw Error('Unsupported projection size');
  const varint = (n: number) => {
    const bytes = [];
    for (; n >= 128; n >>>= 7) bytes.push(128 | (n & 127));
    return [...bytes, n];
  };
  const unix = Buffer.concat([Buffer.from([8, 2, 18, ...varint(body.length)]), body, Buffer.from([24, ...varint(body.length)])]);
  const block = Buffer.concat([Buffer.from([10, ...varint(unix.length)]), unix]);
  const raw = Buffer.concat([Buffer.from([1, 0x70, 0x12, 0x20]), createHash('sha256').update(block).digest()]);
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let value = 0, bits = 0, cid = 'b';
  for (const byte of raw) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; cid += alphabet[(value >>> bits) & 31]; }
  }
  if (bits) cid += alphabet[(value << (5 - bits)) & 31];
  verifyReleaseFile(cid, body);
  return { cid, body };
}

const issuer = 'https://news.bittrees.org';
const audience = 'news:anonymous-briefing-reader';
const sha = /^[a-f0-9]{64}$/;
const alias = /^(?:[a-z2-7]{12}|[a-z2-7]{20})$/;
export const digestApproval = (decision: Approved) => releaseDigest(releaseCanonical(decision));
const sameApproval = (decision: Extract<PublicDecision, { status: 'approved' }>, installed: Installed) => installed.epoch === decision.epoch &&
  installed.policyDigest === decision.policyDigest && installed.approvalDigest === decision.approvalDigest;

export function createPermalinkPublisher({ shortId, signingKey, source, primary, mirror, clock = Date.now, recordServed }: {
  shortId: string; signingKey: KeyObject; source: Source; primary: Custodian; mirror: Custodian;
  clock?: () => number; recordServed?: ReleaseTransport['recordServed'];
}) {
  if (!alias.test(shortId) || signingKey.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519' ||
      !primary.id || !mirror.id || primary.id === mirror.id) throw Error('Invalid publisher binding');
  const verifyingKey = createPublicKey(signingKey);
  const publicKey = verifyingKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyId = releaseDigest(verifyingKey.export({ type: 'spki', format: 'der' }));
  const encode = (value: unknown, domain: string) => Buffer.from(JSON.stringify({ value, keyId,
    signature: sign(null, Buffer.from(domain + releaseCanonical(value)), signingKey).toString('base64') }));
  function checkFresh(observedAt: number) {
    const now = clock();
    if (!Number.isSafeInteger(observedAt) || observedAt > now || now - observedAt >= 1000) throw Error('Stale source observation');
  }
  const reference = (nonce: string, decision: PublicDecision, installed: Installed | null, issuedAt: number) => {
    checkFresh(issuedAt);
    if (!Number.isSafeInteger(decision.epoch) || decision.epoch < 1 || !sha.test(decision.policyDigest)) throw Error('Invalid authority');
    return encode({ version: 1, kind: 'news-current-permalink', issuer, audience, shortId, nonce,
      status: installed ? 'published' : 'withheld', epoch: decision.epoch, policyDigest: decision.policyDigest,
      manifestCid: installed?.manifestCid ?? null, manifestDigest: installed?.manifestDigest ?? null,
      releaseId: installed?.releaseId ?? null, matchCount: installed ? 1 : 0, issuedAt, expiresAt: issuedAt + 1000 }, referenceDomain);
  };
  const transport: ReleaseTransport = {
    async current(request, signal) {
      if (request.shortId !== shortId || signal.aborted) throw Error('Invalid authority request');
      const { decision, installed, observedAt } = await source.observe(shortId, signal);
      checkFresh(observedAt);
      if (signal.aborted) throw Error('Expired authority request');
      if (decision.status === 'withheld') return reference(request.nonce, decision, null, observedAt);
      if (decision.status !== 'approved' || !installed || !sameApproval(decision, installed)) throw Error('Current release unavailable');
      return reference(request.nonce, decision, installed, observedAt);
    },
    async pinnedFile(cid, lease, { maximumBytes, signal }) {
      const { decision, installed, observedAt } = await source.observe(shortId, signal);
      checkFresh(observedAt);
      if (signal.aborted || decision.status !== 'approved' || !installed || !sameApproval(decision, installed) ||
          lease.releaseId !== installed.releaseId || lease.epoch !== installed.epoch ||
          (cid !== installed.manifestCid && cid !== installed.displayCid)) throw Error('Pin lease unavailable');
      for (const store of [primary, mirror]) {
        if (signal.aborted) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const attempt = new AbortController();
        const abort = () => attempt.abort();
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        try {
          const bytes = await Promise.race([store.readInstalled(lease.releaseId, cid, maximumBytes, attempt.signal),
            new Promise<null>(resolve => { timer = setTimeout(() => { attempt.abort(); resolve(null); }, 350); })]);
          if (!signal.aborted && bytes && bytes.length <= maximumBytes) return verifyReleaseFile(cid, bytes);
        } catch { /* The other exact custodian can still satisfy the same lease. */ }
        finally { clearTimeout(timer); attempt.abort(); signal.removeEventListener('abort', abort); }
      }
      throw Error('Verified custody unavailable');
    },
    ...(recordServed ? { recordServed } : {}),
  };
  return {
    dependency: { publicKey, clock, transport },
    async publish() {
      const { decision: observed, installed, observedAt } = await source.observe(shortId);
      checkFresh(observedAt);
      if (observed.status !== 'approved') return null;
      if (installed && sameApproval(observed, installed)) return installed;
      const decision = await source.readApprovedProjection(shortId);
      if (decision?.status !== 'approved' || decision.epoch !== observed.epoch ||
          decision.policyDigest !== observed.policyDigest || digestApproval(decision) !== observed.approvalDigest) return null;
      const { display, publicationId, revision, sourceRevision, epoch, policyDigest } = decision;
      const approvalDigest = observed.approvalDigest;
      const displayFile = file(Buffer.from(JSON.stringify({ version: 1, kind: 'approved-news-briefing',
        id: display.id, cid: display.cid, revision, publicationId, sourceRevision, display })));
      // Ed25519 signatures and display bytes are deterministic for this exact
      // source decision. Bind custody retry to the same install identity.
      const expectedPreviousReleaseId = installed?.releaseId ?? null;
      const hash = releaseDigest(releaseCanonical(['news-permalink-stage-v1', keyId, shortId,
        epoch, policyDigest, approvalDigest, expectedPreviousReleaseId]));
      const releaseId = `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
      const attempt: StageAttempt = {releaseId, epoch, approvalDigest, policyDigest, expectedPreviousReleaseId,
        async assertCurrent(signal) {
          signal.throwIfAborted();
          const fresh = await source.observe(shortId, signal);
          signal.throwIfAborted();
          checkFresh(fresh.observedAt);
          if (fresh.decision.status !== 'approved' || fresh.decision.epoch !== epoch ||
              fresh.decision.policyDigest !== policyDigest || fresh.decision.approvalDigest !== approvalDigest ||
              (fresh.installed?.releaseId ?? null) !== expectedPreviousReleaseId) throw Error('Custody source changed');
        },
      };
      const manifestFile = file(encode({ version: 1, kind: 'news-permalink-release', issuer, audience,
        releaseId, epoch, policyDigest, entry: { id: display.id, cid: display.cid, displayCid: displayFile.cid,
          revision, publicationId, sourceRevision, evidenceRevision: display.document.evidence.revision,
          fileDigest: releaseDigest(displayFile.body), fileBytes: displayFile.body.length,
          publicationTime: display.briefing_published_at, language: 'en', visibility: 'public', decision: 'approved' } }, manifestDomain));
      const candidate = { epoch, policyDigest, approvalDigest, releaseId, manifestCid: manifestFile.cid,
        manifestDigest: releaseDigest(manifestFile.body), displayCid: displayFile.cid };
      const files = [manifestFile, displayFile];
      // Exercise the same strict schema, alias, held-CID, language and completeness
      // verification before material can be staged at either custodian.
      const validator = createBriefingReleaseReader({ publicKey, clock, transport: {
        current: async ({ nonce }) => reference(nonce, observed, candidate, observedAt),
        pinnedFile: async cid => {
          const found = files.find(entry => entry.cid === cid);
          if (!found) throw Error('Missing publication file');
          return Buffer.from(found.body);
        },
      } });
      if (!(await validator.read(shortId)).item) return null;
      const receipts: string[] = [];
      for (const store of [primary, mirror]) {
        const staged = await store.stage(files.map(entry => ({ ...entry, body: Buffer.from(entry.body) })), attempt);
        if (!staged.receipt) throw Error('Missing custody receipt');
        for (const expected of files) {
          const actual = await staged.read(expected.cid, expected.body.length);
          if (!actual || !verifyReleaseFile(expected.cid, actual).equals(expected.body)) throw Error('Custody readback mismatch');
        }
        receipts.push(staged.receipt);
      }
      if (!await source.installIfCurrent(shortId, candidate, installed?.releaseId ?? null, receipts)) return null;
      return candidate;
    },
  };
}
