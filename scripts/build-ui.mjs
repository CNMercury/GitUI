import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import ts from 'typescript';
import { minify } from 'terser';
import { recordUiBuild, uiSourceId } from './build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const ASSETS = path.join(DIST, 'assets');
const SRC = path.join(ROOT, 'src');

function cssImportsFromEntry() {
  const entry = fs.readFileSync(path.join(SRC, 'main.tsx'), 'utf8');
  return Array.from(entry.matchAll(/^import\s+['"]([^'"]+\.css)['"];?\s*$/gm)).map((match) => match[1]);
}

function resolveCss(specifier) {
  if (specifier.startsWith('@fontsource-variable/')) {
    const parts = specifier.split('/');
    return path.join(ROOT, 'node_modules', parts[0], parts[1], ...parts.slice(2));
  }
  return path.resolve(SRC, specifier);
}

function buildCss() {
  const specs = cssImportsFromEntry();
  if (specs.length === 0) throw new Error('No CSS imports found in src/main.tsx');
  const fontFiles = new Set();
  let css = '';
  for (const specifier of specs) {
    const file = resolveCss(specifier);
    let content = fs.readFileSync(file, 'utf8');
    if (file.includes(path.sep + '@fontsource-variable' + path.sep)) {
      content = content.replace(/url\((['"]?)\.\/files\/([^)'"\s]+)\1\)/g, (full, quote, filename) => {
        fontFiles.add(filename);
        return 'url(' + quote + './fonts/' + filename + quote + ')';
      });
    }
    css += '/* ' + specifier + ' */\n' + content + '\n';
  }
  fs.mkdirSync(path.join(ASSETS, 'fonts'), { recursive: true });
  for (const fontFile of fontFiles) {
    const source = path.join(ROOT, 'node_modules', '@fontsource-variable', 'manrope', 'files', fontFile);
    const jetbrains = path.join(ROOT, 'node_modules', '@fontsource-variable', 'jetbrains-mono', 'files', fontFile);
    const from = fs.existsSync(source) ? source : jetbrains;
    if (!fs.existsSync(from)) throw new Error('Missing font file: ' + fontFile);
    fs.copyFileSync(from, path.join(ASSETS, 'fonts', fontFile));
  }
  const hash = crypto.createHash('sha256').update(css).digest('hex').slice(0, 8);
  const name = 'index-' + hash + '.css';
  fs.writeFileSync(path.join(ASSETS, name), css, 'utf8');
  return { name, bytes: Buffer.byteLength(css), fonts: fontFiles.size };
}

function typescriptPlugin() {
  return {
    name: 'gitrail-typescript',
    transform(code, id) {
      if (!/\.(tsx?|jsx?)$/.test(id) || id.includes('node_modules')) return null;
      const result = ts.transpileModule(code, {
        fileName: id,
        compilerOptions: {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
          useDefineForClassFields: true,
          isolatedModules: true,
        },
      });
      return { code: result.outputText, map: null };
    },
  };
}

function cssImportPlugin() {
  return {
    name: 'gitrail-ignore-css',
    resolveId(source) { if (source.endsWith('.css')) return '\0gitrail-css'; },
    load(id) { if (id === '\0gitrail-css') return 'export {};'; },
  };
}

function productionEnvPlugin() {
  return {
    name: 'gitrail-production-env',
    transform(code) {
      if (!code.includes('process.env.NODE_ENV')) return null;
      return { code: code.split('process.env.NODE_ENV').join(JSON.stringify('production')), map: null };
    },
  };
}

async function buildJs() {
  const bundle = await rollup({
    input: path.join(SRC, 'main.tsx'),
    plugins: [
      cssImportPlugin(),
      productionEnvPlugin(),
      typescriptPlugin(),
      nodeResolve({ extensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json'], browser: true, preferBuiltins: false, exportConditions: ['browser', 'import', 'default'] }),
      commonjs({ include: /node_modules/ }),
    ],
    onwarn(warning, warn) {
      if (['CIRCULAR_DEPENDENCY', 'THIS_IS_UNDEFINED', 'MODULE_LEVEL_DIRECTIVE', 'UNUSED_EXTERNAL_IMPORT'].includes(warning.code)) return;
      warn(warning);
    },
  });
  const single = process.argv.includes('--single');
  const result = await bundle.generate({
    format: 'es',
    inlineDynamicImports: single,
    // No lazy module should import the file that calls createRoot. Hosts may
    // load that entry with a query suffix or mount it again in another window.
    manualChunks: single ? undefined : { workspace: [path.join(SRC, 'App.tsx')] },
    entryFileNames: 'index-[hash].js',
    chunkFileNames: '[name]-[hash].js',
    // Let Rollup hash the final bytes and their dependency graph.
    plugins: [{
      name: 'minify-ui',
      async renderChunk(code) {
        const result = await minify(code, { module: true, compress: { passes: 1 }, mangle: true, format: { comments: false } });
        return { code: result.code ?? code, map: null };
      },
    }],
    assetFileNames: '[name]-[hash][extname]',
    sourcemap: false,
  });
  await bundle.close();
  const chunks = new Map(result.output.filter((item) => item.type === 'chunk').map((item) => [item.fileName, item]));
  const entry = [...chunks.values()].find((item) => item.isEntry);
  if (!entry) throw new Error('No JavaScript entry emitted');
  for (const chunk of chunks.values()) {
    for (const dependency of [...chunk.imports, ...chunk.dynamicImports]) {
      if (!chunks.has(dependency)) throw new Error('Missing UI chunk: ' + dependency);
      if (dependency === entry.fileName) throw new Error('Chunk imports the UI entry: ' + chunk.fileName);
    }
    fs.writeFileSync(path.join(ASSETS, chunk.fileName), chunk.code, 'utf8');
  }
  const initial = new Set();
  function visit(chunk) {
    if (initial.has(chunk)) return;
    initial.add(chunk);
    for (const dependency of chunk.imports) visit(chunks.get(dependency));
  }
  visit(entry);
  const bytes = (items) => [...items].reduce((total, chunk) => total + Buffer.byteLength(chunk.code), 0);
  return { name: entry.fileName, bytes: bytes(initial), total: bytes(chunks.values()), count: chunks.size };
}

async function main() {
  const sourceId = uiSourceId();
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(ASSETS, { recursive: true });
  const css = buildCss();
  const js = await buildJs();
  const publicDir = path.join(ROOT, 'public');
  // Node 24 on Windows can abort during cpSync in a non-ASCII checkout.
  if (fs.existsSync(publicDir)) await fs.promises.cp(publicDir, DIST, { recursive: true });
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const marker = '<script type="module" src="/src/main.tsx"></script>';
  if (!html.includes(marker)) throw new Error('index.html entry marker not found');
  html = html.replace('</head>', '    <link rel="stylesheet" href="/assets/' + css.name + '" />\n  </head>');
  html = html.replace(marker, '<script type="module" src="/assets/' + js.name + '"></script>');
  fs.writeFileSync(path.join(DIST, 'index.html'), html, 'utf8');
  if (!process.argv.includes('--single')) recordUiBuild(sourceId);
  console.log('Gitrail UI built');
  console.log('  HTML  dist/index.html');
  console.log('  CSS   assets/' + css.name + '  ' + (css.bytes / 1024).toFixed(1) + ' KB  (' + css.fonts + ' fonts)');
  console.log('  JS    assets/' + js.name + '  ' + (js.bytes / 1024).toFixed(1) + ' KiB initial / ' + (js.total / 1024).toFixed(1) + ' KiB total (' + js.count + ' chunks)');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
