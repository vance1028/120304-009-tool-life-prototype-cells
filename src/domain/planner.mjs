// 现场编排规则（纯领域）。把刀库台账、试切能力、工单面、加工机来件串成可办理流程。
import { DomainError } from './errors.mjs';
import {
  availablePoints, checkout, checkIn, correctWear, getEdge,
  quarantineEdge, releaseReservation, reserve, summarizeEdge,
} from './ledger.mjs';
import {
  completeTrial, hasProvenCapability, invalidateCapabilitiesForEdge,
  markNeedsVerification, startTrial,
} from './trials.mjs';
import {
  cancelArrangement, evidenceFor, facesOf, getFace, getOrder, markDelivered,
  pushEvidence, recordInspection, requestSplitDelivery, reviseEstimate,
  signDeliveryChange, transitionFace,
} from './orders.mjs';
import { getUnit } from './machines.mjs';

export function createPlannerState() {
  return { segments: {}, planLog: [] };
}

function requireOnline(machines, unit) {
  const machine = getUnit(machines, unit);
  if (!machine.online) {
    throw new DomainError('UNIT_OFFLINE', `加工机 ${unit} 当前掉线，不能在该机台办理`, { unit });
  }
  return machine;
}

function faceActiveReservations(ledger, orderId, surface) {
  const hits = [];
  for (const edge of Object.values(ledger.edges)) {
    for (const reservation of edge.reservations) {
      if (reservation.orderId === orderId && reservation.surface === surface &&
          (reservation.state === 'held' || reservation.state === 'replan')) {
        hits.push(reservation);
      }
    }
  }
  return hits;
}

// 关键面同刃约束：sameEdge 工单的关键面只能落在同一经试切刀刃上。
function assertSameEdgeRule(book, ledger, trials, { orderId, edge, unit }) {
  const order = getOrder(book, orderId);
  if (!order.sameEdge) return null;
  const done = facesOf(book, orderId).filter(face =>
    ['cutting', 'cut', 'inspected-passed', 'inspected-failed'].includes(face.state));
  const anchor = done[0]?.edge ?? null;
  if (anchor && anchor !== edge) {
    throw new DomainError('SAME_EDGE_BREACH',
      `工单 ${orderId} 要求关键面同刃：已用 ${anchor}，不能改派 ${edge}`, { anchor, requested: edge });
  }
  return anchor;
}

// 为某面安排一段加工。试切未过时段保持 trial-pending，待加工件只是待办，不动工。
export function planSegment(planner, { book, ledger, trials, machines }, params) {
  const { orderId, surface, unit, edge, at, pointsHigh, pointsLow = pointsHigh, segmentId } = params;
  requireOnline(machines, unit);
  const face = getFace(book, orderId, surface);
  const order = getOrder(book, orderId);
  if (!['queued', 'replan'].includes(face.state) &&
      !(face.state === 'reserved' && params.replan)) {
    throw new DomainError('FACE_NOT_PLANNABLE', `面 ${orderId}/${surface} 状态 ${face.state}，不能排段`, {
      state: face.state,
    });
  }
  const edgeRecord = getEdge(ledger, edge);
  if (edgeRecord.status !== 'active') {
    throw new DomainError('EDGE_NOT_ACTIVE', `刀刃 ${edge} 状态 ${edgeRecord.status}，不能派工`, { edge });
  }
  if (edgeRecord.location.holder !== unit) {
    throw new DomainError('EDGE_NOT_AT_UNIT', `刀刃 ${edge} 现保管在 ${edgeRecord.location.holder}，${unit} 不能直接使用`, {
      actual: edgeRecord.location.holder, expected: unit,
    });
  }
  assertSameEdgeRule(book, ledger, trials, { orderId, edge, unit });

  const metal = order.metal;
  const proven = hasProvenCapability(trials, { edge, unit, metal });
  const reservation = reserve(ledger, {
    edge, orderId, surface, unit, pointsHigh, pointsLow, at, segmentId,
  });

  const nextFaceState = proven ? 'reserved' : 'trial-pending';
  transitionFace(book, orderId, surface, nextFaceState, {
    unit, edge, reservationId: reservation.id, segmentId,
  });
  const segment = {
    id: segmentId,
    orderId, surface, unit, edge, fingerprint: edgeRecord.fingerprint, metal,
    at, trialId: null, trialState: proven ? 'proven' : 'needed',
    reservationId: reservation.id, state: proven ? 'ready' : 'trial-pending',
  };
  planner.segments[segmentId] = segment;

  if (!proven) {
    markNeedsVerification(trials, { edge, unit, metal, at, reason: '本机台尚无已确证能力' });
  }
  pushEvidence(book, {
    kind: 'segment-planned', at, orderId, surface, edge, unit,
    payload: { segmentId, reservationId: reservation.id, range: [pointsLow, pointsHigh], proven },
  });
  return { segment, reservation, requiresTrial: !proven };
}

