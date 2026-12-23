import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const magpie = await realpath(process.argv[2] || path.join(process.env.LOCALAPPDATA, 'Programs/magpie/magpie.exe'));
const bun = await realpath(process.argv[3] || path.join(root, '.local-tools/node_modules/@oven/bun-windows-x64/bin/bun.exe'));
const model = 'fixture-model';
const provider = 'fixture-ag';
const directProvider = 'fixture-pass-429';
const ua = 'codex_cli_rs/fixture';
const responseData = { id: 'resp_fixture', object: 'response', status: 'completed', model, output: [
  { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'fixture OK', annotations: [] }] },
] };
const rateError = { error: { message: 'Rate limit exceeded. Please retry later.', code: 'rate_limit_exceeded' } };
const quotaError = { error: { message: 'Insufficient account balance.', code: 'insufficient_quota' } };
const busyError = { error: { message: 'The server is temporarily overloaded. Please try again later.', code: 'server_overloaded' } };
const delta = 'event: response.output_text.delta\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'fixture OK' }) + '\n\n';
const completed = 'event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: responseData }) + '\n\n';
let fixtureCase;
function prepare(options = {}) {
  fixtureCase = { attempts: [], limits: 0, ...options };
  return fixtureCase;
}
const upstream = http.createServer(async (req, res) => {
  const current = fixtureCase;
  if (!current || req.method !== 'POST' || req.url !== '/v1/responses') {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw);
    current.attempts.push({ raw, body, ua: req.headers['user-agent'], authorization: req.headers.authorization, at: performance.now() });
    const fault = current.sequence?.[current.attempts.length - 1] ??
      (current.disconnect || current.attempts.length <= current.limits ? current : null);
    if (fault?.disconnect) {
      if (fault.status) {
        res.writeHead(fault.status, { 'retry-after': '2', 'x-request-id': 'fixture-cut' });
        res.flushHeaders();
        if (fault.fragment) res.write(fault.fragment);
        await delay(90);
      }
      res.destroy();
      return;
    }
    if (fault) {
      res.writeHead(fault.status ?? 429, { 'content-type': 'application/json', 'x-request-id': 'fixture-limit', ...fault.headers });
      res.end(JSON.stringify(fault.error ?? rateError));
    } else if (current.stream) {
      current.finishStream = () => res.end(completed);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-stream' });
      res.write(delta);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(responseData));
    }
  } catch (error) {
    if (!res.headersSent) res.writeHead(400);
    res.end(String(error));
  }
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function freePort() {
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  return port;
}
async function until(action, failure, timeout = 12000) {
  const deadline = performance.now() + timeout;
  let lastError;
  do {
    try {
      const value = await action();
      if (value) return value;
    } catch (error) { lastError = error; }
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(failure, { cause: lastError });
}
async function readJSON(response, status = 200) {
  const body = await response.text();
  assert.equal(response.status, status, body);
  return JSON.parse(body);
}

const parent = path.join(root, '.sandbox');
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(path.join(parent, 'host-'));
const home = path.join(directory, 'home');
const config = path.join(directory, 'config/magpie');
const fixture = path.join(directory, 'fixture');
const exec = promisify(execFile);
const json = (file, data) => writeFile(file, JSON.stringify(data));
let gateway, ended, log = '', cookie;
try {
  const fixturePort = await listen(upstream);
  const [port, webPort, pagePort] = await Promise.all([freePort(), freePort(), freePort()]);
  assert.equal(new Set([fixturePort, port, webPort, pagePort]).size, 4);
  const addr = '127.0.0.1:' + port;
  const web = 'http://127.0.0.1:' + webPort;
  const page = 'http://127.0.0.1:' + pagePort;
  const env = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, SystemDrive: process.env.SystemDrive, COMSPEC: process.env.COMSPEC,
    PATH: path.join(process.env.SystemRoot, 'System32'), HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'Local'), APPDATA: path.join(home, 'Roaming'),
    TEMP: directory, TMP: directory, XDG_CONFIG_HOME: path.dirname(config), XDG_CACHE_HOME: path.join(directory, 'cache'),
    XDG_DATA_HOME: path.join(directory, 'data'), XDG_STATE_HOME: path.join(directory, 'state'), MAGPIE_BIN_DIR: path.join(directory, 'bin'),
    MAGPIE_BUN: bun, MAGPIE_ADDR: addr, MAGPIE_PLUGIN_MARKET: 'off', DO_NOT_TRACK: '1', MAGPIE_WEB_KEY: randomUUID(),
  };
  const cli = async (...args) => (await exec(magpie, args, { cwd: directory, env, windowsHide: true, timeout: 45000 })).stdout;
  for (const folder of [config, fixture, home, env.LOCALAPPDATA, env.APPDATA]) await mkdir(folder, { recursive: true });
  assert.ok((await cli('data')).includes(config), 'Magpie did not use the isolated config directory');
  if (process.argv[4]) {
    await exec('tar.exe', ['-xf', path.resolve(process.argv[4]), '--strip-components', '1', '-C', fixture]);
  }
  const packageRoot = process.argv[4] ? fixture : root;
  const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  if (!process.argv[4]) {
    for (const file of manifest.files) {
      await cp(path.join(root, file), path.join(fixture, file), { recursive: true });
    }
  }
  const service = manifest.magpie.page.service;
  assert.equal(manifest.main, './provider.mjs');
  assert.equal(manifest.magpie.hooks, undefined);
  assert.equal(manifest.magpie.middleware, undefined);
  assert.equal(service.option, 'port');
  assert.equal(service.port, 38437);
  const relayFile = path.join(fixture, 'lib/relay-server.mjs');
  const publicBase = 'https://agentrouter.org/v1';
  const relaySource = (await readFile(relayFile, 'utf8')).replaceAll(String(service.port), String(pagePort));
  assert.ok(relaySource.includes(publicBase), 'Failed to redirect the fixture relay to a local upstream');
  await writeFile(relayFile, relaySource.replaceAll(publicBase, 'http://127.0.0.1:' + fixturePort + '/v1'));
  service.port = pagePort;
  manifest.magpie.options[service.option] = pagePort;
  await json(path.join(fixture, 'package.json'), manifest);
  const native = { id: provider, name: 'Fixture AG', key: 'fixture-only', responses: page + '/v1', models: [model], passHeaders: ['User-Agent'] };
  const direct = { ...native, id: directProvider, name: 'Fixture pass 429', passCodes: '429' };
  await json(path.join(config, 'providers.json'), { providers: [native, direct] });
  await json(path.join(config, 'settings.json'), { sessionReads: { asked: true, all: false, agents: {} } });
  await cli('plugin', 'add', fixture);
  gateway = spawn(magpie, ['serve', '--web=127.0.0.1:' + webPort], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  ended = once(gateway, 'close');
  for (const stream of [gateway.stdout, gateway.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-6000); });
  await until(async () => {
    const response = await fetch(web, { signal: AbortSignal.timeout(500), redirect: 'manual' });
    await response.body?.cancel();
    return gateway.exitCode === null;
  }, 'Isolated Magpie did not start');
  const payload = { input: [{ role: 'user', content: 'fixture' }], stream: false, reasoning: { effort: 'high' }, service_tier: 'priority' };
  const encode = (providerID, body) => JSON.stringify({ model: providerID ? providerID + '/' + model : model, ...payload, ...body }, null, 2);
  const post = (providerID, body = {}, signal = AbortSignal.timeout(15000)) => fetch((providerID ? 'http://' + addr : page) + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': ua, ...(providerID ? {} : { authorization: 'Bearer fixture-only' }) },
    body: encode(providerID, body), signal,
  });
  let probe = prepare({ limits: 2 });
  const recovered = await readJSON(await post(provider));
  assert.equal(recovered.id, responseData.id);
  assert.equal(probe.attempts.length, 3);
  const intervals = [];
  for (const [index, attempt] of probe.attempts.entries()) {
    assert.equal(attempt.ua, ua);
    assert.equal(attempt.authorization, 'Bearer fixture-only');
    assert.equal(attempt.body.model, model);
    assert.equal(attempt.body.reasoning.effort, 'high');
    assert.equal(attempt.body.service_tier, 'priority');
    assert.equal(attempt.raw, probe.attempts[0].raw);
    if (index > 0) {
      const interval = attempt.at - probe.attempts[index - 1].at;
      intervals.push(Math.round(interval));
      assert.ok(interval >= 1150 && interval <= 1600, 'Expected about 1.2 s between actual sends, got ' + interval + ' ms');
    }
  }
  console.log('PASS: first native request before opening the sidebar recovers after two 429s (' + intervals.join(', ') + ' ms) and preserves UA, body, effort and tier');

  const login = await fetch(web + '/?k=' + env.MAGPIE_WEB_KEY, { redirect: 'manual' });
  cookie = login.headers.getSetCookie()[0]?.split(';')[0];
  assert.ok(cookie, 'The isolated Magpie web session did not sign in');
  const webAPI = (route, body) => fetch(web + '/api/' + route, {
    method: body === undefined ? 'GET' : 'POST', headers: { cookie, origin: web, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000),
  }).then(reply => readJSON(reply));
  const pages = await webAPI('plugin-pages');
  const registered = pages.find(entry => entry.title === manifest.magpie.page.title || entry.name === manifest.name);
  assert.ok(registered, 'The plugin side page is missing: ' + JSON.stringify(pages));
  const launcher = await fetch(new URL(registered.url, web), { headers: { cookie } });
  assert.equal(launcher.status, 200);
  const launchHTML = await launcher.text();
  const bridge = launchHTML.match(/<script src="([^\"]*bridge\.js)"/);
  assert.ok(bridge, 'The launcher did not load the Magpie page bridge');
  assert.match(launchHTML, /await magpie\.ready/, 'The web host did not inline the launch script');
  assert.match(launchHTML, /location\.replace/);

  async function connectPage() {
    const health = await until(async () => {
      const response = await fetch(page + '/_health', { signal: AbortSignal.timeout(300) });
      return response.ok && await response.json();
    }, 'The page service did not listen on the isolated port');
    assert.equal(health.version, manifest.version);
    const response = await fetch(page);
    assert.equal(response.status, 200);
    const token = (await response.text()).match(/<meta name="ag-page" content="([^\"]+)"/);
    assert.ok(token && token[1] !== '__PAGE_TOKEN__', 'Page token is missing');
    return token[1];
  }
  let token = await connectPage();
  const pageAPI = (route, options) => fetch(page + '/api/' + route, {
    ...options, headers: { 'x-ag-page': token, origin: 'null', ...options?.headers }, signal: AbortSignal.timeout(3000),
  });
  const state = () => pageAPI('state').then(reply => readJSON(reply));
  const save = async change => {
    const settings = { ...(await state()).settings, ...change };
    const response = await pageAPI('settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
    assert.deepEqual((await readJSON(response)).settings, settings);
    return settings;
  };
  const defaults = await state();
  assert.equal(defaults.baseURL, native.responses);
  assert.deepEqual(defaults.settings, { maxRetries: 100, intervalMs: 1200, budgetSeconds: 300 });
  assert.equal(defaults.recent.length, 1);
  const record = defaults.recent[0];
  assert.ok(record.id);
  assert.equal(record.model, model);
  assert.equal(record.limits, 2);
  assert.equal(record.retries, 2);
  assert.equal(record.state, 'recovered');
  assert.equal(record.status, 200);
  assert.ok(record.waitMs >= 2300);
  const unchanged = await pageAPI('state?revision=' + defaults.revision);
  assert.equal(unchanged.status, 204);
  assert.equal(unchanged.headers.get('access-control-allow-origin'), 'null');
  const tokenless = await fetch(page + '/api/state', { headers: { origin: 'null' } });
  assert.equal(tokenless.status, 403);
  await tokenless.text();
  const preflight = await fetch(page + '/api/settings', { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type,x-ag-page' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'null');
  assert.match(preflight.headers.get('access-control-allow-headers'), /x-ag-page/i);
  console.log('PASS: Magpie serves the plugin page and the loopback settings API');

  probe = prepare({ sequence: [{ status: 429 }, { status: 503, error: busyError, headers: { 'retry-after': '1' } }] });
  assert.equal((await readJSON(await post(provider, {}, AbortSignal.timeout(45000)))).id, responseData.id);
  assert.equal(probe.attempts.length, 3, 'Relay should retry 429 once and Magpie should retry the subsequent 503');
  const { recent } = await state();
  assert.equal(recent.length, defaults.recent.length + 2);
  const [success, busy] = recent;
  assert.notEqual(success.id, busy.id);
  assert.equal(busy.status, 503);
  assert.equal(busy.state, 'stopped');
  assert.equal(success.status, 200);
  assert.equal(busy.limits, 1);
  assert.equal(busy.retries, 1);
  assert.equal(success.retries, 0);
  const busyInterval = Math.round(probe.attempts[2].at - probe.attempts[1].at);
  console.log('PASS: 429 → 503 → 200, one relay retry for 429, then native Magpie retries 503 after ' + busyInterval + ' ms');

  const busyHeaders = { 'x-should-retry': 'true', 'retry-after': '2', 'x-request-id': 'fixture-busy' };
  probe = prepare({ limits: 1, status: 503, error: busyError, headers: busyHeaders });
  const forwarded = await post();
  assert.deepEqual(await readJSON(forwarded, 503), busyError);
  assert.equal(probe.attempts.length, 1);
  for (const [name, value] of Object.entries(busyHeaders)) assert.equal(forwarded.headers.get(name), value);

  for (const status of [503, 429]) {
    probe = prepare({ disconnect: true, status, fragment: status === 429 ? '{"error":' : '' });
    const broken = await post();
    assert.equal(broken.status, status);
    assert.equal(broken.headers.get('retry-after'), '2');
    assert.equal(broken.headers.get('x-request-id'), 'fixture-cut');
    await assert.rejects(broken.text());
    assert.equal(probe.attempts.length, 1);
  }
  probe = prepare({ disconnect: true });
  await assert.rejects(post(), error => error.name === 'TypeError');
  assert.equal(probe.attempts.length, 1);
  console.log('PASS: connection errors and interrupted 503/429 replies reach the caller as failures');

  probe = prepare({ sequence: [{ status: 429 }, { disconnect: true }] });
  assert.equal((await readJSON(await post(provider, {}, AbortSignal.timeout(45000)))).id, responseData.id);
  assert.equal(probe.attempts.length, 3);
  const [connected, dropped] = (await state()).recent;
  assert.equal(dropped.state, 'failed');
  assert.equal(dropped.status, null);
  assert.equal(dropped.retries, 1);
  assert.equal(connected.status, 200);
  assert.equal(connected.retries, 0);
  console.log('PASS: 429 → lost connection → 200, native Magpie retries the interrupted request');

  probe = prepare({ limits: 1, headers: { 'retry-after': '2' } });
  assert.equal((await readJSON(await post())).id, responseData.id);
  assert.equal(probe.attempts.length, 2);
  for (const attempt of probe.attempts) assert.equal(attempt.raw, encode(), 'Relay rewrote the request body');
  assert.ok(probe.attempts[1].at - probe.attempts[0].at >= 1950, 'A valid Retry-After was ignored');
  for (const [status, error, headers, expectedState] of [
    [429, quotaError, {}, 'quota'],
    [429, rateError, { 'x-should-retry': 'false' }, 'stopped'],
  ]) {
    probe = prepare({ limits: Infinity, status, error, headers });
    assert.deepEqual(await readJSON(await post(), status), error);
    assert.equal(probe.attempts.length, 1, 'The relay retried a terminal error');
    assert.equal((await state()).recent[0].state, expectedState);
  }
  await save({ budgetSeconds: 1 });
  probe = prepare({ limits: Infinity, headers: { 'retry-after': '3' } });
  assert.equal((await readJSON(await post(), 429)).error.code, rateError.error.code);
  assert.equal(probe.attempts.length, 1, 'Do not send again if the cooldown outlasts the remaining budget');
  console.log('PASS: raw request body, Retry-After, budget, explicit stop, insufficient balance and non-429 stop conditions');

  await save({ ...defaults.settings, maxRetries: 2 });
  probe = prepare({ limits: Infinity });
  const exhausted = await post();
  assert.equal(exhausted.headers.get('x-should-retry'), 'false');
  assert.equal(exhausted.headers.get('x-request-id'), 'fixture-limit');
  assert.deepEqual(await readJSON(exhausted, 429), rateError);
  assert.equal(probe.attempts.length, 3, 'A cap of two retries must send exactly three requests');
  assert.equal((await state()).recent[0].state, 'exhausted');
  console.log('PASS: terminal 429 keeps its error payload, request ID and stop hint');

  await save(defaults.settings);
  probe = prepare({ limits: Infinity });
  const cancellation = new AbortController();
  const pending = post(provider, {}, cancellation.signal).catch(error => error);
  try {
    await until(async () => probe.attempts.length === 1 && (await state()).recent[0]?.state === 'waiting', 'The request did not enter its first retry wait', 3000);
  } finally {
    cancellation.abort();
    assert.equal((await pending).name, 'AbortError');
  }
  await delay(1400);
  assert.equal(probe.attempts.length, 1, 'A retry was sent after the native client cancelled');
  console.log('PASS: cancellation prevents the next retry');

  probe = prepare({ stream: true });
  const streamed = await post(null, { stream: true });
  assert.equal(streamed.status, 200);
  assert.match(streamed.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(streamed.headers.get('x-request-id'), 'fixture-stream');
  const reader = streamed.body.getReader();
  const decoder = new TextDecoder();
  let received = '';
  try {
    while (!received.endsWith('\n\n')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, 'The stream closed before emitting a delta');
      received += decoder.decode(chunk.value, { stream: true });
    }
    assert.equal(received, delta, 'The first event was not forwarded before the upstream finished');
  } finally {
    probe.finishStream?.();
  }
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    received += decoder.decode(chunk.value, { stream: true });
  }
  assert.equal(received + decoder.decode(), delta + completed);
  assert.equal(probe.attempts.length, 1);
  console.log('PASS: SSE is delivered immediately and unchanged');

  await save({ ...defaults.settings, maxRetries: 1 });
  for (const account of [native, direct]) {
    probe = prepare({ limits: 2 });
    const terminal = await post(account.id);
    assert.equal(terminal.status, 429, await terminal.text());
    assert.equal(probe.attempts.length, 2, 'Magpie sent extra attempts via ' + account.id);
    const latest = (await state()).recent[0];
    assert.equal(latest.state, 'exhausted');
    assert.equal(latest.limits, 2);
    assert.equal(latest.retries, 1);
    console.log('PASS: terminal 429 after exactly two sends (' + (account.passCodes ? 'passCodes=429' : 'native defaults') + ')');
  }

  const saved = await save({ intervalMs: 1500 });
  const previousToken = token;
  await webAPI('plugins/options', { spec: registered.spec ?? fixture, options: { [service.option]: pagePort, hostReloadFixture: true } });
  probe = prepare();
  const firstAfterReload = await post(provider);
  assert.equal((await readJSON(firstAfterReload)).id, responseData.id);
  assert.equal(probe.attempts.length, 1);
  token = await connectPage();
  assert.notEqual(token, previousToken, 'No new plugin host was observed');
  assert.deepEqual((await state()).settings, saved);
  console.log('PASS: the first request works after reloading the plugin host, and settings survive');
} catch (error) {
  if (log) console.error(log.replace(/\?k=[\w-]+/g, '?k=[redacted]'));
  throw error;
} finally {
  if (gateway && gateway.exitCode === null) gateway.kill();
  if (ended) await ended;
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  assert.equal(path.dirname(await realpath(directory)), await realpath(parent));
  await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
