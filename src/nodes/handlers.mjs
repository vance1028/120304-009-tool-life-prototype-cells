// 节点上下文：每个角色只写自己的权威切片，全部办理在唯一世界状态上发生。
// 所有消息均为合成 JSON，不产生任何设备运动或刀路。
import {
  createEdge, regrind, checkout, checkIn, reserve, releaseReservation,
  listEdges, summarizeEdge, availablePoints,
} from '../domain/ledger.mjs';
import {
  startTrial, completeTrial, listTrials, listCapabilities,
  hasProvenCapability, markNeedsVerification, invalidateCapabilitiesForEdge,
} from '../domain/trials.mjs';
import {
  submitOrder, facesOf, getFace, getOrder,
} from '../domain/orders.mjs';
import {
  setOnline, loadEdge, leftBootStart, leftBootEnd, rightPieceReport,
  reportHardspot, statusOf,
} from '../domain/machines.mjs';
import {
  planSegment, beginTrial, passTrial, failTrial, startCut, completeCut,
  inspectFace, deliver, handoverEdge, applyHardspot, applyWearCorrection,
  requestSplit, signSplit, recommendForOrder, schedulableOrders, nextStartOptions,
  orderEvidence, quarantine, relinquishSegment, getSegment, edgeOccupancy,
} from '../domain/planner.mjs';

const bundles = world => ({ book: world.book, ledger: world.ledger, trials: world.trials, machines: world.machines });

// ---------------- 交换刀库（ledger 权威） ----------------
export function libraryHandlers(world) {
  return {
    'edge-create': (data, ctx) => {
      const at = ctx.at(data.at);
      const edge = createEdge(world.ledger, { ...data, at });
      ctx.emit({ kind: 'edge-created', edge: edge.edge, at });
      return summarizeEdge(world.ledger, edge.edge);
    },
    'edge-regrind': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = regrind(world.ledger, { ...data, at });
      ctx.emit({ kind: 'edge-reground', ...result, at });
      return result;
    },
    'edge-checkout': (data, ctx) => {
      const at = ctx.at(data.at);
      const location = checkout(world.ledger, { ...data, at });
      ctx.emit({ kind: 'edge-checked-out', edge: data.edge, unit: data.unit, at });
      return location;
    },
    'edge-checkin': (data, ctx) => {
      const at = ctx.at(data.at);
      const location = checkIn(world.ledger, { ...data, at });
      ctx.emit({ kind: 'edge-checked-in', edge: data.edge, at });
      return location;
    },
    'edge-handover': (data, ctx) => {
      const at = ctx.at(data.at);
      // 交班保管链：退库 -> 领出，机器在线校验在 planner 层；这里保证物理保管顺序
      const result = handoverEdge(world.planner, bundles(world), { ...data, at });
      ctx.emit({ kind: 'edge-handover', ...result, at });
      return result;
    },
    'reserve': (data, ctx) => {
      const at = ctx.at(data.at);
      return reserve(world.ledger, { ...data, at });
    },
    'release-reservation': (data, ctx) => {
      const at = ctx.at(data.at);
      return releaseReservation(world.ledger, { ...data, at });
    },
    'wear-correction': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = applyWearCorrection(world.planner, bundles(world), { ...data, at });
      ctx.emit({ kind: 'wear-correction', edge: data.edge, at, replanned: result.replanned });
      return result;
    },
    'edge-quarantine': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = quarantine(world.planner, bundles(world), { ...data, at });
      ctx.emit({ kind: 'edge-quarantined', edge: data.edge, at });
      return result;
    },
    'hardspot': (data, ctx) => {
      const at = ctx.at(data.at);
      return applyHardspot(world.planner, bundles(world), { ...data, at });
    },
  };
}

export function libraryQueries(world) {
  return {
    'edge-list': () => listEdges(world.ledger),
    'edge-status': ({ edge }) => summarizeEdge(world.ledger, edge),
    'edge-occupancy': ({ edge }) => edgeOccupancy(world.planner, bundles(world), { edge }),
    'edge-available': ({ edge }) => ({ edge, available: availablePoints(world.ledger, edge) }),
  };
}

// ---------------- 现场检验台（trials 权威） ----------------
export function benchHandlers(world) {
  return {
    'trial-start': (data, ctx) => {
      const at = ctx.at(data.at);
      const trial = startTrial(world.trials, { ...data, at });
      ctx.emit({ kind: 'trial-started', trialId: trial.id, edge: data.edge, unit: data.unit, at });
      return trial;
    },
    'trial-complete': (data, ctx) => {
      const at = ctx.at(data.at);
      const trial = completeTrial(world.trials, { ...data, at });
      ctx.emit({ kind: 'trial-completed', trialId: trial.id, passed: data.passed, at });
      return trial;
    },
    'trial-mark-verification': (data, ctx) => {
      const at = ctx.at(data.at);
      return markNeedsVerification(world.trials, { ...data, at });
    },
    'trial-invalidate-edge': (data, ctx) => {
      const at = ctx.at(data.at);
      return invalidateCapabilitiesForEdge(world.trials, { ...data, at });
    },
    // 段试切联动：段在 planner，结果在 bench；由 bench 受理并回调 stall 改段
    'segment-trial': async (data, ctx) => {
      const at = ctx.at(data.at);
      const trial = startTrial(world.trials, {
        edge: data.edge, unit: data.unit, metal: data.metal, at,
        orderId: data.orderId, surface: data.surface,
      });
      if (data.passed === undefined) {
        ctx.emit({ kind: 'trial-pending', trialId: trial.id, at });
        return { trialId: trial.id, status: 'pending' };
      }
      completeTrial(world.trials, { trialId: trial.id, passed: data.passed, at, roughness: data.roughness, note: data.note });
      return { trialId: trial.id, status: data.passed ? 'passed' : 'failed' };
    },
  };
}

