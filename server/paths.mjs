import path from 'node:path';
import os from 'node:os';

// Node 24 exposes process.getBuiltinModule in both ESM source and the bundled CJS used by SEA.
export const seaModule = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sea') : null;
export const IS_SEA = Boolean(seaModule && typeof seaModule.isSea === 'function' && seaModule.isSea());

function resolveAppRoot() {
  if (process.env.GITRAIL_APP_ROOT) return path.resolve(process.env.GITRAIL_APP_ROOT);
  if (IS_SEA) return path.dirname(process.execPath);
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
  if (entry) {
    const parent = path.dirname(entry);
    if (['server', 'scripts'].includes(path.basename(parent))) return path.dirname(parent);
  }
  return process.cwd();
}

export const APP_ROOT = resolveAppRoot();
const appDataBase = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
export const DATA_DIR = process.env.GITRAIL_DATA_DIR
  ? path.resolve(process.env.GITRAIL_DATA_DIR)
  : (IS_SEA ? path.join(appDataBase, 'Gitrail') : path.join(APP_ROOT, '.gitrail'));
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const DEMO_ROOT = IS_SEA ? path.join(DATA_DIR, 'demo') : APP_ROOT;
export const DEMO_REPO = path.join(DEMO_ROOT, 'demo-repo');
export const DEMO_ORIGIN = path.join(DEMO_ROOT, 'demo-origin.git');
