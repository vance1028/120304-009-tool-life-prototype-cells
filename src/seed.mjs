// 合成现场种子：把 inputs.json 的领域资料建成可办理的初始状态。
// 另建 handover 世界，对应 handover-scenario.json 的 A/B 交班脚本。
import { createLedger, createEdge, checkout, checkIn, regrind, commitUsage } from './domain/ledger.mjs';
import { createTrials, startTrial, completeTrial } from './domain/trials.mjs';
import { createOrderBook, submitOrder, pushEvidence } from './domain/orders.mjs';
import { createMachines, registerUnit, leftBootStart, leftBootEnd, rightPieceReport } from './domain/machines.mjs';
import { createPlannerState, planSegment, completeCut, inspectFace, startCut } from './domain/planner.mjs';

// 历史世界：复刻 inputs.json —— H7 已从 E1 补磨到 E2，E3 在右机，w4 同刃、w5 接力。
export function seedHistoryWorld() {
  const ledger = createLedger();
  const trials = createTrials();
  const book = createOrderBook();
  const machines = createMachines();
  registerUnit(machines, { unit: 'left', mode: 'left', label: '左加工机（累计段旧设备）' });
  registerUnit(machines, { unit: 'right', mode: 'right', label: '右加工机（单件指纹）' });
  const planner = createPlannerState();

  // E1：左机用过 13 点后退库补磨为 E2（刀柄 H7 不变）
  createEdge(ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp-E1', budget: 20, at: 1 });
  checkout(ledger, { edge: 'E1', unit: 'left', at: 2 });
  leftBootStart(machines, { unit: 'left', reportId: 'm1', boot: 'a1', edge: 'E1', counter: 13, at: 3, orderId: 'w4' });
  leftBootEnd(machines, ledger, { unit: 'left', reportId: 'm3', boot: 'a1', edge: 'E1', counter: 18, at: 4, orderId: 'w4' });
  checkIn(ledger, { edge: 'E1', fromUnit: 'left', at: 5 });
  regrind(ledger, { holder: 'H7', fromEdge: 'E1', newEdge: 'E2', newFingerprint: 'fp-E2', newBudget: 28, at: 6 });
  // E2 已领给右机；左机试切合格、右机试切不合格（能力不跨工位）
  checkout(ledger, { edge: 'E2', unit: 'right', at: 7 });
  let t = startTrial(trials, { edge: 'E1', unit: 'left', metal: 'alloy-X', at: 8 });
  completeTrial(trials, { trialId: t.id, passed: true, at: 9, roughness: 0.9 });
  t = startTrial(trials, { edge: 'E2', unit: 'right', metal: 'alloy-X', at: 10 });
  completeTrial(trials, { trialId: t.id, passed: false, at: 11, roughness: 3.2, note: '振纹' });

  // E3：右机，本件已扣 4 点，试切合格
  createEdge(ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp-E3', budget: 17, at: 1 });
  checkout(ledger, { edge: 'E3', unit: 'right', at: 2 });
  rightPieceReport(machines, ledger, {
    unit: 'right', reportId: 'm2', edge: 'E3', fingerprint: 'fp-E3', spent: 4, part: 'tail-1', at: 3,
  });
  t = startTrial(trials, { edge: 'E3', unit: 'right', metal: 'alloy-X', at: 8 });
  completeTrial(trials, { trialId: t.id, passed: true, at: 9, roughness: 0.8 });

  // 工单 w4（同刃）、w5（接力）
  submitOrder(book, {
    id: 'w4', metal: 'alloy-X', receiverId: 'rcv-w4',
    surfaces: ['main', 'side'], sameEdge: true, relayAllowed: false,
    estimate: [5, 8], at: 12,
  });
  submitOrder(book, {
    id: 'w5', metal: 'alloy-X', receiverId: 'rcv-w5',
    surfaces: ['back'], sameEdge: false, relayAllowed: true,
    estimate: [4, 6], at: 12,
  });
  return { ledger, trials, book, machines, planner };
}

// 交班世界：对应 handover-scenario.json —— A 同刃（E3，主体 main 已合格，余段 side 5 点），
// B 接力急单（5 点，交期 27），备刀 E4 最早 27 才能领、且必须跨机试切。
export function seedHandoverWorld() {
  const ledger = createLedger();
  const trials = createTrials();
  const book = createOrderBook();
  const machines = createMachines();
  registerUnit(machines, { unit: 'left', mode: 'left', label: '左加工机（累计段旧设备）' });
  registerUnit(machines, { unit: 'right', mode: 'right', label: '右加工机（单件指纹）' });
  const planner = createPlannerState();

  // E3：合同写明可用 9 点，物理上是同一刀刃，左机已对 A 试切合格
  createEdge(ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp-E3', budget: 18, at: 1 });
  checkout(ledger, { edge: 'E3', unit: 'left', at: 2 });
  let t = startTrial(trials, { edge: 'E3', unit: 'left', metal: 'alloy-X', at: 3 });
  completeTrial(trials, { trialId: t.id, passed: true, at: 4, roughness: 0.8 });
  // E4：备刀，尚在刀库，27 才可领，无任何试切能力
  createEdge(ledger, { edge: 'E4', holder: 'H10', fingerprint: 'fp-E4', budget: 20, at: 1, location: 'library' });

  // A：同刃单，main 已切完并检验合格（at 17），side 未动工，余 5 点
  submitOrder(book, {
    id: 'A', metal: 'alloy-X', receiverId: 'receiver-A',
    surfaces: ['main', 'side'], sameEdge: true, relayAllowed: false,
    estimate: [4, 5], dueAt: 30, at: 5, note: '关键面必须同一经试切刀刃',
  });
  planSegment(planner, { book, ledger, trials, machines },
    { orderId: 'A', surface: 'main', unit: 'left', edge: 'E3', segmentId: 'A-main', pointsHigh: 9, pointsLow: 5, at: 6 });
  startCut(planner, { book, machines }, { segmentId: 'A-main', at: 15 });
  // 实证 9 点（合同口径），台账实际扣 9
  commitUsage(ledger, { edge: 'E3', unit: 'left', reportId: 'a-main-cut', points: 9, at: 17, orderId: 'A', surface: 'main' });
  completeCut(planner, { book, machines }, { segmentId: 'A-main', at: 17, reportId: 'a-main-cut', points: 9 });
  inspectFace(planner, { book }, { orderId: 'A', surface: 'main', status: 'passed', roughness: 0.7, at: 17, inspector: 'bench' });

  // B：接力急单，交期 27，可改期签收
  submitOrder(book, {
    id: 'B', metal: 'alloy-X', receiverId: 'receiver-B',
    surfaces: ['back'], sameEdge: false, relayAllowed: true,
    estimate: [4, 5], dueAt: 27, at: 21, note: '急单，允许两台分段',
  });
  pushEvidence(book, { kind: 'late-new-order', at: 21, orderId: 'B', payload: { deliveryAt: 27 } });
  return { ledger, trials, book, machines, planner };
}
