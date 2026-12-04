// 加工机来件处理（纯领域）。
// 左机（旧设备）：一个启动段(boot segment)只报累计用刀点数 start/end，差值才是本段消耗。
// 右机：给本件实际点数与刀刃指纹，逐件上报。
// 重复上报不产生第二次扣点（由台账 reportIndex 保证）；掉线时已确认的旧预约继续保留寿命。
import { DomainError } from './errors.mjs';
import { nextId } from '../id.mjs';
import { commitUsage, getEdge } from './ledger.mjs';

export function createMachines() {
  return { units: {} };
}

export function registerUnit(state, { unit, mode, label }) {
  if (!['left', 'right'].includes(mode)) {
    throw new DomainError('BAD_UNIT_MODE', '设备模式只能是 left（累计段）或 right（单件指纹）', { mode });
  }
  state.units[unit] = {
    unit, mode, label,
    online: true,
    loadedEdge: null,
    segments: {},
    activeSegment: null,
    hardspots: [],
    wireLog: [],
  };
  return state.units[unit];
}

export function getUnit(state, unit) {
  const found = state.units[unit];
  if (!found) throw new DomainError('UNIT_UNKNOWN', `加工机 ${unit} 未登记`, { unit });
  return found;
}

export function setOnline(state, { unit, online, at }) {
  const found = getUnit(state, unit);
  found.online = online;
  found.wireLog.push({ at, kind: online ? 'online' : 'offline' });
  // 注意：掉线不释放任何预约，台账寿命保留；上线也不自动补报。
  return { unit, online };
}

export function loadEdge(state, { unit, edge, at }) {
  const found = getUnit(state, unit);
  found.loadedEdge = edge;
  found.wireLog.push({ at, kind: 'tool-loaded', edge });
  return { unit, edge };
}

// 左机：进入启动段，记录累计基线。旧预约在段内继续占寿命。
export function leftBootStart(state, { unit, reportId, boot, edge, counter, at, orderId = null }) {
  const found = getUnit(state, unit);
  if (found.mode !== 'left') throw new DomainError('WRONG_REPORT', `${unit} 是单件指纹机，不收启动段来件`, { unit });
  if (found.segments[boot]) {
    return { duplicate: true, segment: found.segments[boot] };
  }
  const segment = {
    id: nextId('seg'), boot, unit, edge,
    startCounter: counter, endCounter: null,
    points: null, state: 'running',
    startReport: reportId, endReport: null,
    orderId, at, endedAt: null,
  };
  found.segments[boot] = segment;
  found.activeSegment = boot;
  found.loadedEdge = edge;
  found.wireLog.push({ at, kind: 'boot-start', reportId, boot, edge, counter });
  return { duplicate: false, segment };
}

// 左机：段末累计报文。只在 end 时按差值扣一次；end 重复上报命中幂等索引。
export function leftBootEnd(state, ledger, { unit, reportId, boot, edge, counter, at, orderId = null, surface = null }) {
  const found = getUnit(state, unit);
  if (found.mode !== 'left') throw new DomainError('WRONG_REPORT', `${unit} 不收启动段结束来件`, { unit });
  const segment = found.segments[boot];
  if (!segment) throw new DomainError('SEGMENT_UNKNOWN', `启动段 ${boot} 没有 start 基线，无法算差值`, { boot });
  if (segment.edge !== edge) {
    throw new DomainError('EDGE_SWAPPED_IN_SEGMENT', `启动段 ${boot} 装入的是 ${segment.edge}，结束来件却是 ${edge}`, {
      boot, expected: segment.edge, reported: edge,
    });
  }
  if (counter < segment.startCounter) {
    throw new DomainError('COUNTER_REGRESSED', `累计点数不能倒退：基线 ${segment.startCounter}，来件 ${counter}`, {
      boot, baseline: segment.startCounter, counter,
    });
  }
  const points = counter - segment.startCounter;
  if (points === 0) {
    segment.state = 'closed-zero';
    segment.endCounter = counter;
    segment.endReport = reportId;
    segment.endedAt = at;
    found.activeSegment = null;
    return { duplicate: false, zero: true, segment };
  }
  // reportId 幂等：同一 end 重放不会二次扣点。
  const result = commitUsage(ledger, {
    edge, unit, reportId, points, at, orderId, surface, fingerprint: getEdge(ledger, edge).fingerprint,
  });
  if (!result.duplicate) {
    segment.state = 'closed';
    segment.endCounter = counter;
    segment.points = points;
    segment.endReport = reportId;
    segment.endedAt = at;
    found.activeSegment = null;
  }
  found.wireLog.push({ at, kind: 'boot-end', reportId, boot, edge, counter, points });
  return result.duplicate ? { duplicate: true, entry: result.entry, segment } : { duplicate: false, ...result, segment };
}

// 右机：本件实际点数 + 刀刃指纹；指纹不符直接拒绝，不扣点。
export function rightPieceReport(state, ledger, { unit, reportId, edge, fingerprint, spent, part, at, orderId = null, surface = null }) {
  const found = getUnit(state, unit);
  if (found.mode !== 'right') throw new DomainError('WRONG_REPORT', `${unit} 是累计段机，不收单件来件`, { unit });
  const current = getEdge(ledger, edge);
  if (fingerprint !== current.fingerprint) {
    throw new DomainError('FINGERPRINT_MISMATCH', `右机来件指纹与刀库台账不符，拒绝受理`, {
      edge, reported: fingerprint, current: current.fingerprint, part,
    });
  }
  if (!Number.isSafeInteger(spent) || spent <= 0) {
    throw new DomainError('BAD_SPENT', '本件实际点数必须是正整数', { spent });
  }
  const result = commitUsage(ledger, {
    edge, unit, reportId, points: spent, at, orderId, surface, fingerprint,
  });
  found.wireLog.push({
    at, kind: 'piece-report', reportId, edge, fingerprint, spent, part,
    duplicate: result.duplicate,
  });
  return { ...result, part };
}

// 工作站突发硬点：记录事件，排队件的预估区间由上层 planner 联动修正。
export function reportHardspot(state, { unit, at, edge = null, severity, note }) {
  const found = getUnit(state, unit);
  const event = { id: nextId('hard'), unit, at, edge, severity, note };
  found.hardspots.push(event);
  found.wireLog.push({ at, kind: 'hardspot', edge, severity, note });
  return event;
}

export function statusOf(state, unit) {
  const found = getUnit(state, unit);
  return {
    unit: found.unit,
    mode: found.mode,
    label: found.label,
    online: found.online,
    loadedEdge: found.loadedEdge,
    activeSegment: found.activeSegment,
    hardspots: found.hardspots.length,
    runningReservations: found.activeSegment ? [found.segments[found.activeSegment].boot] : [],
  };
}
