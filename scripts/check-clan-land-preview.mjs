import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const require=createRequire(import.meta.url);
const ts=require('typescript');
const source=readFileSync('src/components/clans/ClanLandPreview.tsx','utf8');
const compiled=ts.transpileModule(source,{fileName:'ClanLandPreview.tsx',compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,jsx:ts.JsxEmit.ReactJSX}}).outputText;
const mod={exports:{}};
new Function('require','module','exports',compiled)(require,mod,mod.exports);
const {parseClanLandPreview,ClanLandPreview}=mod.exports;
const fixture=[
  {region_id:'lab_north',revision:0,status:'neutral',owner_name:null,owner_tag:null,protection:'none',protected_until_ms:null},
  {region_id:'lab_pass',revision:1,status:'own',owner_name:'North <script>',owner_tag:'N',protection:'active',protected_until_ms:1798000000000},
  {region_id:'lab_watch',revision:1,status:'other',owner_name:'South',owner_tag:'S',protection:'expired',protected_until_ms:1797000000000},
];
assert.deepEqual(parseClanLandPreview([...fixture].reverse()),fixture);
for(const broken of [null,[],[...fixture,fixture[0]],[fixture[0],fixture[0],fixture[2]],
  [{...fixture[0],region_id:'forest'},...fixture.slice(1)],
  [{...fixture[0],revision:1},...fixture.slice(1)],
  [{...fixture[0],owner_name:'fake'},...fixture.slice(1)],
  [fixture[0],{...fixture[1],revision:0},fixture[2]],
  [fixture[0],{...fixture[1],owner_tag:null},fixture[2]],
  [fixture[0],{...fixture[1],status:'unavailable'},fixture[2]],
  [fixture[0],{...fixture[1],revision:NaN},fixture[2]],
  [fixture[0],{...fixture[1],protection:'none'},fixture[2]],
  [fixture[0],{...fixture[1],protected_until_ms:NaN},fixture[2]],
  [{...fixture[0],protection:'active'},...fixture.slice(1)]]) assert.equal(parseClanLandPreview(broken),null);
const render=(snapshot,language)=>renderToStaticMarkup(React.createElement(ClanLandPreview,{snapshot,language}));
const ru=render(fixture,'ru');
for(const label of ['Свободная земля','Наш клан','Другой клан','Северная застава','только просмотр'])assert.ok(ru.includes(label),label);
assert.ok(ru.includes('North &lt;script&gt;'));
assert.match(ru,/Защита активна до/);
assert.match(ru,/Защита истекла/);
assert.match(render(fixture,'en'),/Protected until/);
assert.doesNotMatch(ru,/<(?:button|a|form|script)\b/);
const unavailable=[fixture[0],fixture[1],{...fixture[2],status:'unavailable',owner_name:null,owner_tag:null,protection:'none',protected_until_ms:null}];
assert.match(render(unavailable,'en'),/Ownership unavailable/);
const invalid=render(null,'en');
assert.match(invalid,/Ownership data unavailable/);
assert.doesNotMatch(invalid,/Neutral land/);
// No production routing or requests are wired to this prototype.
for(const file of ['src/App.tsx','src/components/MapScreen.tsx','src/components/WorldMapCanvas.tsx'])
  assert.doesNotMatch(readFileSync(file,'utf8'),/ClanLandPreview|ownership_snapshot/);
console.log('Clan land preview PASS: safe snapshots, RU/EN, escaped owners, no actionable/live UI');
