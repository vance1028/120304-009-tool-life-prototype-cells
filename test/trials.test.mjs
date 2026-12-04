import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrials, startTrial, completeTrial, markNeedsVerification,
  hasProvenCapability, invalidateCapabilitiesForEdge, edgesWithAnyValidCapability } from '../src/domain/trials.mjs';
import { DomainError } from '../src/domain/errors.mjs';

test('试切合格只作用于 设备×刀刃×材料 组合，跨工位不自动生效', () => {
  const trials = createTrials();
  const t = startTrial(trials, { edge: 'E2', unit: 'left', metal: 'alloy-X', at: 1 });
  completeTrial(trials, { trialId: t.id, passed: true, at: 2, roughness: 0.8 });
  assert.equal(hasProvenCapability(trials, { edge: 'E2', unit: 'left', metal: 'alloy-X' }), true);
  assert.equal(hasProvenCapability(trials, { edge: 'E2', unit: 'right', metal: 'alloy-X' }), false);
  // 刀库回收事实与新台实测不同步：右机登记待复验，能力仍为 false
  markNeedsVerification(trials, { edge: 'E2', unit: 'right', metal: 'alloy-X', at: 3, reason: '跨机待实测' });
  assert.equal(hasProvenCapability(trials, { edge: 'E2', unit: 'right', metal: 'alloy-X' }), false);
});

test('备刀已交出但试切结果未知时只有 pending，不形成能力', () => {
  const trials = createTrials();
  startTrial(trials, { edge: 'E4', unit: 'right', metal: 'alloy-X', at: 1 });
  assert.equal(hasProvenCapability(trials, { edge: 'E4', unit: 'right', metal: 'alloy-X' }), false);
});

test('磨损/补磨后旧能力失效，需要重新试切', () => {
  const trials = createTrials();
  const t = startTrial(trials, { edge: 'E3', unit: 'right', metal: 'alloy-X', at: 1 });
  completeTrial(trials, { trialId: t.id, passed: true, at: 2 });
  invalidateCapabilitiesForEdge(trials, { edge: 'E3', at: 5, reason: '磨损修正' });
  assert.equal(hasProvenCapability(trials, { edge: 'E3', unit: 'right', metal: 'alloy-X' }), false);
});

test('试切失败可记录，且不产生能力；待复验刃不影响其它已确证备刀', () => {
  const trials = createTrials();
  const fail = startTrial(trials, { edge: 'E2', unit: 'right', metal: 'alloy-X', at: 1 });
  completeTrial(trials, { trialId: fail.id, passed: false, at: 2, roughness: 3.1, note: '振纹' });
  const ok = startTrial(trials, { edge: 'E3', unit: 'right', metal: 'alloy-X', at: 3 });
  completeTrial(trials, { trialId: ok.id, passed: true, at: 4 });
  assert.deepEqual(edgesWithAnyValidCapability(trials), ['E3']);
  assert.throws(() => completeTrial(trials, { trialId: fail.id, passed: true, at: 5 }), DomainError);
});
