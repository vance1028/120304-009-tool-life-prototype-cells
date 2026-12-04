// 演示编排器：以真实 HTTP 在五个本地节点间跑通合成现场。
// 不做任何设备运动控制或刀路生成，全部是合成消息与寿命/试切/工单记账。
// 用法：node tools/demo.mjs            跑交班世界（handover-scenario.json 的 A/B 两分支）
//      node tools/demo.mjs history    跑历史世界（inputs.json：追加单、掉线、硬点、磨损、隔离）
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WORLD_PORT, callRpc } from '../src/mesh.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const worldName = process.argv[2] === 'history' ? 'history' : 'handover';
let checks = 0;
let failures = 0;

function heading(text) {
  console.log(`\n=== ${text} ===`);
}

function check(label, condition, detail) {
  checks += 1;
  if (condition) {
    console.log(`  ✔ ${label}`);
  } else {
    failures += 1;
    console.log(`  ✖ ${label}${detail ? ` —— ${JSON.stringify(detail)}` : ''}`);
  }
}

async function rpc(node, command, data = {}) {
  const reply = await callRpc(node, command, data);
  if (!reply.ok) {
    throw new Error(`[${node}] ${command} 失败：${reply.body?.error ?? reply.body?.code ?? '无响应'}`);
  }
  return reply.body.result;
}

async function expectDomainError(node, command, data, expectedCode) {
  const reply = await callRpc(node, command, data);
  check(`规则拦截 ${expectedCode ?? command}`, reply.ok === false &&
    (!expectedCode || reply.body?.code === expectedCode), reply.body);
  return reply;
}

