const pageToken = document.querySelector('meta[name="ag-page"]').content;
const $ = id => document.getElementById(id);
const fields = $('settings');
const historyBody = $('history');
const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false });
const stateLabels = {
  sending: '发送中', waiting: '等待重试', streaming: '输出中', recovered: '已恢复', success: '成功',
  failed: '连接中断', exhausted: '次数用尽', cancelled: '已取消', quota: '额度不足', deadline: '时间用尽', stopped: '交回喜鹊',
};
let latest;
let dirty = false;
let saving = false;
let expired = false;
let panelVisible = new URLSearchParams(location.hash.slice(1)).get('visible') !== 'false';
let refreshTimer;
let refreshAbort;

function setConnection(state, message, error = '') {
  const connection = $('connection');
  if (connection.dataset.state !== state) {
    connection.dataset.state = state;
    $('connectionText').textContent = message;
    $('copy').disabled = state !== 'ready';
  }
  if ($('errorText').textContent !== error) {
    $('errorText').textContent = error;
    $('connectionError').hidden = !error;
  }
}

function setNotice(message, state = '') {
  $('notice').textContent = message;
  $('notice').dataset.state = state;
}

function readFields() {
  return {
    maxRetries: $('maxRetries').valueAsNumber,
    intervalMs: Math.round($('interval').valueAsNumber * 1000),
    budgetSeconds: $('budgetSeconds').valueAsNumber,
  };
}

function sameSettings(first, second) {
  return first.maxRetries === second.maxRetries && first.intervalMs === second.intervalMs && first.budgetSeconds === second.budgetSeconds;
}

function fillFields(settings) {
  $('maxRetries').value = settings.maxRetries;
  $('interval').value = settings.intervalMs / 1000;
  $('budgetSeconds').value = settings.budgetSeconds;
  dirty = false;
  $('save').disabled = true;
}

function formatWait(ms) {
  if (!ms) return '—';
  if (ms < 1000) return ms + ' 毫秒';
  return Number((ms / 1000).toFixed(1)) + ' 秒';
}

function createRow(record) {
  const row = $('record').content.firstElementChild.cloneNode(true);
  row.dataset.id = record.id;
  const model = row.querySelector('.model');
  model.title = record.model;
  model.textContent = record.model.split('/').at(-1) || record.model;
  const time = row.querySelector('time');
  time.dateTime = new Date(record.time).toISOString();
  time.textContent = clock.format(record.time);
  return row;
}

function updateRow(row, record) {
  const { state, limits, retries, waitMs, nextAt, status } = record;
  const signature = [state, limits, retries, waitMs, nextAt, status].join('|');
  if (row.dataset.signature === signature) return;
  row.dataset.signature = signature;
  row.dataset.state = state;
  row.cells[1].textContent = limits ? limits + ' 次' : '—';
  row.cells[2].textContent = formatWait(waitMs);
  row.querySelector('.result').textContent = stateLabels[state] || state;
  const detail = row.querySelector('small');
  if (state === 'waiting' && nextAt) detail.textContent = clock.format(nextAt) + ' 重试';
  else if ((state === 'failed' || state === 'stopped') && status) detail.textContent = 'HTTP ' + status;
  else detail.textContent = retries ? '重试 ' + retries + ' 次' : '';
}

function renderHistory() {
  if (!latest) return;
  const rows = new Map(Array.from(historyBody.rows, row => [row.dataset.id, row]));
  let index = 0;
  for (const record of latest.recent) {
    if ($('limitedOnly').checked && !record.limits && record.status !== 429) continue;
    const key = String(record.id);
    const row = rows.get(key) || createRow(record);
    rows.delete(key);
    updateRow(row, record);
    if (historyBody.rows[index] !== row) historyBody.insertBefore(row, historyBody.rows[index] || null);
    index++;
  }
  for (const row of rows.values()) row.remove();
  $('records').hidden = !index;
  $('empty').hidden = !!index;
  if (!index) $('empty').textContent = latest.recent.length ? '最近的请求都没有遇到限流' : '还没有请求记录';
}

