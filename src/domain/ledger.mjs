// 刀刃寿命台账（纯领域，无 IO）。
// 一把刀柄(holder)可复用；每次重新磨刃产生新的刀刃代次(edge)与新的刀刃指纹。
// 寿命只按"实际装入的刀刃"记账：旧刃不与磨后新刃混算。
import { DomainError } from './errors.mjs';
import { nextId } from '../id.mjs';

export function createLedger() {
  return { edges: {}, reportIndex: {} };
}

export function getEdge(state, edge) {
  const found = state.edges[edge];
  if (!found) throw new DomainError('EDGE_UNKNOWN', `刀刃 ${edge} 不在交换刀库台账中`, { edge });
  return found;
}

function activeEdge(state, edge) {
  const found = getEdge(state, edge);
  if (found.status !== 'active') {
    throw new DomainError('EDGE_NOT_ACTIVE', `刀刃 ${edge} 当前状态 ${found.status}，不能办理`, { edge, status: found.status });
  }
  return found;
}

export function createEdge(state, { edge, holder, fingerprint, budget, at, location = 'library' }) {
  if (state.edges[edge]) throw new DomainError('EDGE_EXISTS', `刀刃 ${edge} 已存在`, { edge });
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new DomainError('BAD_BUDGET', '寿命点数必须是正整数', { budget });
  }
  state.edges[edge] = {
    edge, holder, fingerprint, budget,
    status: 'active',
    location: { holder: location, since: at },
    regroundFrom: null,
    regroundInto: null,
    adjustments: [],
    reservations: [],
    commits: [],
    custody: [{ at, to: location, reason: '建档' }],
  };
  return state.edges[edge];
}

// 重新磨刃：刀柄号码不变，旧刃封存（不删账、不混算），新刃独立预算与指纹。
export function regrind(state, { holder, fromEdge, newEdge, newFingerprint, newBudget, at }) {
  const old = activeEdge(state, fromEdge);
  if (old.holder !== holder) {
    throw new DomainError('HOLDER_MISMATCH', `刀柄 ${holder} 与刀刃 ${fromEdge} 登记刀柄 ${old.holder} 不符`);
  }
  if (old.location.holder !== 'library') {
    throw new DomainError('NOT_AT_LIBRARY', `刀刃 ${fromEdge} 须先退回刀库才能补磨`, { location: old.location.holder });
  }
  if (state.edges[newEdge]) throw new DomainError('EDGE_EXISTS', `新刀刃 ${newEdge} 已存在`, { edge: newEdge });
  old.status = 'reground';
  old.regroundInto = newEdge;
  createEdge(state, {
    edge: newEdge, holder, fingerprint: newFingerprint, budget: newBudget, at, location: 'library',
  });
  state.edges[newEdge].regroundFrom = fromEdge;
  return { old: fromEdge, fresh: newEdge };
}

export function checkout(state, { edge, unit, at, sessionId = null, reason = '领刀' }) {
  const found = activeEdge(state, edge);
  if (found.location.holder !== 'library') {
    throw new DomainError('NOT_AT_LIBRARY', `刀刃 ${edge} 现保管在 ${found.location.holder}，不能从刀库领出`, {
      location: found.location.holder,
    });
  }
  found.location = { holder: unit, since: at };
  found.custody.push({ at, to: unit, reason, sessionId });
  return found.location;
}

// 刀从左机退到刀库后才能再分给右机：保管位置由 custody 链强制。
export function checkIn(state, { edge, fromUnit, at, sessionId = null, reason = '退库' }) {
  const found = getEdge(state, edge);
  if (found.location.holder !== fromUnit) {
    throw new DomainError('CUSTODY_MISMATCH', `刀刃 ${edge} 不在 ${fromUnit} 手上，实际保管：${found.location.holder}`, {
      actual: found.location.holder, expected: fromUnit,
    });
  }
  found.location = { holder: 'library', since: at };
  found.custody.push({ at, to: 'library', reason, sessionId });
  return found.location;
}

export function currentBudget(edge) {
  return edge.budget + edge.adjustments.reduce((sum, item) => sum + item.delta, 0);
}

export function usedPoints(edge) {
  return edge.commits.reduce((sum, item) => sum + item.points, 0);
}

export function heldPoints(edge) {
  // replan 已决定让出寿命，不再占用；只有 held 才真正占容量。
  return edge.reservations
    .filter(item => item.state === 'held')
    .reduce((sum, item) => sum + item.pointsHigh, 0);
}

export function availablePoints(state, edge) {
  const found = getEdge(state, edge);
  return currentBudget(found) - usedPoints(found) - heldPoints(found);
}

// 确认上机/排队的预约：保守按区间上限占寿命。
export function reserve(state, { edge, orderId, surface, unit, pointsHigh, pointsLow = pointsHigh, at, segmentId = null }) {
  const found = activeEdge(state, edge);
  if (!Number.isSafeInteger(pointsLow) || !Number.isSafeInteger(pointsHigh) || pointsLow < 0 || pointsHigh < pointsLow) {
    throw new DomainError('BAD_RANGE', '寿命预估区间必须为 0 <= 低点 <= 高点 的整数', { pointsLow, pointsHigh });
  }
  const available = availablePoints(state, edge);
  if (available < pointsHigh) {
    throw new DomainError('INSUFFICIENT_LIFE', `刀刃 ${edge} 可用 ${available} 点，不足预约 ${pointsHigh} 点`, {
      edge, available, pointsHigh,
    });
  }
  const reservation = {
    id: nextId('rsv'),
    edge, orderId, surface, unit, segmentId,
    pointsLow, pointsHigh, state: 'held', at,
    commits: [],
  };
  found.reservations.push(reservation);
  return reservation;
}

