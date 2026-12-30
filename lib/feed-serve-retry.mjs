import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, publicationRoute } from './news-publication-authority.mjs';
import { maximumFeedFileBytes, withinFeedDeadline } from '../edge/feed-wire.mjs';

const retentionMs = 60 * 60 * 1000;
const retryDelayMs = 15_000;
const attemptDeadlineMs = 3_000;
const maximumRows = 256;
const maximumSubmissions = 4;
const maximumAttempts = maximumSubmissions + 1;
const maximumEnvelopeBytes = 1_536;
const key = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const cid = /^bafybei[a-z2-7]{52}$/;
const fields = [
  'version', 'url', 'incarnation', 'generation', 'epoch', 'policyDigest', 'releaseId',
  'manifestCid', 'manifestDigest', 'variant', 'cid', 'digest', 'bytes', 'servedAt',
];

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function serialize(receipt) {
  if (!receipt || Object.keys(receipt).length !== fields.length + 1 ||
      !fields.every(field => Object.hasOwn(receipt, field)) ||
      !Object.hasOwn(receipt, 'operationId') || !matches(key, receipt.operationId) ||
      receipt.version !== 1 || !['wire', 'rss'].includes(receipt.variant) ||
      typeof receipt.url !== 'string' || receipt.url.length > 512 ||
      ![receipt.generation, receipt.epoch, receipt.bytes, receipt.servedAt].every(positiveInteger) ||
      receipt.bytes > maximumFeedFileBytes ||
      ![receipt.incarnation, receipt.releaseId].every(value => matches(uuid, value)) ||
      ![receipt.policyDigest, receipt.manifestDigest, receipt.digest].every(value => matches(key, value)) ||
      ![receipt.manifestCid, receipt.cid].every(value => matches(cid, value))) {
    throw new TypeError('Invalid Feed admission receipt');
  }
  const envelope = JSON.stringify(Object.fromEntries(fields.map(field => [field, receipt[field]])));
  if (Buffer.byteLength(envelope) > maximumEnvelopeBytes) throw new TypeError('Oversized Feed admission receipt');
  return envelope;
}

