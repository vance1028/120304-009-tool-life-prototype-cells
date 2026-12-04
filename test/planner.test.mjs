import assert from 'node:assert/strict';
import test from 'node:test';
import { createLedger, createEdge, checkout, availablePoints, getEdge } from '../src/domain/ledger.mjs';
import { createTrials, startTrial, completeTrial, hasProvenCapability } from '../src/domain/trials.mjs';
import { createOrderBook, submitOrder, getFace } from '../src/domain/orders.mjs';
import { createMachines, registerUnit, setOnline } from '../src/domain/machines.mjs';
import {
  createPlannerState, planSegment, beginTrial, passTrial, failTrial, startCut,
  completeCut, inspectFace, deliver, handoverEdge, applyHardspot, applyWearCorrection,
  requestSplit, signSplit, recommendForOrder, schedulableOrders, nextStartOptions,
  orderEvidence, quarantine, cancelFaceArrangement, relinquishSegment,
} from '../src/domain/planner.mjs';
import { DomainError } from '../src/domain/errors.mjs';

function world() {
  const ledger = createLedger();
  const trials = createTrials();
  const book = createOrderBook();
  const machines = createMachines();
  registerUnit(machines, { unit: 'left', mode: 'left', label: '左机（累计段旧设备）' });
  registerUnit(machines, { unit: 'right', mode: 'right', label: '右机（单件指纹）' });
  const planner = createPlannerState();
  return { ledger, trials, book, machines, planner };
}

function prove(w, edge, unit, metal, at = 2) {
  const t = startTrial(w.trials, { edge, unit, metal, at });
  completeTrial(w.trials, { trialId: t.id, passed: true, at: at + 1, roughness: 0.9 });
}

test('完整接力：允许分段的工单在两台机各自试切后接力完工', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp1', budget: 30, at: 0 });
  createEdge(w.ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp3', budget: 30, at: 0 });
  checkout(w.ledger, { edge: 'E1', unit: 'left', at: 1 });
  checkout(w.ledger, { edge: 'E3', unit: 'right', at: 1 });
  prove(w, 'E1', 'left', 'alloy-X');
  prove(w, 'E3', 'right', 'alloy-X');
  submitOrder(w.book, {
    id: 'w5', metal: 'alloy-X', receiverId: 'rcv-5',
    surfaces: ['front', 'back'], sameEdge: false, relayAllowed: true,
    estimate: [4, 6], dueAt: 20, at: 4,
  });
  planSegment(w.planner, w, { orderId: 'w5', surface: 'front', unit: 'left', edge: 'E1', segmentId: 's1', pointsHigh: 6, at: 5 });
  startCut(w.planner, w, { segmentId: 's1', at: 6 });
  completeCut(w.planner, w, { segmentId: 's1', at: 7, reportId: 'r1', points: 5 });
  inspectFace(w.planner, w, { orderId: 'w5', surface: 'front', status: 'passed', roughness: 0.9, at: 8, inspector: 'bench' });

  planSegment(w.planner, w, { orderId: 'w5', surface: 'back', unit: 'right', edge: 'E3', segmentId: 's2', pointsHigh: 6, at: 9 });
  startCut(w.planner, w, { segmentId: 's2', at: 10 });
  completeCut(w.planner, w, { segmentId: 's2', at: 11, reportId: 'r2', points: 4 });
  inspectFace(w.planner, w, { orderId: 'w5', surface: 'back', status: 'passed', roughness: 1.0, at: 12, inspector: 'bench' });
  deliver(w.planner, w, { orderId: 'w5', surfaces: ['front', 'back'], at: 13, receiverId: 'rcv-5' });

  const view = schedulableOrders(w.planner, w, { at: 13 });
  assert.equal(view[0].deliveryStatus, '已全部交付');
  const evidence = orderEvidence(w.planner, w, { orderId: 'w5' });
  assert.ok(evidence.some(item => item.kind === 'delivery'));
  assert.ok(evidence.some(item => item.kind === 'inspection'));
});