export function beginTrial(planner, { book, trials, machines }, { segmentId, at }) {
  const segment = getSegment(planner, segmentId);
  requireOnline(machines, segment.unit);
  const trial = startTrial(trials, {
    edge: segment.edge, unit: segment.unit, metal: segment.metal, at,
    orderId: segment.orderId, surface: segment.surface,
  });
  segment.trialId = trial.id;
  segment.trialState = 'pending';
  pushEvidence(book, {
    kind: 'trial-started', at, orderId: segment.orderId, surface: segment.surface,
    edge: segment.edge, unit: segment.unit, payload: { segmentId, trialId: trial.id },
  });
  return trial;
}

// 试切通过：能力确证，段转为可开工。
export function passTrial(planner, { book, trials }, { segmentId, at, roughness, inspector }) {
  const segment = getSegment(planner, segmentId);
  if (!segment.trialId) throw new DomainError('TRIAL_NOT_STARTED', `段 ${segmentId} 尚未发起试切`, { segmentId });
  const trial = completeTrial(trials, { trialId: segment.trialId, passed: true, at, roughness, note: inspector });
  segment.trialState = 'passed';
  segment.state = 'ready';
  transitionFace(book, segment.orderId, segment.surface, 'reserved', { trialId: trial.id });
  pushEvidence(book, {
    kind: 'trial-passed', at, orderId: segment.orderId, surface: segment.surface,
    edge: segment.edge, unit: segment.unit, payload: { segmentId, trialId: trial.id, roughness },
  });
  return trial;
}

// 换刀后试切不适配：取消该刀未兑现安排，释放预约；已加工依据全部保留。
export function failTrial(planner, { book, ledger, trials, machines }, { segmentId, at, roughness, reason }) {
  const segment = getSegment(planner, segmentId);
  const trial = completeTrial(trials, { trialId: segment.trialId, passed: false, at, roughness, note: reason });
  releaseReservation(ledger, { reservationId: segment.reservationId, at, reason: `试切不适配：${reason}` });
  segment.trialState = 'failed';
  segment.state = 'cancelled';
  const face = getFace(book, segment.orderId, segment.surface);
  if (face.state === 'trial-pending' || face.state === 'reserved') {
    transitionFace(book, segment.orderId, segment.surface, 'replan', {
      reservationId: null, trialId: trial.id,
    });
  }
  pushEvidence(book, {
    kind: 'trial-failed', at, orderId: segment.orderId, surface: segment.surface,
    edge: segment.edge, unit: segment.unit, payload: { segmentId, trialId: trial.id, reason },
  });
  return trial;
}

export function getSegment(planner, segmentId) {
  const segment = planner.segments[segmentId];
  if (!segment) throw new DomainError('SEGMENT_UNKNOWN', `加工段 ${segmentId} 不存在`, { segmentId });
  return segment;
}

export function startCut(planner, { book, machines }, { segmentId, at }) {
  const segment = getSegment(planner, segmentId);
  requireOnline(machines, segment.unit);
  if (segment.state !== 'ready') {
    throw new DomainError('SEGMENT_NOT_READY', `段 ${segmentId} 处于 ${segment.state}，试切未通过不能动工`, {
      state: segment.state,
    });
  }
  segment.state = 'cutting';
  segment.startedAt = at;
  transitionFace(book, segment.orderId, segment.surface, 'cutting');
  pushEvidence(book, {
    kind: 'cut-started', at, orderId: segment.orderId, surface: segment.surface,
    edge: segment.edge, unit: segment.unit, payload: { segmentId },
  });
  return segment;
}

