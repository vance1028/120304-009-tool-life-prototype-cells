import assert from 'node:assert/strict';
import test from 'node:test';
import { createLedger, createEdge, regrind, checkout, checkIn, reserve, commitUsage,
  releaseReservation, correctWear, quarantineEdge, availablePoints, summarizeEdge, getEdge } from '../src/domain/ledger.mjs';
import { DomainError } from '../src/domain/errors.mjs';

function seed() {
  const ledger = createLedger();
  createEdge(ledger, { edge: 'E1', holder: 'H7', fingerprint: 'fp-E1', budget: 20, at: 1 });
  return ledger;
}

test('刀柄号码不变，补磨后新旧刀刃寿命不混算', () => {
  const ledger = seed();
  commitUsage(ledger, { edge: 'E1', unit: 'left', reportId: 'w1', points: 13, at: 2 });
  checkout(ledger, { edge: 'E1', unit: 'left', at: 2 });
  checkIn(ledger, { edge: 'E1', fromUnit: 'left', at: 3 });
  regrind(ledger, { holder: 'H7', fromEdge: 'E1', newEdge: 'E2', newFingerprint: 'fp-E2', newBudget: 28, at: 4 });
  const old = getEdge(ledger, 'E1');
  const fresh = getEdge(ledger, 'E2');
  assert.equal(old.status, 'reground');
  assert.equal(old.regroundInto, 'E2');
  assert.equal(fresh.regroundFrom, 'E1');
  assert.equal(fresh.holder, 'H7');
  assert.equal(availablePoints(ledger, 'E2'), 28); // 新刃独立预算，不继承旧刃消耗
  assert.equal(availablePoints(ledger, 'E1'), 7);  // 旧账保留：20-13
});

test('刀必须先退回刀库，才能从左机交给右机', () => {
  const ledger = seed();
  checkout(ledger, { edge: 'E1', unit: 'left', at: 2 });
  assert.throws(() => checkout(ledger, { edge: 'E1', unit: 'right', at: 3 }), DomainError);
  checkIn(ledger, { edge: 'E1', fromUnit: 'left', at: 4 });
  checkout(ledger, { edge: 'E1', unit: 'right', at: 5 });
  assert.equal(getEdge(ledger, 'E1').location.holder, 'right');
  assert.throws(() => checkIn(ledger, { edge: 'E1', fromUnit: 'left', at: 6 }), DomainError);
});

test('重复上报不二次扣点；实证低于保守上限时退还差额', () => {
  const ledger = seed();
  reserve(ledger, { edge: 'E1', orderId: 'w4', surface: 'main', unit: 'left', pointsHigh: 8, pointsLow: 5, at: 2 });
  const first = commitUsage(ledger, { edge: 'E1', unit: 'left', reportId: 'm3', points: 5, at: 3, orderId: 'w4', surface: 'main' });
  assert.equal(first.duplicate, false);
  assert.equal(first.refunded, 3);
  const again = commitUsage(ledger, { edge: 'E1', unit: 'left', reportId: 'm3', points: 5, at: 4, orderId: 'w4', surface: 'main' });
  assert.equal(again.duplicate, true);
  assert.equal(availablePoints(ledger, 'E1'), 15); // 20-5，而非 20-10
});

test('指纹不符拒绝扣点', () => {
  const ledger = seed();
  assert.throws(() => commitUsage(ledger, {
    edge: 'E1', unit: 'right', reportId: 'x1', points: 4, at: 2, fingerprint: 'fp-999',
  }), /指纹/);
  assert.equal(availablePoints(ledger, 'E1'), 20);
});

test('掉线期间已确认预约继续保留寿命', () => {
  const ledger = seed();
  const rsv = reserve(ledger, { edge: 'E1', orderId: 'w4', surface: 'side', unit: 'left', pointsHigh: 6, at: 2 });
  assert.equal(availablePoints(ledger, 'E1'), 14);
  // 没有任何"掉线"动作改动台账；预约仍 held
  const open = summarizeEdge(ledger, 'E1').openReservations;
  assert.deepEqual(open.map(item => item.id), [rsv.id]);
  releaseReservation(ledger, { reservationId: rsv.id, at: 9, reason: '改约' });
  assert.equal(availablePoints(ledger, 'E1'), 20);
});

test('磨损修正只改容量，不抹已扣点；未动工预约转重排，已动工不动', () => {
  const ledger = seed();
  const held = reserve(ledger, { edge: 'E1', orderId: 'w5', surface: 'back', unit: 'right', pointsHigh: 8, at: 2 });
  const started = reserve(ledger, { edge: 'E1', orderId: 'w4', surface: 'main', unit: 'left', pointsHigh: 5, at: 2 });
  commitUsage(ledger, { edge: 'E1', unit: 'left', reportId: 'c1', points: 3, at: 3, orderId: 'w4', surface: 'main' });
  // 预算20 已用3，再修正 -10 后余 7：已动工的 5 点预约保留，8 点的未动工预约无法兑现
  const result = correctWear(ledger, { edge: 'E1', delta: -10, at: 5, reason: '实测磨损', measuredBy: 'bench' });
  assert.deepEqual(result.replanned, [held.id]);
  const edge = getEdge(ledger, 'E1');
  assert.equal(edge.reservations.find(item => item.id === started.id).state, 'committed');
  assert.equal(edge.reservations.find(item => item.id === held.id).state, 'replan');
  // 预算20 - 修正10 - 已用3 = 7（重排预约不再占用）
  assert.equal(availablePoints(ledger, 'E1'), 7);
  assert.throws(() => correctWear(ledger, { edge: 'E1', delta: -99, at: 6, reason: 'x', measuredBy: 'b' }), /已实证/);
});

test('单刃隔离不冻结整套刀库：其它刀刃照常可预约', () => {
  const ledger = seed();
  createEdge(ledger, { edge: 'E2', holder: 'H8', fingerprint: 'fp-E2', budget: 10, at: 1 });
  reserve(ledger, { edge: 'E2', orderId: 'w9', surface: 'a', unit: 'right', pointsHigh: 4, at: 2 });
  quarantineEdge(ledger, { edge: 'E1', at: 3, reason: '试切不适配' });
  assert.equal(getEdge(ledger, 'E1').status, 'quarantined');
  assert.equal(getEdge(ledger, 'E2').status, 'active');
  const rsv = reserve(ledger, { edge: 'E2', orderId: 'w9', surface: 'b', unit: 'right', pointsHigh: 3, at: 4 });
  assert.ok(rsv.id);
  assert.throws(() => reserve(ledger, { edge: 'E1', orderId: 'x', surface: 'y', unit: 'left', pointsHigh: 1, at: 5 }), DomainError);
});
