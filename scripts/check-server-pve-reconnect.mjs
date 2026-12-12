import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import vm from 'node:vm';

const ui = readFileSync('src/components/pve/ServerPveFight.tsx', 'utf8');
const compiled = await build({
  entryPoints: ['src/game/combatV1/api.ts'], bundle: true, platform: 'node',
  format: 'cjs', write: false, external: ['../supabase'],
});
const entries = new Map();
const storage = {
  getItem: key => entries.get(key) ?? null,
  setItem: (key, value) => entries.set(key, value),
  removeItem: key => entries.delete(key),
};
const sent = [];
const supabase = {
  auth: { getUser: async () => ({ data: { user: { id: 'test-user' } }, error: null }) },
  functions: { invoke: async (_name, { body }) => {
    sent.push(JSON.parse(JSON.stringify(body)));
    if (sent.length === 1) return { data: null, error: new Error('connection lost after server received command') };
    return { data: { success: true }, error: null };
  } },
};
let lockCount = 0;
const locks = { async request(key, action) {
  assert.equal(key, 'territory_v1_pending_combat:test-user');
  lockCount++;
  assert.equal(action(), undefined, 'critical section must be synchronous');
} };
function openTab(useLocks = false) {
  const mod = { exports: {} };
  vm.runInNewContext(compiled.outputFiles[0].text, {
    module: mod, exports: mod.exports, localStorage: storage, Response, navigator: useLocks ? {locks} : {},
    require: name => {
      if (name === '../supabase') return { supabase };
      throw Error('Unexpected dependency: ' + name);
    },
  });
  return mod.exports;
}
const { requestCombat, pendingCombatCommand } = openTab();
const command = { action: 'start', encounterId: 'ch1_enemy_0', operationId: '10000000-0000-4000-8000-000000000003', control: 'manual' };
await assert.rejects(() => requestCombat(command), /combat_request_unavailable/);
assert.equal(JSON.stringify(await pendingCombatCommand()), JSON.stringify(command),
  'Ambiguous network failure must keep the exact original operation');
await assert.rejects(
  () => requestCombat({ ...command, operationId: '10000000-0000-4000-8000-000000000004' }),
  /combat_retry_pending_operation/,
  'A retry must not open a second paid fight');
await requestCombat(command);
assert.equal(sent.length, 2, 'Only the original operation may reach the server twice');
assert.equal(sent[0].operationId, sent[1].operationId, 'The server sees one idempotency key');
assert.equal(await pendingCombatCommand(), null, 'Only confirmed success clears pending operation');
// Two tabs replay the same paid start. While the first reply is delayed,
// the second gets a receipt and sends a new command whose reply is lost.
const next = { action: 'advance', sessionId: '10000000-0000-4000-8000-000000000001',
  operationId: '10000000-0000-4000-8000-000000000002', revision: 0 };
for (const useLocks of [false, true]) for (const rejected of [false, true]) {
  const original = openTab(useLocks);
  const other = openTab(useLocks);
  let release, signal;
  const started = new Promise(resolve => { signal = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  const ok = { data: { success: true }, error: null };
  supabase.functions.invoke = async () => { signal(); return delayed; };
  const first = original.requestCombat(command);
  await started;
  supabase.functions.invoke = async () => ok;
  await other.requestCombat(await other.pendingCombatCommand());
  supabase.functions.invoke = async () => ({ error: new Error('lost advance ACK') });
  await assert.rejects(other.requestCombat(next), /combat_request_unavailable/);
  release(rejected ? { error: { context: Response.json({error:'combat_revision_conflict'}, {status:409}) } } : ok);
  await assert.rejects(first, /combat_retry_pending_operation/);
  const reopened = openTab(useLocks);
  assert.equal(JSON.stringify(await reopened.pendingCombatCommand()), JSON.stringify(next));
  supabase.functions.invoke = async (_name, {body}) => {
    assert.equal(JSON.stringify(body), JSON.stringify(next));
    return ok;
  };
  await reopened.requestCombat(await reopened.pendingCombatCommand());
  assert.equal(await reopened.pendingCombatCommand(), null);
}
assert.equal(lockCount, 14, 'both staging and acknowledgement acquire the per-player lock');
supabase.functions.invoke = async () => ({error: {context: Response.json({error:'combat_revision_conflict'}, {status:409})}});
await assert.rejects(requestCombat(next), /combat_revision_conflict/);
assert.equal(await pendingCombatCommand(), null, 'a matching rejection still clears its own operation');
console.log('PASS delayed start ACK and 409 both preserve the next command across restart');
assert.match(ui, /initialOperationId\.current\?\?\(initialOperationId\.current=crypto\.randomUUID\(\)\)/,
  'Initial connection retries must retain the original start UUID');
assert.match(ui, /if\(receipt\)tick\(\);else void connect\(\)/,
  'Connection error must expose a working retry even before the first receipt');
assert.match(ui, /if\(running\.current\)return;/, 'Concurrent reconnect taps must be locked');
console.log('Server PvE reconnect PASS: same start UUID, durable replay, retry before first receipt, no double start.');
