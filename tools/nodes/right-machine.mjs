// 右加工机终端（新设备：本件实际点数 + 刀刃指纹）
import { pathToFileURL } from 'node:url';
import { startRoleNode, parseNodeArgs } from '../../src/nodes/bootstrap.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRoleNode('right', parseNodeArgs(process.argv.slice(2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
