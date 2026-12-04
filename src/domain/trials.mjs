// 试切与"已确证适用能力"台账（纯领域）。
// 工位报告换好刀 ≠ 试切完成；试切合格只作用于 设备×刀刃×材料 组合。
// 通过过不同工位试切的备刀，到新机台仍需本机台实测；刀库回收事实与检验台实测可能不同步。
import { DomainError } from './errors.mjs';
import { nextId } from '../id.mjs';

export function createTrials() {
  return { trials: {}, capabilities: {} };
}

function capKey({ edge, unit, metal }) {
  return `${edge}|${unit}|${metal}`;
}

// 发起试切：备刀交过去了但结果未知时，登记 pending，待加工件只能保留待办。
export function startTrial(state, { edge, unit, metal, at, orderId = null, surface = null }) {
  const id = nextId('trial');
  state.trials[id] = {
    id, edge, unit, metal, at,
    status: 'pending',
    orderId, surface,
    resultAt: null,
    roughness: null,
    invalidated: false,
    invalidateReason: null,
  };
  return state.trials[id];
}

export function getTrial(state, id) {
  const trial = state.trials[id];
  if (!trial) throw new DomainError('TRIAL_UNKNOWN', `试切记录 ${id} 不存在`, { id });
  return trial;
}

// 现场检验台出证：试切通过才形成适用能力；不适配则取消该刀未兑现的安排（由上层联动预约）。
export function completeTrial(state, { trialId, passed, at, roughness = null, note = null }) {
  const trial = getTrial(state, trialId);
  if (trial.status !== 'pending') {
    throw new DomainError('TRIAL_CLOSED', `试切 ${trialId} 已结案为 ${trial.status}`, { status: trial.status });
  }
  trial.status = passed ? 'passed' : 'failed';
  trial.resultAt = at;
  trial.roughness = roughness;
  trial.note = note;
  if (passed) {
    const key = capKey(trial);
    const existing = state.capabilities[key];
    state.capabilities[key] = {
      edge: trial.edge, unit: trial.unit, metal: trial.metal,
      valid: true,
      firstTrialAt: existing?.firstTrialAt ?? trial.at,
      provenTrialId: trial.id,
      provenAt: at,
      superseded: [],
    };
  }
  return trial;
}

// 同一刀刃在本工位再次实测通过（例如复验）：更新确证，旧证留痕。
export function revalidate(state, { edge, unit, metal, trialId, at }) {
  const key = capKey({ edge, unit, metal });
  const cap = state.capabilities[key];
  if (!cap) throw new DomainError('CAPABILITY_UNKNOWN', '尚无旧适用能力可复验', { edge, unit, metal });
  cap.superseded.push({ provenTrialId: cap.provenTrialId, provenAt: cap.provenAt });
  cap.provenTrialId = trialId;
  cap.provenAt = at;
  cap.valid = true;
  return cap;
}

// 磨损修正/补磨后：旧试切不再能为新限制背书，能力标失效，需要重新试切。
// 已加工完成的面不受影响（订单模块保留原质量依据），只约束尚未动工的面。
export function invalidateCapabilitiesForEdge(state, { edge, at, reason }) {
  const hit = [];
  for (const cap of Object.values(state.capabilities)) {
    if (cap.edge === edge && cap.valid) {
      cap.valid = false;
      cap.invalidatedAt = at;
      cap.invalidatedReason = reason;
      hit.push(capKey(cap));
    }
  }
  for (const trial of Object.values(state.trials)) {
    if (trial.edge === edge && trial.status === 'pending') {
      trial.invalidated = true;
      trial.invalidateReason = reason;
    }
  }
  return hit;
}

// 刀库已回收但检验台新台实测未同步：显式登记"待复验"，能力不自动迁移到新工位。
export function markNeedsVerification(state, { edge, unit, metal, at, reason }) {
  const key = capKey({ edge, unit, metal });
  const existing = state.capabilities[key];
  if (existing && existing.valid) return existing;
  state.capabilities[key] = {
    edge, unit, metal, valid: false,
    needsVerification: true,
    verifiedAt: null,
    note: reason,
    firstTrialAt: at,
    superseded: [],
  };
  return state.capabilities[key];
}

export function findCapability(state, { edge, unit, metal }) {
  return state.capabilities[capKey({ edge, unit, metal })] ?? null;
}

// 某把刀在某工位对某材料是否有"已确证且当前有效"的适用能力。
export function hasProvenCapability(state, { edge, unit, metal }) {
  const cap = findCapability(state, { edge, unit, metal });
  return Boolean(cap && cap.valid);
}

// 只要某把备刀有已确证能力，就不应冻结整套刀库：隔离判定只针对单刃。
export function edgesWithAnyValidCapability(state) {
  const set = new Set();
  for (const cap of Object.values(state.capabilities)) {
    if (cap.valid) set.add(cap.edge);
  }
  return [...set].sort();
}

export function listCapabilities(state) {
  return Object.values(state.capabilities).sort((a, b) =>
    capKey(a).localeCompare(capKey(b)));
}

export function listTrials(state) {
  return Object.values(state.trials).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}
