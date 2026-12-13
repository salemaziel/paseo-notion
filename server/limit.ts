// Notion allows about three requests per second per integration, with short bursts. Each token gets
// its own bucket, so a large workspace's index build never holds up another workspace.
const RATE = 3;
const BURST = 6;

interface Bucket {
  available: number;
  updated: number;
  /** Interactive requests sit ahead of background ones. */
  queue: { start: () => void; background: boolean }[];
  timer: ReturnType<typeof setTimeout> | null;
}

const buckets = new Map<string, Bucket>();

function drain(bucket: Bucket) {
  const now = Date.now();
  bucket.available = Math.min(BURST, bucket.available + ((now - bucket.updated) / 1000) * RATE);
  bucket.updated = now;
  while (bucket.queue.length && bucket.available >= 1) {
    bucket.available -= 1;
    bucket.queue.shift()!.start();
  }
  if (bucket.queue.length && !bucket.timer) {
    const wait = Math.ceil(((1 - bucket.available) / RATE) * 1000);
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      drain(bucket);
    }, wait);
  }
}

function bucketFor(key: string): Bucket {
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { available: BURST, updated: Date.now(), queue: [], timer: null };
    buckets.set(key, bucket);
  }
  return bucket;
}

/** Resolves when `key` may send its next request; page loads and edits go before background work. */
export function take(key: string, background: boolean): Promise<void> {
  const bucket = bucketFor(key);
  return new Promise((start) => {
    const entry = { start, background };
    const firstBackground = background ? -1 : bucket.queue.findIndex((item) => item.background);
    if (firstBackground < 0) bucket.queue.push(entry);
    else bucket.queue.splice(firstBackground, 0, entry);
    drain(bucket);
  });
}

/** After a 429, holds every request for `key` until Notion's `retry-after` has passed. */
export function pause(key: string, seconds: number) {
  const bucket = bucketFor(key);
  drain(bucket);
  bucket.available = Math.min(bucket.available, -seconds * RATE + 1);
}

/** Drops the buckets of tokens that are gone. */
export function forgetBuckets(keep: ReadonlySet<string>) {
  for (const [key, bucket] of buckets) {
    if (!keep.has(key) && !bucket.queue.length) buckets.delete(key);
  }
}
