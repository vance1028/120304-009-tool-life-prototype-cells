// 档口工单台终端：提交工单、编排接力、查询可排产交付件
import { pathToFileURL } from 'node:url';
import { startRoleNode, parseNodeArgs } from '../../src/nodes/bootstrap.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRoleNode('stall', parseNodeArgs(process.argv.slice(2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
