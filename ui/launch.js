async function openPanel() {
  await magpie.ready;
  const service = magpie.service || 'http://127.0.0.1:' + ((await magpie.options.get()).port || 38437) + '/';
  const target = new URL(service, location.href);
  if (!target.pathname.endsWith('/')) target.pathname += '/';
  const params = new URLSearchParams();
  if (magpie.theme) params.set('theme', JSON.stringify(magpie.theme));
  if (magpie.visible === false) params.set('visible', 'false');
  target.hash = params;
  location.replace(target.href);
}

openPanel().catch(error => { document.getElementById('status').textContent = error.message; });