// 实际切削完成：设备来件已在台账扣点（幂等），这里只做面状态与段结案。
export function completeCut(planner, { book, machines }, { segmentId, at, reportId, points }) {
  const segment = getSegment(planner, segmentId);
  requireOnline(machines, segment.unit);
  if (segment.state !== 'cutting') {
    throw new DomainError('SEGMENT_NOT_CUTTING', `段 ${segmentId} 状态 ${segment.state}，不能完工`, { state: segment.state });
  }
  segment.state = 'cut';
  segment.completedAt = at;
  segment.closeReport = { reportId, points };
  transitionFace(book, segment.orderId, segment.surface, 'cut');
  pushEvidence(book, {
    kind: 'cut-completed', at, orderId: segment.orderId, surface: segment.surface,
    edge: segment.edge, unit: segment.unit, payload: { segmentId, reportId, points },
  });
  return segment;
}

export function inspectFace(planner, { book }, { orderId, surface, status, roughness, at, inspector }) {
  return recordInspection(book, { orderId, surface, status, roughness, at, inspector });
}

export function deliver(planner, { book }, { orderId, surfaces, at, receiverId }) {
  return markDelivered(book, { orderId, surfaces, at, receiverId });
}

// 刀库保管交接：强制"左机退库 -> 刀库 -> 右机领出"，带交班会话号。
export function handoverEdge(planner, { ledger, machines }, { edge, fromUnit, toUnit, at, sessionId }) {
  requireOnline(machines, fromUnit);
  requireOnline(machines, toUnit);
  checkIn(ledger, { edge, fromUnit, at, sessionId, reason: `交班 ${sessionId} 退库` });
  checkout(ledger, { edge, unit: toUnit, at, sessionId, reason: `交班 ${sessionId} 领刀` });
  return { edge, fromUnit, toUnit, sessionId };
}

// 硬点：工作站事件 + 受影响排队件换新预估区间（已动工面不动）。
export function applyHardspot(planner, { book, machines }, { unit, at, edge, severity, note, affected }) {
  const event = pushEvidence(book, {
    kind: 'hardspot', at, unit, edge, payload: { severity, note, affected: affected.map(item => item.orderId) },
  });
  for (const item of affected) {
    reviseEstimate(book, {
      orderId: item.orderId, surface: item.surface ?? null,
      range: item.range, at, reason: `硬点 ${event.id}：${note}`,
    });
  }
  return event;
}

// 磨损修正：容量只针对该刃，已扣点不回改，已完工面质量不变，未动工面按新限制重排。
export function applyWearCorrection(planner, { book, ledger, trials }, { edge, delta, at, reason, measuredBy }) {
  const result = correctWear(ledger, { edge, delta, at, reason, measuredBy });
  invalidateCapabilitiesForEdge(trials, { edge, at, reason });
  for (const reservationId of result.replanned) {
    const reservation = findReservationById(ledger, reservationId);
    const face = getFace(book, reservation.orderId, reservation.surface);
    if (face.state === 'reserved' || face.state === 'trial-pending') {
      transitionFace(book, reservation.orderId, reservation.surface, 'replan', {
        reservationId: null,
      });
    }
  }
  pushEvidence(book, {
    kind: 'wear-correction', at, edge, payload: { delta, reason, measuredBy, replanned: result.replanned },
  });
  return result;
}

export function quarantine(planner, { book, ledger }, { edge, at, reason }) {
  const result = quarantineEdge(ledger, { edge, at, reason });
  for (const reservationId of result.replanned) {
    const reservation = findReservationById(ledger, reservationId);
    const face = getFace(book, reservation.orderId, reservation.surface);
    if (face.state === 'reserved' || face.state === 'trial-pending') {
      transitionFace(book, reservation.orderId, reservation.surface, 'replan', { reservationId: null });
    }
  }
  pushEvidence(book, { kind: 'edge-quarantined', at, edge, payload: { reason, replanned: result.replanned } });
  return result;
}