function renderState(data) {
  if (latest?.baseURL !== data.baseURL) {
    $('baseURL').textContent = data.baseURL;
    $('portNotice').hidden = !latest && new URL(data.baseURL).port === '38437';
    if (latest) $('portNotice').textContent = '端口已变化，请将新地址粘贴到供应商的「API 地址」。';
  }
  if (!dirty && (!latest || !sameSettings(latest.settings, data.settings))) {
    fillFields(data.settings);
    fields.disabled = false;
    setNotice('保存后从下一条请求生效');
  }
  latest = data;
  renderHistory();
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store', ...options,
    headers: { 'x-ag-page': pageToken, ...options.headers },
  });
  if (response.status === 204) return null;
  if (response.status === 403) {
    expired = true;
    fields.disabled = true;
    $('reload').hidden = false;
    setConnection('expired', '连接已失效', dirty ? '请记下未保存的修改，再重新加载。' : '请重新加载页面以恢复连接。');
    throw new Error('连接已失效');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || data.error || 'HTTP ' + response.status);
  return data;
}

function stopRefresh() {
  clearTimeout(refreshTimer);
  refreshAbort?.abort();
  refreshAbort = undefined;
}

async function refresh() {
  if (expired || saving || refreshAbort || !panelVisible || document.hidden) return;
  const controller = new AbortController();
  refreshAbort = controller;
  const timeout = setTimeout(() => controller.abort(), 5000);
  let delay = 2000;
  try {
    const suffix = latest ? '?revision=' + encodeURIComponent(latest.revision) : '';
    const data = await request('api/state' + suffix, { signal: controller.signal });
    if (refreshAbort !== controller) return;
    if (data) renderState(data);
    setConnection('ready', '已连接');
  } catch {
    if (refreshAbort !== controller || expired) return;
    setConnection('error', '正在重连', '暂时连不上本机服务，请确认 AG Relay 已启用。');
    delay = 5000;
  } finally {
    clearTimeout(timeout);
    if (refreshAbort === controller) {
      refreshAbort = undefined;
      if (!expired) refreshTimer = setTimeout(refresh, delay);
    }
  }
}

function syncVisibility() {
  stopRefresh();
  void refresh();
}

async function saveSettings() {
  if (!dirty || saving || fields.disabled) return;
  for (const field of fields.querySelectorAll('input')) if (!field.reportValidity()) return;
  stopRefresh();
  saving = true;
  fields.disabled = true;
  setNotice('正在保存…');
  try {
    const data = await request('api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(readFields()), signal: AbortSignal.timeout(8000),
    });
    fillFields(data.settings);
    latest.settings = data.settings;
    setNotice('已保存，从下一条请求生效', 'success');
  } catch (error) {
    setNotice('保存失败，' + error.message, 'error');
  } finally {
    fields.disabled = expired;
    saving = false;
    void refresh();
  }
}

function copyWithHost(text) {
  if (window.magpie?.copy) return window.magpie.copy(text);
  if (parent === window) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => {
    const id = 'ag-copy-' + Date.now();
    const timeout = setTimeout(() => finish(false), 1800);
    function finish(ok) {
      clearTimeout(timeout);
      removeEventListener('message', receive);
      if (ok) resolve();
      else reject(new Error('复制失败'));
    }
    function receive({ source, data }) {
      if (source === parent && data?.magpie === 1 && data.id === id) finish(data.result?.ok);
    }
    addEventListener('message', receive);
    parent.postMessage({ magpie: 1, id, method: 'text.copy', params: { text } }, '*');
  });
}

let copyTimer;
$('copy').addEventListener('click', async () => {
  clearTimeout(copyTimer);
  try {
    await copyWithHost($('baseURL').textContent);
    $('copy').textContent = '已复制';
  } catch {
    getSelection().selectAllChildren($('baseURL'));
    $('copy').textContent = '请手动复制';
  }
  copyTimer = setTimeout(() => { $('copy').textContent = '复制'; }, 2200);
});

fields.addEventListener('input', () => {
  dirty = !sameSettings(readFields(), latest.settings);
  $('save').disabled = !dirty;
  setNotice(dirty ? '有未保存的修改' : '保存后从下一条请求生效');
});
fields.addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.tagName === 'INPUT') void saveSettings();
});
$('save').addEventListener('click', saveSettings);
$('reload').addEventListener('click', () => location.reload());
$('limitedOnly').addEventListener('change', renderHistory);
addEventListener('message', event => {
  if (event.source !== parent || event.data?.magpie !== 1 || event.data.event !== 'visibility') return;
  panelVisible = event.data.data?.visible !== false;
  syncVisibility();
});
document.addEventListener('visibilitychange', syncVisibility);
void refresh();
