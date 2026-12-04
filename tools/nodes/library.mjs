// 交换刀库终端：node tools/nodes/library.mjs
import { pathToFileURL } from 'node:url';
import { startRoleNode, parseNodeArgs } from '../../src/nodes/bootstrap.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRoleNode('library', parseNodeArgs(process.argv.slice(2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