test('同刃工单：主体完工后改派别的刀刃被拒；磨损修正后未动工面重排', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp3', budget: 20, at: 0 });
  createEdge(w.ledger, { edge: 'E4', holder: 'H10', fingerprint: 'fp4', budget: 20, at: 0 });
  checkout(w.ledger, { edge: 'E3', unit: 'left', at: 1 });
  prove(w, 'E3', 'left', 'alloy-X');
  prove(w, 'E4', 'right', 'alloy-X');
  submitOrder(w.book, {
    id: 'A', metal: 'alloy-X', receiverId: 'receiver-A',
    surfaces: ['main', 'side'], sameEdge: true, relayAllowed: false,
    estimate: [4, 5], dueAt: 30, at: 4,
  });
  planSegment(w.planner, w, { orderId: 'A', surface: 'main', unit: 'left', edge: 'E3', segmentId: 'A-main', pointsHigh: 5, at: 5 });
  startCut(w.planner, w, { segmentId: 'A-main', at: 6 });
  completeCut(w.planner, w, { segmentId: 'A-main', at: 7, reportId: 'rA1', points: 4 });
  inspectFace(w.planner, w, { orderId: 'A', surface: 'main', status: 'passed', roughness: 0.7, at: 8, inspector: 'bench' });

  checkout(w.ledger, { edge: 'E4', unit: 'left', at: 9 });
  assert.throws(() => planSegment(w.planner, w, {
    orderId: 'A', surface: 'side', unit: 'left', edge: 'E4', segmentId: 'A-side-x', pointsHigh: 5, at: 10,
  }), /同刃/);

  planSegment(w.planner, w, { orderId: 'A', surface: 'side', unit: 'left', edge: 'E3', segmentId: 'A-side', pointsHigh: 5, at: 11 });
  // 磨损修正：预算 20 已用 4，再 -13 后余 3，不足以兑现 5 点的未动工预约
  const result = applyWearCorrection(w.planner, w, { edge: 'E3', delta: -13, at: 12, reason: '磨损修正', measuredBy: 'bench' });
  assert.ok(result.replanned.length >= 1);
  assert.equal(getFace(w.book, 'A', 'main').state, 'inspected-passed');
  assert.equal(getFace(w.book, 'A', 'side').state, 'replan');
  assert.equal(hasProvenCapability(w.trials, { edge: 'E3', unit: 'left', metal: 'alloy-X' }), false);
  assert.throws(() => startCut(w.planner, w, { segmentId: 'A-side', at: 13 }), DomainError);
});

test('试切不适配：取消未兑现安排并释放预约，已加工依据保留', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E2', holder: 'H7', fingerprint: 'fp2', budget: 15, at: 0 });
  checkout(w.ledger, { edge: 'E2', unit: 'right', at: 1 });
  submitOrder(w.book, {
    id: 'w8', metal: 'alloy-X', receiverId: 'r8',
    surfaces: ['slot'], sameEdge: false, relayAllowed: true,
    estimate: [3, 5], at: 2,
  });
  const planned = planSegment(w.planner, w, { orderId: 'w8', surface: 'slot', unit: 'right', edge: 'E2', segmentId: 's8', pointsHigh: 5, at: 3 });
  assert.equal(planned.requiresTrial, true);
  const availableBefore = availablePoints(w.ledger, 'E2');
  const trial = beginTrial(w.planner, w, { segmentId: 's8', at: 4 });
  failTrial(w.planner, w, { segmentId: 's8', at: 5, roughness: 3.4, reason: '振纹不适配' });
  assert.equal(getFace(w.book, 'w8', 'slot').state, 'replan');
  assert.equal(availablePoints(w.ledger, 'E2'), 15);
  assert.ok(availableBefore < 15);
  assert.equal(orderEvidence(w.planner, w, { orderId: 'w8', kind: 'trial-failed' }).length, 1);
  assert.ok(trial.id);
});