function findReservation(edge, { orderId, surface, unit }) {
  return edge.reservations.find(item =>
    item.state === 'held' && item.orderId === orderId &&
    item.surface === surface && item.unit === unit);
}

// 实际扣点。reportId 是设备来件自身 id：重复上报命中索引直接回原记录，不二次扣点。
export function commitUsage(state, { edge, unit, reportId, points, at, orderId = null, surface = null, fingerprint = null }) {
  if (state.reportIndex[reportId]) {
    return { duplicate: true, entry: state.reportIndex[reportId] };
  }
  const found = activeEdge(state, edge);
  if (fingerprint !== null && fingerprint !== found.fingerprint) {
    throw new DomainError('FINGERPRINT_MISMATCH', `来件指纹 ${fingerprint} 与刀刃 ${edge} 当前指纹 ${found.fingerprint} 不符，拒绝扣点`, {
      edge, reported: fingerprint, current: found.fingerprint,
    });
  }
  if (!Number.isSafeInteger(points) || points <= 0) {
    throw new DomainError('BAD_POINTS', '实际扣点必须是正整数', { points });
  }
  const entry = {
    id: nextId('use'), reportId, edge, unit, points, at, orderId, surface,
  };
  found.commits.push(entry);
  state.reportIndex[reportId] = entry;

  const reservation = orderId && surface ? findReservation(found, { orderId, surface, unit }) : null;
  let refunded = 0;
  if (reservation) {
    reservation.commits.push(entry.id);
    if (points <= reservation.pointsHigh) {
      // 实证少于保守上限：差额立即退还，不继续占寿命。
      refunded = reservation.pointsHigh - points;
      reservation.state = 'committed';
      reservation.actualPoints = points;
    } else {
      reservation.state = 'committed-overrun';
      reservation.actualPoints = points;
    }
  }
  return { duplicate: false, entry, reservation: reservation?.id ?? null, refunded };
}

// 取消未兑现安排：释放预约、保留已加工依据（commits 不动）。
export function releaseReservation(state, { reservationId, at, reason }) {
  for (const edge of Object.values(state.edges)) {
    const reservation = edge.reservations.find(item => item.id === reservationId);
    if (!reservation) continue;
    if (reservation.state !== 'held' && reservation.state !== 'replan') {
      throw new DomainError('RESERVATION_NOT_OPEN', `预约 ${reservationId} 状态 ${reservation.state}，不能释放`, {
        state: reservation.state,
      });
    }
    reservation.state = 'released';
    reservation.releasedAt = at;
    reservation.releaseReason = reason;
    return reservation;
  }
  throw new DomainError('RESERVATION_UNKNOWN', `预约 ${reservationId} 不存在`, { reservationId });
}

// 磨损/硬点修正：只改容量与限制，绝不回改已扣点；未动工预约按新限制重排。
export function correctWear(state, { edge, delta, at, reason, measuredBy }) {
  const found = activeEdge(state, edge);
  if (!Number.isSafeInteger(delta)) throw new DomainError('BAD_DELTA', '容量修正必须是整数', { delta });
  const budgetAfter = currentBudget(found) + delta;
  if (budgetAfter < usedPoints(found)) {
    throw new DomainError('CORRECTION_BELOW_USED', '修正后容量低于已实证扣点，不能抹掉已加工依据', {
      edge, budgetAfter, used: usedPoints(found),
    });
  }
  found.adjustments.push({ id: nextId('adj'), delta, at, reason, measuredBy });
  // 修正后容量若不足以兑现全部未动工预约，超出的预约转重排（不能悄悄占走另一份余量）。
  let spare = currentBudget(found) - usedPoints(found);
  const replanned = [];
  for (const reservation of found.reservations) {
    if (reservation.state !== 'held' || reservation.commits.length > 0) continue;
    if (spare >= reservation.pointsHigh) {
      spare -= reservation.pointsHigh;
    } else {
      reservation.state = 'replan';
      reservation.replanReason = `磨损修正：${reason}`;
      reservation.replanAt = at;
      replanned.push(reservation.id);
    }
  }
  return { edge, budgetAfter, available: availablePoints(state, edge), replanned };
}

export function quarantineEdge(state, { edge, at, reason }) {
  const found = getEdge(state, edge);
  found.status = 'quarantined';
  found.quarantine = { at, reason };
  // 已开始的预约不动；其余未兑现预约转重排，不冻结其它刀刃。
  const replanned = [];
  for (const reservation of found.reservations) {
    if ((reservation.state === 'held' || reservation.state === 'replan') && reservation.commits.length === 0) {
      reservation.state = 'replan';
      reservation.replanReason = `刀刃隔离：${reason}`;
      reservation.replanAt = at;
      replanned.push(reservation.id);
    }
  }
  return { edge, replanned };
}

export function summarizeEdge(state, edge) {
  const found = getEdge(state, edge);
  return {
    edge: found.edge,
    holder: found.holder,
    fingerprint: found.fingerprint,
    status: found.status,
    location: found.location.holder,
    budgetOriginal: found.budget,
    budgetCurrent: currentBudget(found),
    used: usedPoints(found),
    held: heldPoints(found),
    available: availablePoints(state, edge),
    regroundFrom: found.regroundFrom,
    regroundInto: found.regroundInto,
    openReservations: found.reservations
      .filter(item => item.state === 'held' || item.state === 'replan')
      .map(item => ({
        id: item.id, orderId: item.orderId, surface: item.surface, unit: item.unit,
        range: [item.pointsLow, item.pointsHigh], state: item.state, segmentId: item.segmentId,
      })),
  };
}

export function listEdges(state) {
  return Object.keys(state.edges).sort().map(edge => summarizeEdge(state, edge));
}