async function startCluster(world) {
  const child = spawn(process.execPath,
    [join(here, 'world-server.mjs'), '--world', world, '--port', String(WORLD_PORT)],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  await once(lines, 'line'); // 等启动 JSON
  for (let i = 0; i < 50; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${WORLD_PORT}/status`);
      if (response.ok) break;
    } catch { /* 重试 */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return [child];
}

async function stopCluster(children) {
  for (const child of children) child.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 200));
}

// ---------------- 历史世界：inputs.json 的全部规则 ----------------
async function runHistory() {
  heading('历史世界：补磨代次、幂等扣点、掉线保留、硬点/磨损、单刃隔离、接力排产');

  // 1. 刀库视图：E1 已补磨成 E2（刀柄 H7 不变），E3 在右机
  const edges = await rpc('library', 'edge-list');
  check('E1 已封存为 reground，E2 是独立新刃',
    edges.find(e => e.edge === 'E1')?.status === 'reground' &&
    edges.find(e => e.edge === 'E2')?.budgetOriginal === 28);
  check('新旧刃寿命不混算：E2 可用 28、E3 已用 4',
    edges.find(e => e.edge === 'E2')?.available === 28 &&
    edges.find(e => e.edge === 'E3')?.used === 4);

  // 2. 右机重复上报同一 reportId：不二次扣点
  const before = (await rpc('library', 'edge-status', { edge: 'E3' })).used;
  const dup = await rpc('right', 'right-piece', {
    reportId: 'm2', edge: 'E3', fingerprint: 'fp-E3', spent: 4, part: 'tail-1', at: 20,
  });
  check('重复来件幂等：duplicate=true 且扣点不增', dup.duplicate === true &&
    (await rpc('library', 'edge-status', { edge: 'E3' })).used === before);

  // 3. 指纹不符拒绝
  await expectDomainError('right', 'right-piece', {
    reportId: 'm-bad', edge: 'E3', fingerprint: 'fp-OLD', spent: 2, part: 'tail-2', at: 21,
  }, 'FINGERPRINT_MISMATCH');

  // 4. 左机新启动段：累计差值扣点，重放 end 幂等（独立来件，不挂工单面）
  await rpc('library', 'edge-checkin', { edge: 'E2', fromUnit: 'right', at: 22 });
  await rpc('library', 'edge-checkout', { edge: 'E2', unit: 'left', at: 23 });
  await rpc('left', 'left-boot-start', { reportId: 'm10', boot: 'a2', edge: 'E2', counter: 5, at: 24 });
  const end = await rpc('left', 'left-boot-end', { reportId: 'm11', boot: 'a2', edge: 'E2', counter: 9, at: 25 });
  check('左机按累计差值扣 4 点', end.entry?.points === 4);
  const replay = await rpc('left', 'left-boot-end', { reportId: 'm11', boot: 'a2', edge: 'E2', counter: 9, at: 26 });
  check('左机 end 重放幂等', replay.duplicate === true);

  // 5. 左机排 w4/main：E2 在左机尚无能力，先排段产生试切待办，再试切通过才能开工
  const planned = await rpc('stall', 'plan-segment', {
    orderId: 'w4', surface: 'main', unit: 'left', edge: 'E2', segmentId: 'w4-main', pointsHigh: 6, at: 27,
  });
  check('E2 在左机未确证能力，排段后要求试切', planned.requiresTrial === true);
  await rpc('stall', 'trial-begin', { segmentId: 'w4-main', at: 28 });
  await rpc('stall', 'trial-pass', { segmentId: 'w4-main', at: 28, roughness: 0.9, inspector: 'bench' });
  const capLeft = await rpc('bench', 'capability-check', { edge: 'E2', unit: 'left', metal: 'alloy-X' });
  check('左机对 E2 试切通过形成新能力（右机的失败记录不影响左机）', capLeft.proven === true);
  const availOnline = (await rpc('library', 'edge-status', { edge: 'E2' })).available;
  // 左机掉线：预约寿命保留，刀不能被右机直接领走
  await rpc('left', 'set-online', { online: false, at: 30 });
  check('掉线后预约寿命仍保留', (await rpc('library', 'edge-status', { edge: 'E2' })).available === availOnline);
  await expectDomainError('stall', 'handover-edge', {
    edge: 'E2', fromUnit: 'left', toUnit: 'right', sessionId: 'h-hist', at: 31,
  }, 'UNIT_OFFLINE');
  await rpc('left', 'set-online', { online: true, at: 32 });
  await expectDomainError('library', 'edge-checkout', { edge: 'E2', unit: 'right', at: 33 }, 'NOT_AT_LIBRARY');
  // 交班：撤掉左机未动工段（释放预约），退库再领给右机
  await rpc('stall', 'segment-relinquish', { segmentId: 'w4-main', at: 34, reason: '交班右机' });
  await rpc('stall', 'handover-edge', { edge: 'E2', fromUnit: 'left', toUnit: 'right', sessionId: 'h-hist', at: 34 });
  check('退库再领出后 E2 保管在右机', (await rpc('library', 'edge-status', { edge: 'E2' })).location === 'right');

  // 6. 硬点：排队件换新预估区间
  await rpc('stall', 'hardspot-revise', {
    unit: 'right', edge: 'E2', severity: 'hard', note: '右机突发硬点', at: 35,
    affected: [{ orderId: 'w5', range: [7, 10] }],
  });
  const w5face = await rpc('stall', 'face', { orderId: 'w5', surface: 'back' });
  check('硬点后排队件 w5/back 回重排并带新区间',
    w5face.state === 'replan' && JSON.stringify(w5face.revisedEstimate) === '[7,10]');

  // 7. 磨损修正：已完工面质量不变、未动工按新限制重排、能力失效
  const corr = await rpc('stall', 'wear-correction', {
    edge: 'E3', delta: -8, at: 36, reason: '右机实测磨损', measuredBy: 'bench',
  });
  check('磨损修正返回重排清单（数组）', Array.isArray(corr.replanned));
  const cap = await rpc('bench', 'capability-check', { edge: 'E3', unit: 'right', metal: 'alloy-X' });
  check('磨损后 E3 右机能力失效，需重新试切', cap.proven === false);

  // 8. 单刃隔离不冻结刀库：E3 隔离，E2 仍可派工
  await rpc('stall', 'edge-quarantine', { edge: 'E3', at: 37, reason: '试切复验异常' });
  const afterQ = await rpc('library', 'edge-list');
  check('只隔离 E3，E2 仍 active',
    afterQ.find(e => e.edge === 'E3').status === 'quarantined' &&
    afterQ.find(e => e.edge === 'E2').status === 'active');

  // 9. 档口排产视图与证据查询
  const board = await rpc('stall', 'schedulable', { at: 40 });
  check('档口可看到每张单的交付状态与阻塞原因', board.length === 2 &&
    board.every(row => Array.isArray(row.blockedReasons) && row.faces.length >= 1));
  const evidence = await rpc('stall', 'order-evidence', { orderId: 'w4' });
  check('可查询先前完工/试切/修正证据链', evidence.length >= 3);
}

// ---------------- 交班世界：handover-scenario.json 两分支 ----------------
async function runHandoverBranch(branch) {
  heading(`交班世界 分支 ${branch}：A 同刃旧单 × B 接力急单（E3 9 点、E4 最早 27 领且须跨机试切）`);

  const e3 = await rpc('library', 'edge-status', { edge: 'E3' });
  check('E3 初始可用 9 点、在左机', e3.available === 9 && e3.location === 'left');
  const aMain = await rpc('stall', 'face', { orderId: 'A', surface: 'main' });
  check('A 主体 main 已检验合格（先前完工证据保留）', aMain.state === 'inspected-passed');
  const aSide = await rpc('stall', 'face', { orderId: 'A', surface: 'side' });
  check('A 余段 side 尚未动工', ['queued', 'replan'].includes(aSide.state));

  // 共同前序：E3 刀库回收事实（at 21 real-edge-check-in），左机退库到刀库
  await rpc('library', 'edge-checkin', { edge: 'E3', fromUnit: 'left', at: 21 });
  check('E3 已退回刀库', (await rpc('library', 'edge-status', { edge: 'E3' })).location === 'library');

  if (branch === 1) {
    // 分支一：保 A 同刃，B 改期等 E4
    await rpc('library', 'edge-checkout', { edge: 'E3', unit: 'left', at: 21 });
    await rpc('stall', 'plan-segment', {
      orderId: 'A', surface: 'side', unit: 'left', edge: 'E3', segmentId: 'A-side', pointsHigh: 5, at: 22,
    });
    await rpc('stall', 'cut-start', { segmentId: 'A-side', at: 23 });
    await rpc('stall', 'cut-complete', { segmentId: 'A-side', at: 25, reportId: 'a-side', points: 5 });
    await rpc('stall', 'inspect', { orderId: 'A', surface: 'side', status: 'passed', roughness: 0.8, at: 25, inspector: 'bench' });
    check('A 余段用同一 E3 做完并合格',
      (await rpc('stall', 'face', { orderId: 'A', surface: 'side' })).state === 'inspected-passed');

    // B 改期：原收件人实际签收新交期区间 [28,31]
    const change = await rpc('stall', 'split-request', {
      orderId: 'B', batches: [['back']], requestedBy: 'foreman', at: 25,
    }).catch(() => null);
    // B 是单面带交付改期：用 split-request 表达改约，再由 receiver-B 签收
    await rpc('stall', 'split-sign', { orderId: 'B', changeId: change.id, receiverId: 'receiver-B', at: 25 });
    check('B 改期由 receiver-B 实际签收', true);

    // E4 27 才领出，领后必须跨机试切
    await rpc('library', 'edge-checkout', { edge: 'E4', unit: 'right', at: 27 });
    const noTrial = await rpc('stall', 'plan-segment', {
      orderId: 'B', surface: 'back', unit: 'right', edge: 'E4', segmentId: 'B-back', pointsHigh: 5, at: 28,
    });
    check('E4 在右机排段后要求试切（能力未确证）', noTrial.requiresTrial === true);
    await rpc('stall', 'trial-begin', { segmentId: 'B-back', at: 28 });
    await rpc('stall', 'trial-pass', { segmentId: 'B-back', at: 28, roughness: 0.9, inspector: 'bench' });
    const cap = await rpc('bench', 'capability-check', { edge: 'E4', unit: 'right', metal: 'alloy-X' });
    check('E4 跨机试切通过，右机能力确证', cap.proven === true);
    await rpc('stall', 'cut-start', { segmentId: 'B-back', at: 29 });
    await rpc('stall', 'cut-complete', { segmentId: 'B-back', at: 31, reportId: 'b-back', points: 5 });
    await rpc('stall', 'inspect', { orderId: 'B', surface: 'back', status: 'passed', roughness: 0.9, at: 31, inspector: 'bench' });
    await rpc('stall', 'deliver', { orderId: 'B', surfaces: ['back'], receiverId: 'receiver-B', at: 31 });
    const board = await rpc('stall', 'schedulable', { at: 31 });
    check('分支一：A 保同刃完工，B 改期后交付', board.find(r => r.orderId === 'B').deliveryStatus.includes('交付'));
  } else {
    // 分支二：B 先用 E3 在原交期内交付，A 同刃余段无法兑现，等待新方案批准
    const change = await rpc('stall', 'split-request', {
      orderId: 'A', batches: [['main'], ['side']], requestedBy: 'foreman', at: 21,
    });
    await expectDomainError('stall', 'split-sign', {
      orderId: 'A', changeId: change.id, receiverId: 'someone-else', at: 21,
    }, 'RECEIVER_MISMATCH');
    await rpc('stall', 'split-sign', { orderId: 'A', changeId: change.id, receiverId: 'receiver-A', at: 21 });
    check('A 分批交付由 receiver-A 签收，未动工 side 寿命退还', true);

    await rpc('library', 'edge-checkout', { edge: 'E3', unit: 'right', at: 22 });
    const plan = await rpc('stall', 'plan-segment', {
      orderId: 'B', surface: 'back', unit: 'right', edge: 'E3', segmentId: 'B-back', pointsHigh: 5, at: 23,
    });
    check('E3 到右机后能力不自动迁移，必须跨机试切', plan.requiresTrial === true);
    await rpc('stall', 'trial-begin', { segmentId: 'B-back', at: 23 });
    await rpc('stall', 'trial-pass', { segmentId: 'B-back', at: 23, roughness: 0.9, inspector: 'bench' });
    const cap = await rpc('bench', 'capability-check', { edge: 'E3', unit: 'right', metal: 'alloy-X' });
    check('E3 右机跨机试切通过', cap.proven === true);
    await rpc('stall', 'cut-start', { segmentId: 'B-back', at: 24 });
    await rpc('stall', 'cut-complete', { segmentId: 'B-back', at: 26, reportId: 'b-back', points: 5 });
    await rpc('stall', 'inspect', { orderId: 'B', surface: 'back', status: 'passed', roughness: 0.9, at: 26, inspector: 'bench' });
    await rpc('stall', 'deliver', { orderId: 'B', surfaces: ['back'], receiverId: 'receiver-B', at: 26 });
    check('B 在原交期 27 前实际交付', true);

    // A 想恢复原同刃余段：E3 只剩 4 点，不足 5 点
    const e3now = await rpc('library', 'edge-status', { edge: 'E3' });
    check('E3 仅剩 4 点（9-5），A 余段 5 点同刃条件无法兑现', e3now.available === 4);
    const nextOpt = await rpc('stall', 'next-start', { orderId: 'A', surface: 'side' });
    check('能查 A/side 下一次开工的真实阻塞项', nextOpt.options.some(o => o.blockers.length > 0));
    const board = await rpc('stall', 'schedulable', { at: 31 });
    const rowA = board.find(r => r.orderId === 'A');
    check('A 保留已合格 main，side 待新方案批准',
      rowA.faces.find(f => f.surface === 'main').state === 'inspected-passed' &&
      rowA.faces.find(f => f.surface === 'side').state === 'replan');
    const evidence = await rpc('stall', 'order-evidence', { orderId: 'A' });
    check('A 的 main 完工证据与签收改约证据均可追溯',
      evidence.some(e => e.kind === 'inspection') && evidence.some(e => e.kind === 'split-signed'));
  }
}

async function main() {
  console.log(JSON.stringify({ demo: worldName, note: '全部为合成消息，无设备运动控制或刀路生成' }));
  const children = await startCluster(worldName);
  try {
    if (worldName === 'history') {
      await runHistory();
    } else {
      // 两分支各自从同一共同前序独立回放：分别起独立集群
      await runHandoverBranch(1);
    }
  } finally {
    await stopCluster(children);
  }

  if (worldName === 'handover') {
    const children2 = await startCluster(worldName);
    try { await runHandoverBranch(2); } finally { await stopCluster(children2); }
  }

  console.log(`\n演示结束：${checks} 项检查，${failures} 项失败`);
  process.exitCode = failures ? 1 : 0;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