// 分批交付：原收件人签收后才退还未用寿命；未签收前预约继续占。
export function requestSplit(planner, { book }, { orderId, batches, at, requestedBy }) {
  return requestSplitDelivery(book, { orderId, batches, at, requestedBy });
}

export function signSplit(planner, { book, ledger }, { orderId, changeId, receiverId, at }) {
  const change = signDeliveryChange(book, { orderId, changeId, receiverId, at });
  const released = [];
  for (const face of facesOf(book, orderId)) {
    if (face.state === 'cancelled' || face.state === 'inspected-passed') continue;
    for (const reservation of faceActiveReservations(ledger, orderId, face.surface)) {
      releaseReservation(ledger, {
        reservationId: reservation.id, at,
        reason: `分批交付签收 ${changeId}：未动工余量退还`,
      });
      released.push(reservation.id);
    }
    if (face.state === 'reserved' || face.state === 'trial-pending' || face.state === 'queued') {
      transitionFace(book, orderId, face.surface, 'replan', { reservationId: null });
    }
  }
  return { change, releasedReservations: released };
}

export function cancelFaceArrangement(planner, { book, ledger }, { orderId, surface, at, reason }) {
  const cancelled = cancelArrangement(book, { orderId, surface, at, reason });
  const face = getFace(book, orderId, surface);
  for (const reservation of faceActiveReservations(ledger, orderId, surface)) {
    releaseReservation(ledger, { reservationId: reservation.id, at, reason });
  }
  if (face.reservationId) face.reservationId = null;
  return cancelled;
}

// 交班撤段：未动工的安排退回待办（replan），释放预约；面仍可在另一台机重新排段。
// 与终态取消不同，这里不抹掉后续可加工性。
export function relinquishSegment(planner, { book, ledger }, { segmentId, at, reason }) {
  const segment = getSegment(planner, segmentId);
  const face = getFace(book, segment.orderId, segment.surface);
  if (!['ready', 'trial-pending', 'reserved'].includes(segment.state) &&
      !['reserved', 'trial-pending', 'queued', 'replan'].includes(face.state)) {
    throw new DomainError('SEGMENT_NOT_RELINQUISHABLE',
      `段 ${segmentId} 已动工或结案，不能撤段（已加工依据须保留）`, { state: segment.state, face: face.state });
  }
  for (const reservation of faceActiveReservations(ledger, segment.orderId, segment.surface)) {
    releaseReservation(ledger, { reservationId: reservation.id, at, reason });
  }
  segment.state = 'relinquished';
  segment.closedAt = at;
  segment.closeReason = reason;
  transitionFace(book, segment.orderId, segment.surface, 'replan', {
    reservationId: null, unit: null, edge: null, segmentId: null, trialId: null,
  });
  pushEvidence(book, {
    kind: 'segment-relinquished', at,
    orderId: segment.orderId, surface: segment.surface, edge: segment.edge, unit: segment.unit,
    payload: { segmentId, reason },
  });
  return segment;
}

function findReservationById(ledger, reservationId) {
  for (const edge of Object.values(ledger.edges)) {
    const found = edge.reservations.find(item => item.id === reservationId);
    if (found) return found;
  }
  throw new DomainError('RESERVATION_UNKNOWN', `预约 ${reservationId} 不存在`, { reservationId });
}

// 追加单建议：哪些刀刃能做、在哪台机、是否还要跨机试切。
export function recommendForOrder(planner, { book, ledger, trials, machines }, { orderId }) {
  const order = getOrder(book, orderId);
  const need = order.estimate?.[1] ?? null;
  const candidates = [];
  for (const edge of Object.values(ledger.edges)) {
    if (edge.status !== 'active') continue;
    for (const unit of Object.keys(machines.units)) {
      const machine = machines.units[unit];
      if (!machine.online) continue;
      const cap = hasProvenCapability(trials, { edge: edge.edge, unit, metal: order.metal });
      const availability = availablePoints(ledger, edge.edge);
      const atUnit = edge.location.holder === unit;
      candidates.push({
        edge: edge.edge, unit,
        available: availability,
        enough: availability >= (need ?? 0),
        capabilityProven: cap,
        edgeAtUnit: atUnit,
        needsCheckout: !atUnit && edge.location.holder === 'library',
        blockedByCustody: !atUnit && edge.location.holder !== 'library',
        needsTrial: !cap,
        sameEdgeConflict: order.sameEdge ? detectSameEdgeConflict(book, orderId, edge.edge) : false,
      });
    }
  }
  const feasible = candidates.filter(item =>
    item.enough && item.edgeAtUnit && item.capabilityProven && !item.sameEdgeConflict &&
    item.blockedByCustody === false);
  return { orderId, need, feasible, candidates };
}

