import timers from 'node:timers/promises';

export const DEFAULTS = Object.freeze({ maxRetries: 100, intervalMs: 1200, budgetSeconds: 300 });
const MAX_LIMIT_BYTES = 64 * 1024;

function retryAfter(headers, receivedAt) {
  const milliseconds = Number(headers.get('retry-after-ms') ?? 0);
  const standard = headers.get('retry-after')?.trim();
  let delay = milliseconds > 0 ? Math.ceil(milliseconds) : 0;
  if (standard) {
    const seconds = Number(standard);
    if (seconds >= 0) delay = Math.max(delay, Math.ceil(seconds * 1000));
    else if (Number.isNaN(seconds)) delay = Math.max(delay, (Date.parse(standard) || 0) - receivedAt);
  }
  return delay;
}

function limitKind(bytes) {
  const text = bytes.toString('utf8').trim();
  let error;
  try {
    const payload = JSON.parse(text);
    error = payload?.error ?? payload;
  } catch {
    error = text;
  }
  const message = typeof error === 'string' ? error : [error?.type, error?.code, error?.message].join(' ');
  const description = message.replace(/[_-]/g, ' ').trim();
  if (/insufficient (?:account )?(?:quota|balance|credit)|quota (?:exceeded|exhausted)|exceeded your current quota|out of (?:quota|credits)|payment required|(?:balance|credits?) (?:is )?(?:too low|insufficient|exhausted)|billing hard limit|(?:daily|monthly|spending) limit|(?:余额|额度|配额)(?:已)?(?:不足|耗尽|用完|超限)|欠费/i.test(description)) return 'quota';
  if (/session has reached|permanent|account (?:disabled|suspended)|账户已停用/i.test(description)) return 'stopped';
  if (!text || /\brate ?limit(?:ed|ing)?\b|\btoo many requests\b|\btry again later\b|\bretry later\b|^limit$|限流|请求过于频繁/i.test(description)) return 'temporary';
  return 'stopped';
}

async function* prepend(chunks, rest, failure) {
  yield* chunks;
  if (failure) throw failure;
  yield* rest;
}

async function readLimit(response) {
  if (!response.body) return { kind: 'temporary', body: null };
  const chunks = [];
  let size = 0;
  const stream = response.body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const { done, value } = await stream.next();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > MAX_LIMIT_BYTES) return { kind: 'stopped', body: prepend(chunks, stream) };
    }
  } catch (error) {
    return { kind: 'stopped', body: prepend(chunks, stream, error) };
  }
  const bytes = Buffer.concat(chunks, size);
  return { kind: limitKind(bytes), body: [bytes] };
}

export async function retry429(send, { settings, record, signal, update }) {
  const deadline = record.time + settings.budgetSeconds * 1000;
  for (;;) {
    signal.throwIfAborted();
    const response = await send();
    const receivedAt = Date.now();
    record.status = response.status;
    if (response.status !== 429) return response;
    record.limits++;
    if (settings.maxRetries === 0 || response.headers.get('x-should-retry')?.trim().toLowerCase() === 'false') {
      update('stopped');
      return response;
    }
    const { kind, body } = await readLimit(response);
    if (kind !== 'temporary') {
      update(kind);
      return { status: 429, headers: response.headers, body };
    }
    const terminal = state => {
      const headers = new Headers(response.headers);
      headers.set('x-should-retry', 'false');
      update(state);
      return { status: 429, headers, body };
    };
    if (record.retries >= settings.maxRetries) return terminal('exhausted');
    const nextAt = receivedAt + Math.max(settings.intervalMs, retryAfter(response.headers, receivedAt));
    if (nextAt >= deadline) return terminal('deadline');
    const waitStart = Date.now();
    if (waitStart < nextAt) {
      update('waiting', nextAt);
      try {
        await timers.setTimeout(nextAt - waitStart, undefined, { signal });
      } finally {
        record.waitMs += Date.now() - waitStart;
      }
    }
    signal.throwIfAborted();
    if (Date.now() >= deadline) return terminal('deadline');
    record.retries++;
    record.status = null;
    update('sending');
  }
}
