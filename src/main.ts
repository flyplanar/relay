import { readConfig } from './config.ts';
import { createRelay } from './server.ts';
import { Store } from './store.ts';

process.umask(0o077);
const HOUR = 3_600_000;

const config = readConfig();
const store = new Store(config);
store.cleanup();
const relay = createRelay(config, store);

const report = (message: string, extra: object = {}) => console.log(JSON.stringify({ level: 'info', message, ...extra }));

const timer = setInterval(() => {
  store.cleanup();
  // The only regular log: totals, so that nobody can be followed from it.
  report('hourly', { ...store.stats(), answers: relay.counts() });
}, HOUR);

relay.server.listen(config.port, config.host, () => report('listening', { port: config.port, behindProxy: config.clientIpHeader !== null }));

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  setTimeout(() => relay.server.closeAllConnections(), 5000).unref();
  relay.server.close(() => {
    store.shut();
    process.exit(0);
  });
  relay.server.closeIdleConnections();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
