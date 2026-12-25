import fs from 'node:fs'; import path from 'node:path'; import postcss from 'postcss';
const dir='src/styles'; let total=0; let issues=0;
for(const f of fs.readdirSync(dir).filter(x=>x.endsWith('.css'))){ const css=fs.readFileSync(path.join(dir,f),'utf8'); try { const root=postcss.parse(css,{from:path.join(dir,f)}); total+=root.nodes.length; console.log(f,'OK',root.nodes.length); } catch(e){ issues++; console.log(f,'ERROR',e.message); } }
process.exitCode=issues?1:0;