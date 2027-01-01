// puts page.html inside server.js so the whole server is one file
import fs from 'node:fs';const s=fs.readFileSync('server.js','utf8'),p=fs.readFileSync('page.html','utf8');fs.mkdirSync('dist',{recursive:true});
const a=s.indexOf('/*PAGE*/'),b=s.indexOf('/*END*/');fs.writeFileSync('dist/index.ts',s.slice(0,a)+JSON.stringify(p)+s.slice(b+7));fs.copyFileSync('dist/index.ts','dist/server.mjs');console.log('one file:',fs.statSync('dist/index.ts').size,'bytes');
