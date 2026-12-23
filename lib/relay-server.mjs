import http from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { retry429 } from './retry.mjs';
import { createPanel } from './panel.mjs';

const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length'];
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const QUOTE = 34;
const BACKSLASH = 92;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const MODEL_FIELD = Buffer.from('"model"');

function transportHeaders(source) {
  const headers = new Headers(source);
  for (const item of headers.get('connection')?.split(',') ?? []) {
    if (item.trim()) headers.delete(item.trim());
  }
  for (const item of HOP_HEADERS) headers.delete(item);
  return headers;
}

async function readRequest(req) {
  const expected = Number(req.headers['content-length']);
  if (expected > MAX_BODY_BYTES) throw Object.assign(new Error('请求体超过 64 MiB'), { statusCode: 413 });
  const bytes = expected > 0 ? Buffer.allocUnsafe(expected) : null;
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    if (length + chunk.length > MAX_BODY_BYTES) throw Object.assign(new Error('请求体超过 64 MiB'), { statusCode: 413 });
    if (bytes) bytes.set(chunk, length);
    else chunks.push(chunk);
    length += chunk.length;
  }
  if (bytes) return bytes.subarray(0, length);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
}

function modelName(body) {
  if (!body.length) return '—';
  let depth = 0;
  for (let offset = 0; offset < body.length; offset++) {
    const byte = body[offset];
    if (byte === OPEN_BRACE || byte === OPEN_BRACKET) depth++;
    else if (byte === CLOSE_BRACE || byte === CLOSE_BRACKET) depth--;
    else if (byte === QUOTE) {
      if (depth === 1 && body.subarray(offset, offset + MODEL_FIELD.length).equals(MODEL_FIELD)) {
        const match = /^"model"\s*:\s*"([^"\\]{1,160})"/.exec(body.toString('utf8', offset, offset + 768));
        if (match) return match[1];
      }
      while (++offset < body.length) {
        if (body[offset] === BACKSLASH) offset++;
        else if (body[offset] === QUOTE) break;
      }
    }
  }
  return '未知模型';
}

async function deliver(res, response, signal) {
  const headers = transportHeaders(response.headers);
  if (/^(gzip|br|deflate|zstd)$/i.test(headers.get('content-encoding'))) headers.delete('content-encoding');
  res.writeHead(response.status, Object.fromEntries(headers));
  res.flushHeaders();
  if (response.body) {
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      if (!res.write(chunk)) await once(res, 'drain', { signal });
    }
  }
  res.end();
}

async function forward(req, res, target, panel) {
  const controller = new AbortController();
  const { signal } = controller;
  req.once('aborted', () => controller.abort());
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  let body = await readRequest(req);
  signal.throwIfAborted();
  const headers = transportHeaders(req.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith('x-magpie-') || name === 'x-ag-page' || name === 'cookie') headers.delete(name);
  }
  headers.set('accept-encoding', 'identity');
  const send = () => fetch(target, {
    method: req.method, headers, body: body.length ? body : undefined, signal, redirect: 'manual',
  });
  const { record, update } = panel.begin(modelName(body));
  const settings = req.method === 'POST' ? panel.settings : { ...panel.settings, maxRetries: 0 };
  try {
    const response = await retry429(send, { settings, signal, record, update });
    body = undefined;
    if (response.ok && response.body) update('streaming');
    await deliver(res, response, signal);
    if (response.ok) update(record.retries ? 'recovered' : 'success');
    else if (response.status !== 429) update('stopped');
  } catch (error) {
    update(signal.aborted ? 'cancelled' : 'failed');
    if (signal.aborted) return;
    if (res.headersSent) {
      await nextTurn();
      res.destroy();
    } else if (res.socket) {
      res.socket.destroy();
    } else {
      throw error;
    }
  }
}

export async function startRelayServer({ directory, port = 38437, upstream = 'https://agentrouter.org/v1' }) {
  const settingsFile = join(directory, 'ag-relay', 'settings.json');
  const panel = await createPanel(settingsFile);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (!url.pathname.startsWith('/v1/')) return await panel.handle(req, res, url);
      if (!['POST', 'GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { allow: 'POST, GET, HEAD' }).end();
        return;
      }
      await forward(req, res, upstream + url.pathname.slice(3) + url.search, panel);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(error.statusCode || 502, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: error.message || 'AG Relay 转发失败', code: 'relay_error' } }));
    }
  });
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  server.unref();
  const activePort = server.address().port;
  panel.baseURL = 'http://127.0.0.1:' + activePort + '/v1';
  return { server, port: activePort, baseURL: panel.baseURL, settingsFile };
}
