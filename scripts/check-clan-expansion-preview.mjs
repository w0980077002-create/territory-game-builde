import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
const require=createRequire(import.meta.url),ts=require('typescript');
const source=readFileSync('src/components/clans/ClanExpansionPreview.tsx','utf8');
const compiled=ts.transpileModule(source,{fileName:'ClanExpansionPreview.tsx',compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020,jsx:ts.JsxEmit.ReactJSX}}).outputText;
const mod={exports:{}};
new Function('require','module','exports',compiled)(require,mod,mod.exports);
const {parseClanExpansion,ClanExpansionPreview}=mod.exports;
const fixture={
  alliances:[{id:'20000000-0000-0000-0000-000000000001',state:'active',direction:'incoming',name:'North <script>',tag:'N'}],
  fortifications:[{region_id:'lab_north',revision:2,level:1,build_until_ms:1798000000000}],
  season:{id:12,archived:true,ends_ms:1798000000000},
  standings:[{name:'Iron',tag:'IRON',points:6,captures:1,defenses:1,draws:1}],hall_of_fame:[{season_id:12,rank:1,name:'Iron',tag:'IRON',points:6}]
};
assert.deepEqual(parseClanExpansion(fixture),fixture);
for(const bad of [null,{...fixture,alliance:[] ,alliances:null},{...fixture,alliances:[...fixture.alliances,...fixture.alliances]},
  {...fixture,fortifications:[{...fixture.fortifications[0],level:3}]},{...fixture,standings:[{...fixture.standings[0],points:99}]},
  {...fixture,season:null},{...fixture,alliances:[{...fixture.alliances[0],state:'unknown'}]}])assert.equal(parseClanExpansion(bad),null);
const render=(snapshot,language)=>renderToStaticMarkup(React.createElement(ClanExpansionPreview,{snapshot,language}));
assert.match(render(fixture,'ru'),/Союз действует/);
assert.match(render(fixture,'ru'),/Уровень 1\/3/);
assert.match(render(fixture,'ru'),/Очки: 6/);
assert.match(render(fixture,'en'),/North &lt;script&gt;/);
assert.match(render(fixture,'en'),/Archive/);
assert.match(render(fixture,'en'),/Territorial hall of fame/);
assert.equal(parseClanExpansion({...fixture,hall_of_fame:[...fixture.hall_of_fame,...fixture.hall_of_fame]}),null);
assert.doesNotMatch(render(fixture,'ru'),/<(?:button|a|form|script)\b/);
assert.match(render(null,'ru'),/Данные недоступны/);
for(const file of ['src/App.tsx','src/components/ClanScreen.tsx','src/components/WorldMapCanvas.tsx'])
  assert.doesNotMatch(readFileSync(file,'utf8'),/ClanExpansionPreview|expansion_snapshot/);
console.log('Clan expansion UI PASS: alliances, fort levels and season points, RU/EN, fail closed.');
