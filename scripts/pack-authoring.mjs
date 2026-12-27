import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadPreparationPacket, readPreparationPacket } from '../sdk/preparation-packet.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = join(root, 'sdk'), output = join(sdk, 'dist');
const packet = await readPreparationPacket(process.env.KEIR_PREPARATION_PACKET);
if (!packet || !await loadPreparationPacket(packet)) throw new Error('Set KEIR_PREPARATION_PACKET to the pinned Core checkout.');
await rm(output, { recursive: true, force: true });
await mkdir(output);
for (const [key, bytes] of Object.entries(packet)) {
  if (key.endsWith('Bytes')) await writeFile(join(output, key), bytes);
}
for (const file of ['compiler-provenance.json', 'compiler-batch-provenance.json', 'keir-compiler-java-0.5.0-cli.jar',
  'keir-compiler-batch-0.1.0.jar', 'compiler-0.5.0-notices']) {
  await cp(join(root, 'vendor', file), join(output, file), { recursive: true });
}
await cp(join(root, 'LICENSE'), join(output, 'LICENSE'));
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--declaration', '--strict',
  '--skipLibCheck', '--target', 'es2022', '--module', 'commonjs', '--jsx', 'react-jsx',
  '--outDir', 'dist/studio', 'studio/index.tsx'], { cwd: sdk, stdio: 'inherit' });
await writeFile(join(output, 'studio/package.json'), '{"type":"commonjs"}\n');
