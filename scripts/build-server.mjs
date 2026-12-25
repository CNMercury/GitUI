import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { builtinModules } from 'node:module';
import { rollup } from 'rollup';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'build-exe');
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((name) => 'node:' + name)]);

function jsonPlugin() {
  return {
    name: 'gitrail-json',
    transform(code, id) {
      if (!id.endsWith('.json')) return null;
      return { code: 'export default ' + JSON.stringify(JSON.parse(code)) + ';', map: null };
    },
  };
}

export async function bundleServer() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const bundle = await rollup({
    input: path.join(ROOT, 'server', 'index.mjs'),
    external: (id) => BUILTINS.has(id) || id.startsWith('node:'),
    plugins: [
      jsonPlugin(),
      nodeResolve({ extensions: ['.mjs', '.js', '.json'], preferBuiltins: true, exportConditions: ['node', 'default'] }),
      commonjs({ include: /node_modules/ }),
    ],
    treeshake: false,
    onwarn(warning, warn) {
      if (['CIRCULAR_DEPENDENCY', 'THIS_IS_UNDEFINED', 'MODULE_LEVEL_DIRECTIVE', 'UNUSED_EXTERNAL_IMPORT'].includes(warning.code)) return;
      if (warning.code === 'EVAL') return;
      warn(warning);
    },
  });
  const output = await bundle.generate({
    format: 'cjs',
    exports: 'auto',
    inlineDynamicImports: true,
    file: path.join(OUT_DIR, 'server.cjs'),
    generatedCode: { constBindings: true },
    banner: '// Gitrail bundled server for the Windows single executable application.',
  });
  await bundle.close();
  const chunk = output.output.find((item) => item.type === 'chunk' && item.isEntry);
  if (!chunk) throw new Error('Server entry chunk missing');
  const target = path.join(OUT_DIR, 'server.cjs');
  fs.writeFileSync(target, chunk.code, 'utf8');
  return { file: target, bytes: Buffer.byteLength(chunk.code) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await bundleServer();
  console.log('Server bundled  ' + path.relative(ROOT, result.file) + '  ' + (result.bytes / 1024).toFixed(1) + ' KB');
}
