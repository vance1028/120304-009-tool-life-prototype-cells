// 角色终端节点：在各自端口提供独立终端接口，办理动作转发到本地世界服务。
// 这样"加工机和交换刀库可在各自的终端接口上交换现场来件"得到保留，
// 而权威状态只有一份，避免五个进程各播各种子导致视图分裂。
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { NODES, callRpc, postCommand, worldRoot } from '../mesh.mjs';

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
}

export function createRoleNode(role) {
  const meta = NODES[role];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      if (request.method === 'POST' && url.pathname === '/rpc') {
        const body = await readBody(request);
        const reply = await callRpc(role, body.command, body.data ?? {});
        return json(response, reply.status, reply.body);
      }
      // 现场来件：终端之间交换合成消息（202 收讫）
      if (request.method === 'POST' && url.pathname === '/commands') {
        const wire = await readBody(request);
        const reply = await postCommand(role, wire);
        return json(response, reply.status, reply.body);
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        return json(response, 200, { role, label: meta.label, port: meta.port, world: worldRoot() });
      }
      return json(response, 404, { error: '地址不存在' });
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
  });
  server.role = role;
  return server;
}

// 终端 REPL：输入 "命令 参数JSON"，输入 help 看可用命令（从世界服务拉取）。
export function attachRoleRepl(role) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const prompt = () => process.stdout.write(`[${role}] `);
  prompt();
  rl.on('line', async line => {
    const trimmed = line.trim();
    if (!trimmed) return prompt();
    const [command, ...rest] = trimmed.split(/\s+/);
    if (command === 'help') {
      const reply = await callRpc(role, '__help__', {});
      console.log(JSON.stringify(reply.body?.available ?? reply.body, null, 2));
      return prompt();
    }
    let data = {};
    if (rest.length) {
      try { data = JSON.parse(rest.join(' ')); }
      catch { console.log(JSON.stringify({ ok: false, error: '参数必须是 JSON 对象' })); return prompt(); }
    }
    const reply = await callRpc(role, command, data);
    console.log(JSON.stringify(reply.body, null, 2));
    prompt();
  });
  rl.on('close', () => process.exit(0));
}
