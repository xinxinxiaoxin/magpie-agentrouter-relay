import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { DEFAULTS, retry429 } from '../lib/retry.mjs';
import { startRelayServer } from '../lib/relay-server.mjs';

function attemptContext(settings = DEFAULTS) {
  const record = { time: Date.now(), limits: 0, retries: 0, waitMs: 0 };
  return {
    settings, record, signal: new AbortController().signal,
    update(state, nextAt) { Object.assign(record, { state, nextAt }); },
  };
}

const limited = 'Rate limit exceeded. Please retry later.';

test('100 extra sends are serial, respect both wait headers and stop with the last error', async context => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 1) });
  const attempts = [];
  const options = attemptContext();
  const result = retry429(async () => {
    attempts.push(Date.now());
    const headers = { 'x-request-id': String(attempts.length) };
    if (attempts.length === 1) headers['retry-after-ms'] = '1700';
    if (attempts.length === 2) headers['retry-after'] = new Date(Date.now() + 2300).toUTCString();
    return new Response(limited, { status: 429, headers });
  }, options);
  for (let index = 0; index < 100; index++) {
    await nextTurn();
    assert.equal(attempts.length, index + 1);
    assert.equal(options.record.retries, index);
    assert.equal(options.record.state, 'waiting');
    const wait = index === 0 ? 1700 : index === 1 ? 2300 : 1200;
    assert.equal(options.record.nextAt - Date.now(), wait);
    context.mock.timers.tick(wait);
  }
  const response = await result;
  assert.equal(attempts.length, 101);
  assert.equal(options.record.state, 'exhausted');
  assert.equal(options.record.limits, 101);
  assert.equal(options.record.waitMs, 121600);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('x-should-retry'), 'false');
  assert.equal(response.headers.get('x-request-id'), '101');
  assert.equal(Buffer.concat(response.body).toString(), limited);
});

test('disabled retries and other status codes leave native retry instructions intact', async () => {
  for (const status of [200, 400, 401, 403, 429, 500, 502, 503, 529]) {
    const response = new Response(limited, { status, headers: { 'x-should-retry': 'true', 'retry-after': '3' } });
    const options = attemptContext(status === 429 ? { ...DEFAULTS, maxRetries: 0 } : DEFAULTS);
    assert.equal(await retry429(async () => response, options), response);
    assert.equal(response.headers.get('x-should-retry'), 'true');
    assert.equal(options.record.retries, 0);
  }
});

test('quota, unrelated and oversized 429 replies reach Magpie intact', async () => {
  for (const payload of ['insufficient_quota', 'This session has reached the limit of 100 requests', limited + ' '.repeat(128 * 1024)]) {
    const options = attemptContext();
    const response = await retry429(async () => new Response(payload, { status: 429 }), options);
    const parts = [];
    for await (const chunk of response.body) parts.push(chunk);
    assert.equal(Buffer.concat(parts).toString(), payload);
    assert.equal(response.headers.get('x-should-retry'), null);
    assert.equal(options.record.retries, 0);
  }
});

async function localRelay(context, handle) {
  const parent = join(import.meta.dirname, '../.sandbox');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'relay-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const upstream = http.createServer(handle);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  context.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const { server, baseURL } = await startRelayServer({
    directory, port: 0, upstream: 'http://127.0.0.1:' + upstream.address().port + '/v1',
  });
  context.after(() => { server.close(); server.closeAllConnections(); });
  const page = new URL('/', baseURL);
  const token = (await (await fetch(page)).text()).match(/name="ag-page" content="([^"]+)"/)[1];
  const api = (route, options) => fetch(new URL('api/' + route, page), { headers: { 'x-ag-page': token }, ...options });
  const state = () => api('state').then(response => response.json());
  const save = settings => api('settings', { method: 'PUT', body: JSON.stringify(settings) });
  return { baseURL, state, save };
}

test('relay preserves compressed errors, request history and query strings; the panel keeps only 50 summaries', async context => {
  const message = JSON.stringify({ error: { message: 'unsupported parameter', type: 'invalid_request_error' } });
  const request = JSON.stringify({ input: [{ type: 'reasoning', model: 'nested', encrypted_content: 'fixture-history' }], model: 'test' });
  const received = [];
  const { baseURL, state, save } = await localRelay(context, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([req.url, Buffer.concat(chunks).toString(), req.headers['x-api-key']]);
    res.writeHead(400, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
    res.end(gzipSync(message));
  });
  const invalid = await save({ ...DEFAULTS, maxRetries: 101 });
  assert.equal(invalid.status, 400);
  assert.deepEqual((await state()).settings, DEFAULTS);
  for (let index = 0; index < 51; index++) {
    const response = await fetch(baseURL + '/messages?beta=true', {
      method: 'POST', body: request, headers: { 'x-api-key': 'fixture-only', 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
    assert.equal(await response.text(), message);
  }
  assert.equal(received.length, 51);
  assert.deepEqual(received[0], ['/v1/messages?beta=true', request, 'fixture-only']);
  const { recent } = await state();
  assert.equal(recent.length, 50);
  assert.equal(recent[0].model, 'test');
  assert.equal(recent.at(-1).id, 2);
  assert.doesNotMatch(JSON.stringify(recent), /fixture-only|fixture-history/);
});

test('a successful stream outlives the retry budget; an interrupted stream is never replayed', async context => {
  let sends = 0;
  const { baseURL, state, save } = await localRelay(context, async (req, res) => {
    sends++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
    if (sends === 1) {
      await delay(1100);
      res.end('data: last\n\n');
    } else {
      await delay(40);
      res.destroy();
    }
  });
  assert.equal((await save({ ...DEFAULTS, budgetSeconds: 1 })).status, 200);
  const send = () => fetch(baseURL + '/responses', { method: 'POST', body: '{}' });
  assert.equal(await (await send()).text(), 'data: first\n\ndata: last\n\n');
  await assert.rejects(async () => (await send()).text());
  assert.equal(sends, 2);
  assert.deepEqual((await state()).recent.map(item => item.state), ['failed', 'success']);
});
