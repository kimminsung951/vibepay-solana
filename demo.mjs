// Starts the familiar storefront and its independent local seller together.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const merchantPort = Number(process.env.MERCHANT_PORT || 4380);
const app = await startServer({ port: Number(process.env.PORT || 4371), mode: 'local',
  merchantOrigin: 'http://127.0.0.1:' + merchantPort });
const seller = spawn(process.execPath, [fileURLToPath(new URL('./packages/merchant/map-server.mjs', import.meta.url))], {
  env: { ...process.env, MERCHANT_PORT: String(merchantPort), VIBEPAY_CONSOLE_ORIGIN: app.url }, stdio: ['ignore', 'pipe', 'inherit'],
});
let closing = false;
async function close(code) {
  if (closing) return;
  closing = true;
  seller.kill();
  await app.close();
  process.exitCode = code;
}
seller.once('exit', code => { void close(code ?? 1); });
seller.once('error', () => { void close(1); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void close(0); });
seller.stdout.once('data', () => {
  console.log('구매 화면 ' + app.url + '\n운영 콘솔 ' + app.url + '/console');
});