// Private receiver-side retry storage. The authenticated reader transport calls
// enqueue. A trusted local runner calls flushOne separately. readCommitted must
// read verified News intake state. A transport response never counts as that read.
export function openFeedServeRetry({ path, feedSourceScope, submit, readCommitted, clock = Date.now }) {
  if (typeof path !== 'string' || !isAbsolute(path) ||
      typeof submit !== 'function' || typeof readCommitted !== 'function') {
    throw new TypeError('A dedicated retry file and verified intake binding are required');
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA page_size = 4096;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 100;
    PRAGMA max_page_count = 512;
    CREATE TABLE IF NOT EXISTS feed_receipt_retry (
      operation_id TEXT PRIMARY KEY,
      envelope TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      next_attempt INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      acknowledged INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS feed_receipt_retry_summary (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      expired_unconfirmed INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO feed_receipt_retry_summary VALUES (1, 0);
    CREATE TRIGGER IF NOT EXISTS feed_receipt_retry_retire_unconfirmed
    AFTER DELETE ON feed_receipt_retry WHEN OLD.acknowledged = 0
    BEGIN
      UPDATE feed_receipt_retry_summary
      SET expired_unconfirmed = min(expired_unconfirmed + 1, 2147483647)
      WHERE singleton = 1;
    END;
  `);
  const expire = db.prepare('DELETE FROM feed_receipt_retry WHERE expires_at <= ?');
  const get = db.prepare('SELECT envelope, expires_at, attempts, acknowledged FROM feed_receipt_retry WHERE operation_id = ?');
  const insert = db.prepare(`
    INSERT INTO feed_receipt_retry (operation_id, envelope, expires_at, next_attempt)
    SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM feed_receipt_retry) < ?
    ON CONFLICT(operation_id) DO NOTHING
  `);
  const claim = db.prepare(`
    UPDATE feed_receipt_retry SET next_attempt = ?, attempts = attempts + 1
    WHERE operation_id = (
      SELECT operation_id FROM feed_receipt_retry
      WHERE acknowledged = 0 AND next_attempt <= ? AND expires_at > ? AND attempts < ?
      ORDER BY next_attempt, rowid LIMIT 1
    )
    RETURNING operation_id, envelope, expires_at, attempts
  `);
  const acknowledge = db.prepare(`
    UPDATE feed_receipt_retry SET acknowledged = 1 WHERE operation_id = ? AND expires_at > ?
  `);

  const summarize = db.prepare(`
    SELECT
      count(CASE WHEN acknowledged = 0 AND attempts < ? THEN 1 END) AS pending,
      count(CASE WHEN acknowledged = 0 AND attempts >= ? THEN 1 END) AS exhausted,
      count(CASE WHEN acknowledged = 1 THEN 1 END) AS acknowledged,
      (SELECT expired_unconfirmed FROM feed_receipt_retry_summary WHERE singleton = 1) AS expiredUnconfirmed
    FROM feed_receipt_retry
    WHERE expires_at > ?
  `);

  // A bounded operator receipt. An unconfirmed retirement says only that the
  // retry window expired without readback of durable admission.
  function readRetryStatus() {
    const now = clock();
    expire.run(now);
    return { ...summarize.get(maximumAttempts, maximumAttempts, now) };
  }

  function readQueued(operationId) {
    if (!matches(key, operationId)) throw new TypeError('Invalid Feed admission operation ID');
    const row = get.get(operationId);
    if (!row || row.expires_at <= clock()) return null;
    const receipt = Object.freeze({ ...JSON.parse(row.envelope), operationId });
    const status = row.acknowledged ? 'acknowledged-admission' :
      row.attempts >= maximumAttempts ? 'exhausted-admission' : 'queued-admission';
    return { status, receipt };
  }

  async function enqueue(receipt) {
    const envelope = serialize(receipt);
    const { operationId, url, variant, servedAt } = receipt;
    if (publicationRoute(url, feedSourceScope).variant !== variant ||
        await digest(new TextEncoder().encode(envelope)) !== operationId) {
      throw new TypeError('Feed admission receipt identity mismatch');
    }
    const now = clock();
    const expiresAt = servedAt + retentionMs;
    if (!Number.isSafeInteger(expiresAt) || servedAt > now + 2_000 || expiresAt <= now) return 'expired';

    expire.run(now);
    insert.run(operationId, envelope, expiresAt, now, maximumRows);
    // A prior enqueue can have committed before its response was lost.
    const queued = readQueued(operationId);
    if (!queued) return 'saturated';
    if (serialize(queued.receipt) !== envelope) throw new Error('Conflicting Feed admission receipt');
    return queued.status;
  }

  async function flushOne(callerSignal = new AbortController().signal) {
    callerSignal.throwIfAborted();
    const now = clock();
    expire.run(now);
    const row = claim.get(now + retryDelayMs, now, now, maximumAttempts);
    if (!row) return 'idle';

    const receipt = Object.freeze({ ...JSON.parse(row.envelope), operationId: row.operation_id });
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(
      Math.min(attemptDeadlineMs, Math.max(1, row.expires_at - now))
    )]);
    try {
      let committed = await withinFeedDeadline(signal, () => readCommitted(receipt.operationId, signal));
      // One final read can recover a commit after the last submission's acknowledgement was lost.
      if (committed === null && row.attempts <= maximumSubmissions) {
        try {
          await withinFeedDeadline(signal, () => submit(receipt, signal));
        } catch { /* The receiving transaction may have committed. Verify it below. */ }
        committed = await withinFeedDeadline(signal, () => readCommitted(receipt.operationId, signal));
      }
      if (committed?.status !== 'committed-admission' ||
          committed.receipt?.operationId !== receipt.operationId ||
          serialize(committed.receipt) !== row.envelope) return 'unconfirmed';
      return acknowledge.run(receipt.operationId, clock()).changes ? 'acknowledged-admission' : 'unconfirmed';
    } catch {
      return 'unconfirmed';
    }
  }

  return { enqueue, readQueued, flushOne, readRetryStatus, close() { db.close(); } };
}
