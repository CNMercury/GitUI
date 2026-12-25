import { ensureDemo } from './demo-lib.mjs';

const result = await ensureDemo({ reset: true });
console.log('演示仓库已生成：' + result.root);