function detectSameEdgeConflict(book, orderId, edge) {
  const order = getOrder(book, orderId);
  if (!order.sameEdge) return false;
  return facesOf(book, orderId).some(face =>
    face.edge && face.edge !== edge &&
    ['cutting', 'cut', 'inspected-passed', 'inspected-failed'].includes(face.state));
}

// 档口视图：现在哪些件能够排产交付。
export function schedulableOrders(planner, { book, ledger, trials, machines }, { at } = {}) {
  return Object.values(book.orders).map(order => {
    const faces = facesOf(book, order.id);
    const qualified = faces.filter(face => face.state === 'inspected-passed');
    const pending = faces.filter(face => face.state !== 'inspected-passed' && face.state !== 'cancelled');
    const blockedReasons = new Set();
    for (const face of pending) {
      if (face.state === 'trial-pending' || face.state === 'queued' || face.state === 'replan') {
        blockedReasons.add(face.state === 'trial-pending' ? '等待试切结果' : '等待重新排产');
      }
      if (face.state === 'reserved') blockedReasons.add('已预约待开工');
      if (face.state === 'cutting') blockedReasons.add('加工中');
      if (face.state === 'cut') blockedReasons.add('等待现场检验');
    }
    let deliveryStatus;
    if (pending.length === 0 && order.status === 'delivered') deliveryStatus = '已全部交付';
    else if (qualified.length > 0) deliveryStatus = '可分批交付（部分合格）';
    else if (blockedReasons.size === 0) deliveryStatus = '可排产';
    else deliveryStatus = '暂不可交付';
    const late = order.dueAt !== null && at !== undefined && pending.length > 0 && at > order.dueAt;
    return {
      orderId: order.id,
      receiverId: order.receiverId,
      sameEdge: order.sameEdge,
      relayAllowed: order.relayAllowed,
      dueAt: order.dueAt,
      late: Boolean(late),
      deliveryStatus,
      faces: faces.map(face => ({
        surface: face.surface,
        critical: face.critical,
        state: face.state,
        unit: face.unit,
        edge: face.edge,
        estimate: face.revisedEstimate ?? face.estimate,
      })),
      blockedReasons: [...blockedReasons],
    };
  });
}

export function edgeOccupancy(planner, { ledger }, { edge }) {
  return summarizeEdge(ledger, edge);
}

export function nextStartOptions(planner, { book, ledger, trials, machines }, { orderId, surface }) {
  const face = getFace(book, orderId, surface);
  const order = getOrder(book, orderId);
  const need = (face.revisedEstimate ?? face.estimate)[1];
  const options = [];
  for (const [unit, machine] of Object.entries(machines.units)) {
    const blockers = [];
    if (!machine.online) blockers.push('设备掉线');
    let edge = face.edge;
    if (!edge) blockers.push('尚未派刀');
    if (edge) {
      const record = getEdge(ledger, edge);
      if (record.location.holder !== unit) blockers.push(`刀刃在 ${record.location.holder}，不在本机`);
      if (availablePoints(ledger, edge) < need) blockers.push('刀刃可用寿命不足');
      if (!hasProvenCapability(trials, { edge, unit, metal: order.metal })) blockers.push('本机台试切未确证');
    }
    options.push({ unit, canStart: blockers.length === 0, blockers });
  }
  return { orderId, surface, need, options };
}

export function orderEvidence(planner, { book }, { orderId, surface = null, kind = null }) {
  return evidenceFor(book, { orderId, surface, kind });
}
