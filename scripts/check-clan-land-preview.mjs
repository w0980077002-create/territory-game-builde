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
const {parseClanLandPreview,ClanLandPreview,parseContestHistory,ClanContestHistory,ClanStrategyMap}=mod.exports;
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

const historyFixture=[
  {id:'10000000-0000-0000-0000-000000000001',region_id:'lab_north',side:'attacker',state:'settled',accepted:true,opponent_name:'Blue <script>',opponent_tag:'B',outcome:'captured',opened_ms:1797000000000},
  {id:'10000000-0000-0000-0000-000000000002',region_id:'lab_pass',side:'defender',state:'pending',accepted:true,opponent_name:null,opponent_tag:null,outcome:null,opened_ms:1798000000000},
];
assert.deepEqual(parseContestHistory(historyFixture),historyFixture);
assert.deepEqual(parseContestHistory([]),[]);
for(const invalid of [null,[...historyFixture,historyFixture[0]],[{...historyFixture[0],accepted:false}],[{...historyFixture[0],outcome:null}],[{...historyFixture[1],outcome:'captured'}]])assert.equal(parseContestHistory(invalid),null);
const history=(snapshot,language)=>renderToStaticMarkup(React.createElement(ClanContestHistory,{snapshot,language}));
assert.match(history(historyFixture,'ru'),/Земля перешла претенденту/);
assert.match(history(historyFixture,'ru'),/Обе стороны подтвердили/);
assert.match(history(historyFixture,'en'),/Blue &lt;script&gt;/);
assert.match(history([],'en'),/No requests or wars/);
assert.match(history(null,'ru'),/История недоступна/);
assert.doesNotMatch(history(historyFixture,'ru'),/<(?:button|a|form|script)\b/);
console.log('Clan contest history PASS: participant history states, RU/EN and fail closed rendering');

const map=(snapshot,language)=>renderToStaticMarkup(React.createElement(ClanStrategyMap,{snapshot,language}));
assert.match(map(fixture,'ru'),/Стратегическая карта/);
assert.match(map(fixture,'en'),/Protected/);
assert.match(map(null,'en'),/Ownership data unavailable/);
assert.doesNotMatch(map(fixture,'ru'),/<(?:button|a|form|script)\b/);
