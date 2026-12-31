import { withinFeedDeadline } from './feed-wire.mjs';

// Both methods must be bound to the same authenticated, idempotent private queue.
// Only an authoritative queue readback can acknowledge an admission enqueue.
export function bindFeedAdmissionQueue({ send, readQueued }) {
  if (typeof send !== 'function' || typeof readQueued !== 'function') {
    throw new TypeError('A verified Feed admission queue binding is required');
  }
  const unknown = new Error('Feed admission queue acknowledgement unavailable');

  return {
    async recordFirstServe(receipt, signal) {
      try {
        await withinFeedDeadline(signal, () => send(receipt, signal));
      } catch { /* The enqueue may already have committed. Verify it below. */ }

      let queued;
      try {
        queued = await withinFeedDeadline(signal, () => readQueued(receipt.operationId, signal));
      } catch {
        throw unknown;
      }
      if (queued === null) throw unknown;
      const copy = queued?.receipt;
      const fields = Object.keys(receipt);
      if (!['queued-admission', 'acknowledged-admission'].includes(queued?.status) ||
          !copy || Object.keys(copy).length !== fields.length ||
          fields.some(field => !Object.hasOwn(copy, field) || copy[field] !== receipt[field])) {
        throw new Error('Feed admission queue readback does not match');
      }
    },
    shouldRetryFirstServe: error => error === unknown,
  };
}
