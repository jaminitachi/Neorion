import { readFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import { join } from 'node:path';

type Case = { id: string; app: string; method: string; path: string };
const state = globalThis as unknown as { trace: string[] };
state.trace = [];

export function mark(name: string) {
  state.trace.push(name);
}

function send(port: number, spec: Case): Promise<number> {
  const body = spec.method === 'GET' || spec.method === 'HEAD' ? '' : '{"value":1}';
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method: spec.method, path: spec.path,
      headers: { origin: 'http://probe.test', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function probe(server: Server, app: string) {
  const cases: Case[] = JSON.parse(readFileSync(join(__dirname, 'cases.json'), 'utf8'));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  for (const spec of cases.filter(item => item.app === app)) {
    state.trace = [];
    const status = await send(port, spec);
    state.trace.forEach((name, index) => process.stdout.write(`CASE ${spec.id} ${index} ${name}\n`));
    process.stdout.write(`CASE ${spec.id} STATUS ${status}\n`);
  }
  server.close();
  process.exit(0);
}
