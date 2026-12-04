// 现场检验台终端
import { pathToFileURL } from 'node:url';
import { startRoleNode, parseNodeArgs } from '../../src/nodes/bootstrap.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRoleNode('bench', parseNodeArgs(process.argv.slice(2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
