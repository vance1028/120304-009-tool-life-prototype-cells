// 角色节点启动公共逻辑
import { createRoleNode, attachRoleRepl } from './role-node.mjs';
import { NODES } from '../mesh.mjs';

export async function startRoleNode(role, { repl = true } = {}) {
  const server = createRoleNode(role);
  const port = NODES[role].port;
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  console.log(JSON.stringify({ node: role, label: NODES[role].label, port, world: 'http://127.0.0.1:4100' }));
  if (repl) attachRoleRepl(role);
  return server;
}

export function parseNodeArgs(argv) {
  return { repl: !argv.includes('--no-repl') };
}
