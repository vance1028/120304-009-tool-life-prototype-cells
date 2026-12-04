import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = join(here, '..', 'tools', 'world-server.mjs');

// 每个测试起独立世界服务，端口 0 动态分配，避免并发 EADDRINUSE。
async function withWorld(worldName, fn) {
  const child = spawn(process.execPath,
    [serverPath, '--world', worldName, '--port', '0'],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const [{ port }] = await Promise.race([
    once(lines, 'line').then(([line]) => [JSON.parse(line)]),
    once(child, 'exit').then(() => { throw new Error('世界服务启动失败'); }),
  ]);
  const testRoot = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(`${testRoot}/status`);
      if (response.ok) break;
    } catch { /* 重试 */ }
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  try {
    await fn(testRoot);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
}

async function rpc(testRoot, role, command, data = {}) {
  const response = await fetch(`${testRoot}/rpc/${role}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command, data }),
  });
  return { status: response.status, body: await response.json() };
}

test('世界服务：五角色路由、领域错误 422、未知命令 400', async () => {
  await withWorld('handover', async testRoot => {
    const status = await (await fetch(`${testRoot}/status`)).json();
    assert.deepEqual(status.roles.sort(), ['bench', 'left', 'library', 'right', 'stall']);

    const ok = await rpc(testRoot, 'library', 'edge-status', { edge: 'E3' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.result.edge, 'E3');

    const bad = await rpc(testRoot, 'library', 'edge-checkout', { edge: 'E4', unit: 'right', at: 5 });
    // E4 在刀库，领给右机本应成功；换一个必然失败的：重复领出
    assert.equal(bad.status, 200);
    const again = await rpc(testRoot, 'library', 'edge-checkout', { edge: 'E4', unit: 'right', at: 6 });
    assert.equal(again.status, 422);
    assert.equal(again.body.domainError, true);
    assert.ok(again.body.code);

    const unknown = await rpc(testRoot, 'stall', 'no-such-command', {});
    assert.equal(unknown.status, 400);
    assert.ok(unknown.body.available.includes('order-submit'));
  });
});

test('来件契约：/commands 收讫 202、未知类型保留不丢、/events 可分页重放', async () => {
  await withWorld('history', async testRoot => {
    // 业务来件：左机掉线（收讫语义，效果经机器查询验证）
    const wire = { id: 'wire-tt-1', source: 'left', target: 'left', type: 'set-online', data: { online: false, at: 40 } };
    const accepted = await fetch(`${testRoot}/commands`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(wire),
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { kind: 'received', id: 'wire-tt-1' });
    const machine = await rpc(testRoot, 'left', 'machine-status', {});
    assert.equal(machine.body.result.online, false);

    // 无法识别的来件也不丢，保留在 inbox
    const odd = await fetch(`${testRoot}/commands`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'wire-tt-2', source: 'bench', target: 'bench', type: 'mystery', data: {} }),
    });
    assert.equal(odd.status, 202);
    const inbox = await (await fetch(`${testRoot}/events?stream=inbox&after=0&limit=10`)).json();
    assert.ok(inbox.items.some(item => item.event.wire.id === 'wire-tt-2'));
    assert.equal(inbox.complete, true);

    // 两条会留痕的刀库来件，用于 journal 分页与偏移重放
    for (const [id, type, data] of [
      ['wire-tt-3', 'edge-checkin', { edge: 'E3', fromUnit: 'right', at: 41 }],
      ['wire-tt-4', 'edge-checkout', { edge: 'E3', unit: 'right', at: 42 }],
    ]) {
      const r = await fetch(`${testRoot}/commands`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, source: 'library', target: 'library', type, data }),
      });
      assert.equal(r.status, 202);
    }
    const page1 = await (await fetch(`${testRoot}/events?stream=journal&after=0&limit=2`)).json();
    assert.equal(page1.items.length, 2);
    assert.equal(page1.next, 2);
    const replay = await (await fetch(`${testRoot}/events?stream=journal&after=0&limit=2`)).json();
    assert.deepEqual(replay.items, page1.items);
    const tail = await (await fetch(`${testRoot}/events?stream=journal&after=${page1.next}&limit=1000`)).json();
    assert.equal(tail.complete, true);
  });
});

test('跨机接力完整链路经 HTTP 办理，且权威状态唯一', async () => {
  await withWorld('handover', async testRoot => {
    await rpc(testRoot, 'library', 'edge-checkin', { edge: 'E3', fromUnit: 'left', at: 21 });
    await rpc(testRoot, 'library', 'edge-checkout', { edge: 'E3', unit: 'right', at: 22 });
    const plan = await rpc(testRoot, 'stall', 'plan-segment', {
      orderId: 'B', surface: 'back', unit: 'right', edge: 'E3', segmentId: 'http-B', pointsHigh: 5, at: 23,
    });
    assert.equal(plan.body.result.requiresTrial, true);
    await rpc(testRoot, 'stall', 'trial-begin', { segmentId: 'http-B', at: 23 });
    await rpc(testRoot, 'stall', 'trial-pass', { segmentId: 'http-B', at: 23, roughness: 0.9, inspector: 'bench' });
    await rpc(testRoot, 'stall', 'cut-start', { segmentId: 'http-B', at: 24 });
    await rpc(testRoot, 'stall', 'cut-complete', { segmentId: 'http-B', at: 26, reportId: 'http-cut', points: 5 });
    await rpc(testRoot, 'stall', 'inspect', { orderId: 'B', surface: 'back', status: 'passed', roughness: 0.9, at: 26, inspector: 'bench' });
    const deliver = await rpc(testRoot, 'stall', 'deliver', { orderId: 'B', surfaces: ['back'], receiverId: 'receiver-B', at: 26 });
    assert.equal(deliver.body.result, 'delivered');
    // 刀库与档口看到的是同一份世界
    const edge = await rpc(testRoot, 'library', 'edge-status', { edge: 'E3' });
    assert.equal(edge.body.result.available, 4);
  });
});
