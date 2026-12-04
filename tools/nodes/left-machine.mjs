// 左加工机终端（旧设备：启动段累计点数）
import { pathToFileURL } from 'node:url';
import { startRoleNode, parseNodeArgs } from '../../src/nodes/bootstrap.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRoleNode('left', parseNodeArgs(process.argv.slice(2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
