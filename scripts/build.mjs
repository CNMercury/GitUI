import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = path.join(ROOT, 'dist', '.gitrail-ui');

// A checkout can preserve timestamps. Compare file names and contents, including
// lazy chunks and fonts, so a partial dist/ cannot pass a startup check.
function digest(paths) {
  const hash = createHash('sha256');
  function visit(relative) {
    const file = path.join(ROOT, relative);
    if (file === STAMP) return;
    if (fs.statSync(file).isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) visit(path.join(relative, name));
    } else {
      hash.update(relative).update('\0').update(fs.readFileSync(file)).update('\0');
    }
  }
  for (const name of paths) {
    if (fs.existsSync(path.join(ROOT, name))) visit(name);
  }
  return hash.digest('hex');
}

export function uiSourceId() {
  return digest(['src', 'public', 'index.html', 'package.json', 'package-lock.json',
    'tsconfig.json', 'scripts/build-ui.mjs', 'scripts/build.mjs']);
}

export function recordUiBuild(sourceId) {
  fs.writeFileSync(STAMP, sourceId + ':' + digest(['dist']));
}

export function uiIsCurrent() {
  try {
    const [source, output] = fs.readFileSync(STAMP, 'utf8').split(':');
    return source === uiSourceId() && output === digest(['dist']);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes('--if-needed');
  if (!check || !uiIsCurrent()) {
    if (check) console.log('前端源码有更新或构建产物不完整，正在重新构建…');
    // Nested npm invocations can exceed cmd.exe's PATH limit in deep checkouts.
    for (const args of [['node_modules/typescript/bin/tsc', '--noEmit'], ['scripts/build-ui.mjs', ...process.argv.slice(2)]]) {
      const child = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
      if (child.error) throw child.error;
      if (child.status !== 0) {
        console.error('构建失败，' + args[0] + ' 退出，原因或退出码为 ' + (child.signal ?? child.status));
        process.exitCode = 1;
        break;
      }
    }
  }
}
