// 本地网格：世界服务 + 五个角色终端。全部走 127.0.0.1 HTTP，不接任何真实设备。
// 兼容既有约定：POST /commands 返回 202 {kind:'received', id}，只是传输收讫；
// GET /events 按 offset 分页读取合成事件流。
export const WORLD_PORT = 4100;
export const NODES = {
  stall: { label: '档口工单台', port: 4101, role: 'stall' },
  library: { label: '交换刀库', port: 4102, role: 'library' },
  left: { label: '左加工机（累计段旧设备）', port: 4103, role: 'left' },
  right: { label: '右加工机（单件指纹）', port: 4104, role: 'right' },
  bench: { label: '现场检验台', port: 4105, role: 'bench' },
};

export function worldRoot() {
  return `http://127.0.0.1:${WORLD_PORT}`;
}

// 角色终端 -> 世界服务的同步办理
export async function callRpc(role, command, data = {}, { timeoutMs = 4000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${worldRoot()}/rpc/${role}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command, data }),
      signal: controller.signal,
    });
    return { ok: response.ok, status: response.status, body: await response.json() };
  } catch (error) {
    return { ok: false, status: 0, body: { error: `世界服务不可达：${error.message}` } };
  } finally {
    clearTimeout(timer);
  }
}

// 节点间合成来件（202 收讫语义）
export async function postCommand(target, envelope, { timeoutMs = 3000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${worldRoot()}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...envelope, target }),
      signal: controller.signal,
    });
    return { ok: response.ok, status: response.status, body: await response.json() };
  } catch (error) {
    return { ok: false, status: 0, error: `世界服务不可达：${error.message}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchEvents({ stream = 'journal', after = 0, limit = 50 } = {}) {
  const url = `${worldRoot()}/events?stream=${stream}&after=${after}&limit=${limit}`;
  const response = await fetch(url);
  return response.json();
}

export function envelope({ id, source, target, type, payload, at }) {
  return { id, source, target, type, at, data: payload };
}
