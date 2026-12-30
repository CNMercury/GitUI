import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const BUILD = path.join(ROOT, 'build-exe');

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function prepareSea() {
  const assets = {};
  const files = walk(DIST);
  for (const file of files) {
    const key = path.relative(DIST, file).split(path.sep).join('/');
    if (key === '.gitrail-ui') continue;
    assets[key] = file;
  }
  if (!assets['index.html']) throw new Error('dist/index.html missing — run the UI build first');
  if (!fs.existsSync(path.join(BUILD, 'server.cjs'))) throw new Error('build-exe/server.cjs missing — run build-server first');
  const config = {
    main: path.join(BUILD, 'server.cjs'),
    output: path.join(BUILD, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets,
  };
  const configPath = path.join(BUILD, 'sea-config.json');
  fs.mkdirSync(BUILD, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return { configPath, assetCount: Object.keys(assets).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = prepareSea();
  console.log('SEA config written: ' + path.relative(ROOT, result.configPath) + ' (' + result.assetCount + ' embedded assets)');
}
