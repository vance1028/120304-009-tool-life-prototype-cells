// 世界状态服务：在本地持有唯一一份合成世界，五个角色节点通过 127.0.0.1 RPC 办理。
// 全合成、全本地：没有真实设备、没有运动控制、没有刀路。
// 角色节点各自保留终端接口与来件日志，权威状态集中在此，保证跨节点视图一致。
import { createServer } from 'node:http';
import { SyntheticClock } from './clock.mjs';
import { seedHistoryWorld, seedHandoverWorld } from './seed.mjs';
import {
  libraryHandlers, libraryQueries, benchHandlers, benchQueries,
  machineHandlers, machineQueries, stallHandlers, stallQueries,
} from './nodes/handlers.mjs';
import { DomainError } from './domain/errors.mjs';

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('消息超过 1MB');
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
}

export function createWorldServer(worldName) {
  const world = worldName === 'handover' ? seedHandoverWorld() : seedHistoryWorld();
  const clock = new SyntheticClock(0);
  const journal = [];
  const inbox = [];
  const emit = record => journal.push({ at: clock.peek(), ...record });

  const registries = {
    stall: { handlers: stallHandlers(world), queries: stallQueries(world) },
    library: { handlers: libraryHandlers(world), queries: libraryQueries(world) },
    bench: { handlers: benchHandlers(world), queries: benchQueries(world) },
    left: { handlers: machineHandlers(world, 'left'), queries: machineQueries(world, 'left') },
    right: { handlers: machineHandlers(world, 'right'), queries: machineQueries(world, 'right') },
  };

  const ctxFor = role => ({
    node: role,
    clock,
    at: given => clock.tick(given),
    state: world,
    emit: record => emit({ role, ...record }),
  });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    try {
      // 角色节点同步办理：/rpc/:role
      const match = url.pathname.match(/^\/rpc\/(stall|library|bench|left|right)$/);
      if (request.method === 'POST' && match) {
        const role = match[1];
        const body = await readBody(request);
        const registry = registries[role];
        const fn = registry.handlers[body.command] ?? registry.queries[body.command];
        if (!fn) {
          return json(response, 400, {
            ok: false, error: `角色 ${role} 无命令 ${body.command}`,
            available: [...Object.keys(registry.handlers), ...Object.keys(registry.queries)],
          });
        }
        try {
          const result = await fn(body.data ?? {}, ctxFor(role));
          return json(response, 200, { ok: true, role, command: body.command, at: clock.peek(), result });
        } catch (error) {
          if (error instanceof DomainError) {
            return json(response, 422, {
              ok: false, domainError: true, code: error.code, error: error.message, details: error.details,
            });
          }
          return json(response, 400, { ok: false, error: error.message });
        }
      }
      // 来件收讫（兼容既有 /commands 202 约定）：target/source 指定角色
      if (request.method === 'POST' && url.pathname === '/commands') {
        const wire = await readBody(request);
        if (!wire || typeof wire.id !== 'string' || !Object.hasOwn(wire, 'data')) {
          return json(response, 400, { error: '命令需要 id 与 data' });
        }
        inbox.push({ receivedAt: clock.peek(), wire });
        const role = wire.target ?? wire.source;
        const registry = registries[role];
        if (registry && registry.handlers[wire.type]) {
          try {
            await registry.handlers[wire.type](wire.data, ctxFor(role));
          } catch (error) {
            emit({ role, kind: 'wire-error', wireId: wire.id, error: error.message });
          }
        }
        return json(response, 202, { kind: 'received', id: wire.id });
      }
      // 分页事件流（兼容既有 /events 约定）
      if (request.method === 'GET' && url.pathname === '/events') {
        const stream = url.searchParams.get('stream') ?? 'journal';
        const after = Number(url.searchParams.get('after') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '50');
        const source = stream === 'inbox' ? inbox : journal;
        if (!Number.isSafeInteger(after) || !Number.isSafeInteger(limit) ||
            after > source.length || limit < 1 || limit > 1000) {
          return json(response, 400, { error: '无法读取此数据段' });
        }
        const items = source.slice(after, after + limit).map((event, index) => ({ offset: after + index, event }));
        const next = after + items.length;
        return json(response, 200, { stream, items, next, complete: next === source.length });
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        return json(response, 200, {
          world: worldName, roles: Object.keys(registries),
          clock: clock.peek(), journal: journal.length, inbox: inbox.length,
        });
      }
      return json(response, 404, { error: '地址不存在' });
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
  });

  server.world = world;
  server.registries = registries;
  server.journal = journal;
  return server;
}