export function benchQueries(world) {
  return {
    'trial-list': () => listTrials(world.trials),
    'capability-list': () => listCapabilities(world.trials),
    'capability-check': ({ edge, unit, metal }) => ({
      edge, unit, metal, proven: hasProvenCapability(world.trials, { edge, unit, metal }),
    }),
  };
}

// ---------------- 加工机（machines 权威 + 来件入台账） ----------------
export function machineHandlers(world, unit) {
  return {
    'set-online': (data, ctx) => {
      const at = ctx.at(data.at);
      return setOnline(world.machines, { unit, online: data.online, at });
    },
    'load-edge': (data, ctx) => {
      const at = ctx.at(data.at);
      return loadEdge(world.machines, { unit, ...data, at });
    },
    // 左机：启动段累计来件
    'left-boot-start': (data, ctx) => {
      const at = ctx.at(data.at);
      return leftBootStart(world.machines, { unit, ...data, at });
    },
    'left-boot-end': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = leftBootEnd(world.machines, world.ledger, { unit, ...data, at });
      ctx.emit({ kind: 'left-boot-closed', boot: data.boot, duplicate: result.duplicate, at });
      return result;
    },
    // 右机：单件指纹来件
    'right-piece': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = rightPieceReport(world.machines, world.ledger, { unit, ...data, at });
      ctx.emit({ kind: 'right-piece-recorded', reportId: data.reportId, duplicate: result.duplicate, at });
      return result;
    },
    'hardspot': (data, ctx) => {
      const at = ctx.at(data.at);
      const event = reportHardspot(world.machines, { unit, ...data, at });
      // 硬点联动排队件区间修正（planner 在 stall，本地先登记事件）
      return event;
    },
  };
}

export function machineQueries(world, unit) {
  return {
    'machine-status': () => statusOf(world.machines, unit),
  };
}

// ---------------- 档口工单台（book + planner 权威，编排入口） ----------------
export function stallHandlers(world) {
  const b = bundles(world);
  return {
    'order-submit': (data, ctx) => {
      const at = ctx.at(data.at);
      const order = submitOrder(world.book, { ...data, at });
      ctx.emit({ kind: 'order-submitted', orderId: order.id, at });
      return order;
    },
    'plan-segment': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = planSegment(world.planner, b, { ...data, at });
      ctx.emit({ kind: 'segment-planned', segmentId: data.segmentId, at, requiresTrial: result.requiresTrial });
      return result;
    },
    'trial-begin': (data, ctx) => {
      const at = ctx.at(data.at);
      return beginTrial(world.planner, b, { ...data, at });
    },
    'trial-pass': (data, ctx) => {
      const at = ctx.at(data.at);
      return passTrial(world.planner, b, { ...data, at });
    },
    'trial-fail': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = failTrial(world.planner, b, { ...data, at });
      ctx.emit({ kind: 'segment-cancelled-after-trial-fail', segmentId: data.segmentId, at });
      return result;
    },
    'cut-start': (data, ctx) => {
      const at = ctx.at(data.at);
      return startCut(world.planner, b, { ...data, at });
    },
    'cut-complete': (data, ctx) => {
      const at = ctx.at(data.at);
      return completeCut(world.planner, b, { ...data, at });
    },
    'inspect': (data, ctx) => {
      const at = ctx.at(data.at);
      return inspectFace(world.planner, b, { ...data, at });
    },
    'deliver': (data, ctx) => {
      const at = ctx.at(data.at);
      const status = deliver(world.planner, b, { ...data, at });
      ctx.emit({ kind: 'delivered', orderId: data.orderId, status, at });
      return status;
    },
    'handover-edge': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = handoverEdge(world.planner, b, { ...data, at });
      ctx.emit({ kind: 'handover', ...result, at });
      return result;
    },
    'hardspot-revise': (data, ctx) => {
      const at = ctx.at(data.at);
      reportHardspot(world.machines, { ...data, at });
      return applyHardspot(world.planner, b, { ...data, at });
    },
    'wear-correction': (data, ctx) => {
      const at = ctx.at(data.at);
      return applyWearCorrection(world.planner, b, { ...data, at });
    },
    'edge-quarantine': (data, ctx) => {
      const at = ctx.at(data.at);
      return quarantine(world.planner, b, { ...data, at });
    },
    'split-request': (data, ctx) => {
      const at = ctx.at(data.at);
      return requestSplit(world.planner, b, { ...data, at });
    },
    'split-sign': (data, ctx) => {
      const at = ctx.at(data.at);
      const result = signSplit(world.planner, b, { ...data, at });
      ctx.emit({ kind: 'split-signed', orderId: data.orderId, released: result.releasedReservations, at });
      return result;
    },
    'segment-relinquish': (data, ctx) => {
      const at = ctx.at(data.at);
      return relinquishSegment(world.planner, b, { ...data, at });
    },
  };
}

export function stallQueries(world) {
  const b = bundles(world);
  return {
    'schedulable': ({ at } = {}) => schedulableOrders(world.planner, b, { at }),
    'recommend': ({ orderId }) => recommendForOrder(world.planner, b, { orderId }),
    'next-start': ({ orderId, surface }) => nextStartOptions(world.planner, b, { orderId, surface }),
    'order-evidence': ({ orderId, surface, kind }) => orderEvidence(world.planner, b, { orderId, surface, kind }),
    'order-faces': ({ orderId }) => facesOf(world.book, orderId),
    'order': ({ orderId }) => getOrder(world.book, orderId),
    'segment': ({ segmentId }) => getSegment(world.planner, segmentId),
    'face': ({ orderId, surface }) => getFace(world.book, orderId, surface),
  };
}