test('分批交付：原收件人签收变更后才退还未用寿命，错人签收被拒', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp3', budget: 20, at: 0 });
  checkout(w.ledger, { edge: 'E3', unit: 'left', at: 1 });
  prove(w, 'E3', 'left', 'alloy-X');
  submitOrder(w.book, {
    id: 'A2', metal: 'alloy-X', receiverId: 'receiver-A',
    surfaces: ['main', 'side'], sameEdge: true, relayAllowed: false,
    estimate: [4, 5], at: 4,
  });
  planSegment(w.planner, w, { orderId: 'A2', surface: 'main', unit: 'left', edge: 'E3', segmentId: 'm', pointsHigh: 5, at: 5 });
  startCut(w.planner, w, { segmentId: 'm', at: 6 });
  completeCut(w.planner, w, { segmentId: 'm', at: 7, reportId: 'rm', points: 4 });
  inspectFace(w.planner, w, { orderId: 'A2', surface: 'main', status: 'passed', roughness: 0.8, at: 8, inspector: 'bench' });
  planSegment(w.planner, w, { orderId: 'A2', surface: 'side', unit: 'left', edge: 'E3', segmentId: 'sd', pointsHigh: 5, at: 9 });
  const held = availablePoints(w.ledger, 'E3');
  const change = requestSplit(w.planner, w, { orderId: 'A2', batches: [['main'], ['side']], at: 10, requestedBy: 'foreman' });
  assert.equal(availablePoints(w.ledger, 'E3'), held); // 未签收不退还
  assert.throws(() => signSplit(w.planner, w, { orderId: 'A2', changeId: change.id, receiverId: 'someone-else', at: 11 }), /原收件人/);
  const signed = signSplit(w.planner, w, { orderId: 'A2', changeId: change.id, receiverId: 'receiver-A', at: 12 });
  assert.equal(signed.releasedReservations.length, 1);
  assert.equal(availablePoints(w.ledger, 'E3'), held + 5);
  assert.equal(getFace(w.book, 'A2', 'side').state, 'replan');
  assert.equal(orderEvidence(w.planner, w, { orderId: 'A2', surface: 'main', kind: 'inspection' }).length, 1);
});

test('交班保管链：左机掉线保留预约，退库后右机才能领刀并跨机试切', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp3', budget: 20, at: 0 });
  checkout(w.ledger, { edge: 'E3', unit: 'left', at: 1 });
  prove(w, 'E3', 'left', 'alloy-X');
  submitOrder(w.book, {
    id: 'B', metal: 'alloy-X', receiverId: 'receiver-B',
    surfaces: ['back'], sameEdge: false, relayAllowed: true,
    estimate: [4, 5], dueAt: 27, at: 4,
  });
  planSegment(w.planner, w, { orderId: 'B', surface: 'back', unit: 'left', edge: 'E3', segmentId: 'b-left', pointsHigh: 5, at: 5 });
  setOnline(w.machines, { unit: 'left', online: false, at: 6 });
  assert.equal(getEdge(w.ledger, 'E3').location.holder, 'left');
  assert.throws(() => handoverEdge(w.planner, w, { edge: 'E3', fromUnit: 'left', toUnit: 'right', at: 7, sessionId: 'h1' }), /掉线/);
  setOnline(w.machines, { unit: 'left', online: true, at: 8 });
  assert.throws(() => checkout(w.ledger, { edge: 'E3', unit: 'right', at: 9 }), DomainError);
  handoverEdge(w.planner, w, { edge: 'E3', fromUnit: 'left', toUnit: 'right', at: 10, sessionId: 'h1' });
  assert.equal(getEdge(w.ledger, 'E3').location.holder, 'right');
  assert.equal(hasProvenCapability(w.trials, { edge: 'E3', unit: 'right', metal: 'alloy-X' }), false);
  // 左机原安排随交班撤段、预约释放，再在右机重新排段
  relinquishSegment(w.planner, w, { segmentId: 'b-left', at: 10, reason: '交班右机接力' });
  assert.equal(availablePoints(w.ledger, 'E3'), 20);
  const replanned = planSegment(w.planner, w, { orderId: 'B', surface: 'back', unit: 'right', edge: 'E3', segmentId: 'b-right', pointsHigh: 5, at: 11 });
  assert.equal(replanned.requiresTrial, true);
  const trial2 = beginTrial(w.planner, w, { segmentId: 'b-right', at: 12 });
  passTrial(w.planner, w, { segmentId: 'b-right', at: 13, roughness: 0.9, inspector: 'bench' });
  assert.equal(hasProvenCapability(w.trials, { edge: 'E3', unit: 'right', metal: 'alloy-X' }), true);
  startCut(w.planner, w, { segmentId: 'b-right', at: 14 });
  assert.ok(trial2.id);
});

