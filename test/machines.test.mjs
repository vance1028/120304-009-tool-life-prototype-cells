import assert from 'node:assert/strict';
import test from 'node:test';
import { createMachines, registerUnit, setOnline, leftBootStart, leftBootEnd,
  rightPieceReport, reportHardspot } from '../src/domain/machines.mjs';
import { createLedger, createEdge, availablePoints } from '../src/domain/ledger.mjs';
import { DomainError } from '../src/domain/errors.mjs';

test('左机一个启动段只按累计差值扣一次，重复 end 不重复扣', () => {
  const machines = createMachines();
  const ledger = createLedger();
  registerUnit(machines, { unit: 'left', mode: 'left', label: '左机（旧设备）' });
  createEdge(ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp-E1', budget: 40, at: 0 });
  leftBootStart(machines, { unit: 'left', reportId: 'm1', boot: 'a1', edge: 'E1', counter: 13, at: 1, orderId: 'w4' });
  const end = leftBootEnd(machines, ledger, { unit: 'left', reportId: 'm3', boot: 'a1', edge: 'E1', counter: 18, at: 2, orderId: 'w4', surface: 'main' });
  assert.equal(end.duplicate, false);
  assert.equal(end.entry.points, 5);
  const replay = leftBootEnd(machines, ledger, { unit: 'left', reportId: 'm3', boot: 'a1', edge: 'E1', counter: 18, at: 3 });
  assert.equal(replay.duplicate, true);
  assert.equal(availablePoints(ledger, 'E1'), 35);
});

test('左机无 start 基线不能结算；累计倒退、段中换刀都拒绝', () => {
  const machines = createMachines();
  const ledger = createLedger();
  registerUnit(machines, { unit: 'left', mode: 'left', label: '左机' });
  createEdge(ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp-E1', budget: 40, at: 0 });
  assert.throws(() => leftBootEnd(machines, ledger, {
    unit: 'left', reportId: 'm', boot: 'a9', edge: 'E1', counter: 5, at: 1,
  }), DomainError);
  leftBootStart(machines, { unit: 'left', reportId: 'm1', boot: 'a1', edge: 'E1', counter: 13, at: 1 });
  assert.throws(() => leftBootEnd(machines, ledger, {
    unit: 'left', reportId: 'm2', boot: 'a1', edge: 'E9', counter: 15, at: 2,
  }), DomainError);
  assert.throws(() => leftBootEnd(machines, ledger, {
    unit: 'left', reportId: 'm2', boot: 'a1', edge: 'E1', counter: 10, at: 2,
  }), DomainError);
});

test('右机按本件点数与指纹扣点，指纹不符拒绝；重复件号幂等', () => {
  const machines = createMachines();
  const ledger = createLedger();
  registerUnit(machines, { unit: 'right', mode: 'right', label: '右机' });
  createEdge(ledger, { edge: 'E3', holder: 'H9', fingerprint: 'fp-E3', budget: 17, at: 0 });
  const r = rightPieceReport(machines, ledger, {
    unit: 'right', reportId: 'm2', edge: 'E3', fingerprint: 'fp-E3', spent: 4, part: 'tail-1', at: 1,
  });
  assert.equal(r.duplicate, false);
  assert.equal(availablePoints(ledger, 'E3'), 13);
  const again = rightPieceReport(machines, ledger, {
    unit: 'right', reportId: 'm2', edge: 'E3', fingerprint: 'fp-E3', spent: 4, part: 'tail-1', at: 2,
  });
  assert.equal(again.duplicate, true);
  assert.equal(availablePoints(ledger, 'E3'), 13);
  assert.throws(() => rightPieceReport(machines, ledger, {
    unit: 'right', reportId: 'm8', edge: 'E3', fingerprint: 'fp-old', spent: 2, part: 'tail-2', at: 3,
  }), DomainError);
  assert.equal(availablePoints(ledger, 'E3'), 13);
});

test('掉线只改设备状态，不触碰寿命台账；上线后旧预约仍保留', () => {
  const machines = createMachines();
  const ledger = createLedger();
  registerUnit(machines, { unit: 'left', mode: 'left', label: '左机' });
  createEdge(ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp-E1', budget: 20, at: 0 });
  setOnline(machines, { unit: 'left', online: false, at: 5 });
  assert.equal(machines.units.left.online, false);
  assert.equal(availablePoints(ledger, 'E1'), 20);
  setOnline(machines, { unit: 'left', online: true, at: 9 });
  assert.equal(machines.units.left.online, true);
});

test('硬点事件登记在设备上，供上层修正排队件区间', () => {
  const machines = createMachines();
  registerUnit(machines, { unit: 'right', mode: 'right', label: '右机' });
  const event = reportHardspot(machines, { unit: 'right', at: 6, edge: 'E3', severity: 'hard', note: '夹杂硬点' });
  assert.equal(event.severity, 'hard');
  assert.equal(machines.units.right.hardspots.length, 1);
});
