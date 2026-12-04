// 世界状态服务入口：node tools/world-server.mjs [--world history|handover] [--port 4100]
import { pathToFileURL } from 'node:url';
import { createWorldServer } from '../src/world-server.mjs';
import { WORLD_PORT } from '../src/mesh.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const worldName = process.argv.includes('--world')
    ? process.argv[process.argv.indexOf('--world') + 1]
    : 'history';
  const port = process.argv.includes('--port')
    ? Number(process.argv[process.argv.indexOf('--port') + 1])
    : WORLD_PORT;
  const server = createWorldServer(worldName);
  server.listen(port, '127.0.0.1', () => {
    console.log(JSON.stringify({ service: 'world-server', world: worldName, port: server.address().port }));
  });
}
