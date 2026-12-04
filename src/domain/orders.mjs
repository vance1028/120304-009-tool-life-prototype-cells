// 工单与加工面台账（纯领域）。
// 一张单由若干面组成；面有自己的生命周期与证据链，取消安排不抹掉已加工依据。
import { DomainError } from './errors.mjs';
import { nextId } from '../id.mjs';

export function createOrderBook() {
  return { orders: {}, faces: {}, evidence: [] };
}

export function getOrder(state, orderId) {
  const order = state.orders[orderId];
  if (!order) throw new DomainError('ORDER_UNKNOWN', `工单 ${orderId} 不存在`, { orderId });
  return order;
}

export function submitOrder(state, {
  id, metal, receiverId, surfaces, sameEdge, relayAllowed,
  estimate, dueAt = null, at, parentOrderId = null, note = null,
}) {
  if (state.orders[id]) throw new DomainError('ORDER_EXISTS', `工单 ${id} 已存在`, { orderId: id });
  if (!Array.isArray(surfaces) || surfaces.length === 0) {
    throw new DomainError('NO_SURFACES', '工单至少要有一个加工面');
  }
  const [lo, hi] = estimate;
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 0 || hi < lo) {
    throw new DomainError('BAD_ESTIMATE', 'uncertainUse 必须为 [低点, 高点] 且 0<=低点<=高点', { estimate });
  }
  const order = {
    id, metal, receiverId, sameEdge, relayAllowed, dueAt,
    createdAt: at, status: 'open', parentOrderId, note,
    deliveryPlan: { mode: 'whole', signedBy: null, signedAt: null, batches: null, changeRequests: [] },
    surfaces: surfaces.map(item => {
      const surface = typeof item === 'string' ? item : item.name;
      const critical = typeof item === 'string' ? true : Boolean(item.critical);
      return { surface, critical };
    }),
  };
  state.orders[id] = order;
  for (const { surface, critical } of order.surfaces) {
    state.faces[`${id}/${surface}`] = {
      orderId: id, surface, critical,
      state: 'queued',
      estimate: [lo, hi],
      revisedEstimate: null,
      unit: null, edge: null, segmentId: null,
      reservationId: null, trialId: null,
      cutAt: null, inspection: null,
      evidenceIds: [],
      cancelledReason: null,
    };
  }
  pushEvidence(state, { kind: 'order-submitted', at, orderId: id, payload: { sameEdge, relayAllowed, dueAt, receiverId } });
  return order;
}

export function getFace(state, orderId, surface) {
  const face = state.faces[`${orderId}/${surface}`];
  if (!face) throw new DomainError('FACE_UNKNOWN', `工单 ${orderId} 没有面 ${surface}`, { orderId, surface });
  return face;
}

export function facesOf(state, orderId) {
  const order = getOrder(state, orderId);
  return order.surfaces.map(({ surface }) => state.faces[`${orderId}/${surface}`]);
}

export function pushEvidence(state, { kind, at, orderId = null, surface = null, edge = null, unit = null, payload = {} }) {
  const evidence = { id: nextId('ev'), kind, at, orderId, surface, edge, unit, payload };
  state.evidence.push(evidence);
  if (orderId && surface) {
    const face = state.faces[`${orderId}/${surface}`];
    if (face) face.evidenceIds.push(evidence.id);
  }
  return evidence;
}

const FACE_TRANSITIONS = {
  queued: ['reserved', 'trial-pending', 'replan', 'cancelled'],
  reserved: ['trial-pending', 'cutting', 'replan', 'cancelled'],
  'trial-pending': ['reserved', 'cutting', 'replan', 'cancelled'],
  cutting: ['cut', 'replan', 'cancelled'],
  cut: ['inspected-passed', 'inspected-failed', 'cancelled'],
  'inspected-passed': ['cut', 'replan'],
  'inspected-failed': ['replan', 'cancelled'],
  replan: ['reserved', 'trial-pending', 'cancelled'],
  cancelled: [],
};

export function transitionFace(state, orderId, surface, next, patch = {}) {
  const face = getFace(state, orderId, surface);
  const allowed = FACE_TRANSITIONS[face.state];
  if (!allowed.includes(next)) {
    throw new DomainError('BAD_FACE_TRANSITION', `面 ${orderId}/${surface} 不能从 ${face.state} 转到 ${next}`, {
      from: face.state, to: next,
    });
  }
  Object.assign(face, patch, { state: next });
  return face;
}