test('硬点修正排队件区间；档口视图标出延误与阻塞原因', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp1', budget: 30, at: 0 });
  checkout(w.ledger, { edge: 'E1', unit: 'left', at: 1 });
  prove(w, 'E1', 'left', 'alloy-X');
  submitOrder(w.book, {
    id: 'w10', metal: 'alloy-X', receiverId: 'r10',
    surfaces: ['a', 'b'], sameEdge: false, relayAllowed: true,
    estimate: [3, 4], dueAt: 8, at: 4,
  });
  applyHardspot(w.planner, w, {
    unit: 'left', at: 5, edge: 'E1', severity: 'hard', note: '突发硬点',
    affected: [{ orderId: 'w10', range: [6, 9] }],
  });
  const face = getFace(w.book, 'w10', 'a');
  assert.deepEqual(face.revisedEstimate, [6, 9]);
  assert.equal(face.state, 'replan');
  const view = schedulableOrders(w.planner, w, { at: 20 });
  assert.equal(view[0].late, true);
  assert.ok(view[0].blockedReasons.includes('等待重新排产'));
});

test('追加单推荐与下一次开工查询给出真实阻塞项', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp3', budget: 20, at: 0 });
  createEdge(w.ledger, { edge: 'E4', holder: 'H10', fingerprint: 'fp4', budget: 20, at: 0, location: 'library' });
  checkout(w.ledger, { edge: 'E3', unit: 'right', at: 1 });
  prove(w, 'E3', 'right', 'alloy-X');
  submitOrder(w.book, {
    id: 'B2', metal: 'alloy-X', receiverId: 'receiver-B',
    surfaces: ['tail'], sameEdge: false, relayAllowed: true,
    estimate: [4, 5], dueAt: 27, at: 4,
  });
  const advice = recommendForOrder(w.planner, w, { orderId: 'B2' });
  const rightE3 = advice.candidates.find(item => item.edge === 'E3' && item.unit === 'right');
  assert.equal(rightE3.enough && rightE3.edgeAtUnit && rightE3.capabilityProven, true);
  assert.ok(advice.feasible.some(item => item.edge === 'E3' && item.unit === 'right'));
  const rightE4 = advice.candidates.find(item => item.edge === 'E4' && item.unit === 'right');
  assert.equal(rightE4.needsCheckout, true);
  assert.equal(rightE4.needsTrial, true);
  const options = nextStartOptions(w.planner, w, { orderId: 'B2', surface: 'tail' });
  assert.ok(options.options.every(item => item.blockers.includes('尚未派刀')));
});

test('隔离单刃不冻结刀库，且取消安排保留已加工依据', () => {
  const w = world();
  createEdge(w.ledger, { edge: 'E2', holder: 'H7', fingerprint: 'fp2', budget: 15, at: 0 });
  createEdge(w.ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp3', budget: 15, at: 0 });
  checkout(w.ledger, { edge: 'E2', unit: 'right', at: 1 });
  checkout(w.ledger, { edge: 'E3', unit: 'right', at: 1 });
  prove(w, 'E2', 'right', 'alloy-X');
  prove(w, 'E3', 'right', 'alloy-X');
  submitOrder(w.book, {
    id: 'w11', metal: 'alloy-X', receiverId: 'r11',
    surfaces: ['x', 'y'], sameEdge: false, relayAllowed: true,
    estimate: [2, 3], at: 4,
  });
  planSegment(w.planner, w, { orderId: 'w11', surface: 'x', unit: 'right', edge: 'E2', segmentId: 'x', pointsHigh: 3, at: 5 });
  startCut(w.planner, w, { segmentId: 'x', at: 6 });
  completeCut(w.planner, w, { segmentId: 'x', at: 7, reportId: 'rx', points: 2 });
  inspectFace(w.planner, w, { orderId: 'w11', surface: 'x', status: 'passed', roughness: 0.9, at: 8, inspector: 'bench' });
  planSegment(w.planner, w, { orderId: 'w11', surface: 'y', unit: 'right', edge: 'E2', segmentId: 'y', pointsHigh: 3, at: 9 });
  quarantine(w.planner, w, { edge: 'E2', at: 10, reason: '突发硬点损伤' });
  assert.equal(getFace(w.book, 'w11', 'y').state, 'replan');
  assert.equal(getFace(w.book, 'w11', 'x').state, 'inspected-passed');
  planSegment(w.planner, w, { orderId: 'w11', surface: 'y', unit: 'right', edge: 'E3', segmentId: 'y2', pointsHigh: 3, at: 11 });
});
