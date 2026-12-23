import { startRelayServer } from './lib/relay-server.mjs';

let opening;
let retryTimer;

function start(config, wait = 100) {
  if (opening || retryTimer) return opening;
  opening = startRelayServer(config).catch(error => {
    opening = undefined;
    if (error.code !== 'EADDRINUSE') throw error;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      start(config, Math.min(wait * 2, 3000)).catch(error => console.warn('AG Relay 启动失败', error.message));
    }, wait);
    retryTimer.unref?.();
  });
  return opening;
}

export default {
  id: 'agentrouter-relay',
  async server({ directory }, options = {}) {
    await start({ directory, port: options.port });
    return {};
  },
};
