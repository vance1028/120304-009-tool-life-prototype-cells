// 一键拉起本地加工接力集群：1 个世界状态服务 + 5 个角色终端节点。
// 用法：node tools/run-cluster.mjs [--world handover]
// 全部 127.0.0.1 本地合成消息，无设备运动控制、无刀路生成。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { NODES, WORLD_PORT } from '../src/mesh.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const world = process.argv.includes('--world')
  ? process.argv[process.argv.indexOf('--world') + 1]
  : 'history';

function launch(label, args) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = `[${label}] `;
  child.stdout.on('data', chunk => process.stdout.write(
    String(chunk).split('\n').filter(Boolean).map(line => prefix + line).join('\n') + '\n'));
  child.stderr.on('data', chunk => process.stderr.write(prefix + String(chunk)));
  child.on('exit', code => console.log(`${prefix}退出 code=${code}`));
  return child;
}

const children = [
  launch('world', [join(here, 'world-server.mjs'), '--world', world, '--port', String(WORLD_PORT)]),
];
for (const [role, script] of [
  ['stall', 'stall.mjs'], ['library', 'library.mjs'], ['left', 'left-machine.mjs'],
  ['right', 'right-machine.mjs'], ['bench', 'bench.mjs'],
]) {
  children.push(launch(role, [join(here, 'nodes', script), '--no-repl']));
}

const shutdown = () => {
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 300);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
console.log(JSON.stringify({
  world: `http://127.0.0.1:${WORLD_PORT}`,
  terminals: Object.fromEntries(Object.entries(NODES).map(([k, v]) => [k, v.port])),
  hint: '另开终端可对各角色端口 POST /rpc，或运行 node tools/demo.mjs',
}));