// 工作站突发硬点：已排队的件也要换新的预估区间；已开工的面不动。
export function reviseEstimate(state, { orderId, surface = null, range, at, reason }) {
  const targets = surface ? [getFace(state, orderId, surface)] : facesOf(state, orderId);
  const revised = [];
  for (const face of targets) {
    if (face.state === 'cutting' || face.state === 'cut' ||
        face.state === 'inspected-passed' || face.state === 'inspected-failed') {
      continue; // 已动工/已完工的面保留原实测依据
    }
    const [lo, hi] = range;
    if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 0 || hi < lo) {
      throw new DomainError('BAD_RANGE', '新预估区间必须为 0<=低点<=高点 的整数', { range });
    }
    face.revisedEstimate = [lo, hi];
    if (face.state === 'queued' || face.state === 'reserved' || face.state === 'replan') {
      face.state = 'replan';
      face.cancelledReason = null;
    }
    revised.push(`${face.orderId}/${face.surface}`);
    pushEvidence(state, {
      kind: 'estimate-revised', at, orderId: face.orderId, surface: face.surface,
      edge: face.edge, unit: face.unit, payload: { range, reason },
    });
  }
  return revised;
}

// 分批交付变更：必须原收件人实际签收，未签收前不退任何未用寿命。
export function requestSplitDelivery(state, { orderId, batches, at, requestedBy }) {
  const order = getOrder(state, orderId);
  const change = {
    id: nextId('chg'), batches, requestedBy, at,
    signedBy: null, signedAt: null, status: 'awaiting-signoff',
  };
  order.deliveryPlan.changeRequests.push(change);
  pushEvidence(state, { kind: 'split-requested', at, orderId, payload: { batches, requestedBy, changeId: change.id } });
  return change;
}

export function signDeliveryChange(state, { orderId, changeId, receiverId, at }) {
  const order = getOrder(state, orderId);
  if (order.receiverId !== receiverId) {
    throw new DomainError('RECEIVER_MISMATCH', `只有原收件人 ${order.receiverId} 能签收变更，来人是 ${receiverId}`, {
      expected: order.receiverId, actual: receiverId,
    });
  }
  const change = order.deliveryPlan.changeRequests.find(item => item.id === changeId);
  if (!change) throw new DomainError('CHANGE_UNKNOWN', `变更 ${changeId} 不存在`, { changeId });
  if (change.status !== 'awaiting-signoff') {
    throw new DomainError('CHANGE_CLOSED', `变更 ${changeId} 已结案`, { status: change.status });
  }
  change.status = 'signed';
  change.signedBy = receiverId;
  change.signedAt = at;
  order.deliveryPlan = {
    mode: 'split', signedBy: receiverId, signedAt: at, batches: change.batches, changeRequests: order.deliveryPlan.changeRequests,
  };
  pushEvidence(state, { kind: 'split-signed', at, orderId, payload: { changeId, receiverId, batches: change.batches } });
  return change;
}

export function recordInspection(state, { orderId, surface, status, roughness, at, inspector }) {
  const face = getFace(state, orderId, surface);
  if (face.state !== 'cut' && face.state !== 'inspected-failed') {
    throw new DomainError('NOT_READY_FOR_INSPECTION', `面 ${orderId}/${surface} 状态 ${face.state}，尚未切完不能检验`, {
      state: face.state,
    });
  }
  const passed = status === 'passed';
  face.state = passed ? 'inspected-passed' : 'inspected-failed';
  face.inspection = { status, roughness, at, inspector };
  pushEvidence(state, {
    kind: 'inspection', at, orderId, surface, edge: face.edge, unit: face.unit,
    payload: { status, roughness, inspector },
  });
  return face;
}

export function markDelivered(state, { orderId, surfaces, at, receiverId }) {
  const order = getOrder(state, orderId);
  for (const surface of surfaces) {
    const face = getFace(state, orderId, surface);
    if (face.state !== 'inspected-passed') {
      throw new DomainError('FACE_NOT_QUALIFIED', `面 ${orderId}/${surface} 未检验合格，不能交付`, { state: face.state });
    }
    face.state = 'inspected-passed'; // 终态保持
    face.deliveredAt = at;
  }
  const allDone = facesOf(state, orderId).every(face =>
    face.state === 'inspected-passed' && face.deliveredAt !== undefined || face.state === 'cancelled');
  order.status = allDone ? 'delivered' : 'delivered-partial';
  pushEvidence(state, { kind: 'delivery', at, orderId, payload: { surfaces, receiverId } });
  return order.status;
}

export function cancelArrangement(state, { orderId, surface = null, at, reason }) {
  const targets = surface ? [getFace(state, orderId, surface)] : facesOf(state, orderId);
  const cancelled = [];
  for (const face of targets) {
    if (face.state === 'cut' || face.state === 'inspected-passed' || face.state === 'inspected-failed') {
      continue; // 已加工依据保留
    }
    const previous = face.state;
    face.state = 'cancelled';
    face.cancelledReason = reason;
    cancelled.push({ face: `${face.orderId}/${face.surface}`, previous });
    pushEvidence(state, {
      kind: 'arrangement-cancelled', at, orderId: face.orderId, surface: face.surface,
      edge: face.edge, unit: face.unit, payload: { reason, previous },
    });
  }
  return cancelled;
}

export function evidenceFor(state, { orderId = null, surface = null, kind = null } = {}) {
  return state.evidence.filter(item =>
    (orderId === null || item.orderId === orderId) &&
    (surface === null || item.surface === surface) &&
    (kind === null || item.kind === kind));
}
