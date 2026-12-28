import { readFileSync, unlinkSync } from 'node:fs';
import { createKeyProxy } from './key-proxy.js';

// node key-proxy.cjs <key file> [port]: reads the key, deletes the file, serves on 127.0.0.1.
const [keyFile, portArg] = process.argv.slice(2);
if (!keyFile) {
  process.stderr.write('usage: key-proxy <key file> [port]\n');
  process.exit(2);
}
const key = readFileSync(keyFile, 'utf8').trim();
try {
  unlinkSync(keyFile);
} catch {
  // Already gone.
}
if (!key) {
  process.stderr.write('the key file is empty\n');
  process.exit(2);
}
const port = Number(portArg ?? 8788);
const maxRequests = Number(process.env['MAX_REQUESTS'] ?? 300) || 300;
createKeyProxy({ key, maxRequests, log: (l) => process.stdout.write(`${l}\n`) }).listen(port, '127.0.0.1', () => {
  process.stdout.write(`key proxy on 127.0.0.1:${port}, at most ${maxRequests} requests\n`);
});
