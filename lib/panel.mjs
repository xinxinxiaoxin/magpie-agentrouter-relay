import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { DEFAULTS } from './retry.mjs';

function parseSettings(text) {
  const { maxRetries, intervalMs, budgetSeconds } = JSON.parse(text) ?? {};
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 100 ||
      !Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 30000 ||
      !Number.isInteger(budgetSeconds) || budgetSeconds < 1 || budgetSeconds > 600) {
    throw new RangeError('请检查重试次数、最短等待和总预算。');
  }
  return { maxRetries, intervalMs, budgetSeconds };
}

async function loadSettings(file) {
  try {
    return parseSettings(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('AG Relay 无法读取重试设置，已使用默认值。');
    return DEFAULTS;
  }
}

async function persist(file, settings) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function createPanel(settingsFile) {
  const token = randomUUID();
  const [html, css, script, initial] = await Promise.all([
    readFile(new URL('../ui/settings.html', import.meta.url), 'utf8'),
    readFile(new URL('../ui/settings.css', import.meta.url)),
    readFile(new URL('../ui/settings.js', import.meta.url)),
    loadSettings(settingsFile),
  ]);
  const assets = new Map([
    ['/', ['text/html', html.replace('__PAGE_TOKEN__', token)]],
    ['/settings.css', ['text/css', css]],
    ['/settings.js', ['text/javascript', script]],
  ]);
  const recent = [];
  let revision = 1;
  let nextId = 1;
  let saving = false;
  const panel = {
    settings: initial,
    baseURL: '',
    begin(model) {
      const record = {
        id: nextId++, time: Date.now(), model, state: 'sending', status: null,
        retries: 0, limits: 0, waitMs: 0, nextAt: null,
      };
      recent.unshift(record);
      if (recent.length > 50) recent.pop();
      revision++;
      function update(state, nextAt = null) {
        record.state = state;
        record.nextAt = nextAt;
        revision++;
      }
      return { record, update };
    },
    async handle(req, res, url) {
      res.setHeader('cache-control', 'no-store');
      function json(status, value) {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(value));
      }
      const path = url.pathname;
      if (req.method === 'GET' && assets.has(path)) {
        const [type, content] = assets.get(path);
        res.writeHead(200, { 'content-type': type + '; charset=utf-8' });
        return res.end(content);
      }
      if (path === '/_health' && req.method === 'GET') {
        return json(200, { plugin: 'agentrouter-relay', version: manifest.version });
      }
      if (!path.startsWith('/api/')) return json(404, { error: '未找到页面。' });
      if (req.headers.origin === 'null') res.setHeader('access-control-allow-origin', 'null');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-headers': 'content-type,x-ag-page',
          'access-control-allow-methods': 'GET, PUT, OPTIONS',
          'access-control-max-age': '600',
        });
        return res.end();
      }
      if (req.headers['x-ag-page'] !== token) return json(403, { error: '请重新打开 AG Relay 页面。' });
      if (path === '/api/state' && req.method === 'GET') {
        if (Number(url.searchParams.get('revision')) === revision) return res.writeHead(204).end();
        return json(200, { revision, baseURL: panel.baseURL, settings: panel.settings, recent });
      }
      if (path !== '/api/settings' || req.method !== 'PUT') return json(404, { error: '未找到接口。' });
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4096) return json(413, { error: '设置内容过长。' });
      }
      if (saving) return json(409, { error: '设置正在保存，请稍后再试。' });
      saving = true;
      try {
        const settings = parseSettings(raw);
        await persist(settingsFile, settings);
        panel.settings = settings;
        revision++;
        return json(200, { settings });
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof RangeError) return json(400, { error: '重试参数格式或取值有误。' });
        return json(500, { error: '写入设置失败，请检查目录权限和可用空间。' });
      } finally {
        saving = false;
      }
    },
  };
  return panel;
}
