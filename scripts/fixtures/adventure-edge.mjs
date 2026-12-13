// Run the checked-in C1 HTTP handler and combat service offline. The
// getUser response and Supabase transport are simulated. No JWT validation.
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

export async function adventureEdge(repo, subjects) {
  const bundle = await build({
    entryPoints: ['supabase/functions/territory-combat/index.ts'],
    bundle: true, platform: 'node', format: 'iife', write: false,
    plugins: [{
      name: 'offline-supabase',
      setup(builder) {
        builder.onResolve({ filter: /^npm:@supabase\/supabase-js@/ }, () => ({ path: 'sdk', namespace: 'offline' }));
        builder.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({
          contents: 'export const createClient = globalThis.testClient',
        }));
      },
    }],
  });
  const env = new Map([
    ['SUPABASE_URL', 'https://fixture.invalid'],
    ['SUPABASE_ANON_KEY', 'fixture-anon'],
    ['SUPABASE_SERVICE_ROLE_KEY', 'fixture-service'],
  ]);
  let handler;
  const calls = [];
  function testClient(url, key) {
    assert.equal(url, env.get('SUPABASE_URL'));
    if (key === 'fixture-anon') return { auth: {
      async getUser(token) {
        const { id, error } = subjects.get(token) ?? {};
        return { data: { user: id ? { id } : null }, error: error ?? (id ? null : new Error('unknown fixture')) };
      },
    } };
    assert.equal(key, 'fixture-service');
    return {
      async rpc(name, { p_player, p_request, p_context, p_result }) {
        calls.push([name, p_player]);
        assert.ok(['territory_combat_context_v1', 'territory_combat_commit_v1'].includes(name));
        try {
          const data = name === 'territory_combat_context_v1'
            ? await repo.context(p_player, p_request)
            : await repo.commit(p_player, p_request, p_context, p_result);
          return { data, error: null };
        } catch (error) {
          return { data: null, error: { message: error.message } };
        }
      },
    };
  }
  runInNewContext(bundle.outputFiles[0].text, {
    Deno: { env, serve(fn) { handler = fn; } },
    testClient, Response, TextDecoder, crypto: webcrypto, structuredClone,
  });
  return async (token, command, status = 200) => {
    const offset = calls.length;
    const response = await handler(new Request(env.get('SUPABASE_URL'), {
      method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {},
      body: JSON.stringify(command),
    }));
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    const sent = calls.slice(offset);
    if (status === 401 || body.error === 'combat_invalid_command') assert.equal(sent.length, 0);
    else {
      assert.ok(sent.length > 0);
      for (const [, owner] of sent) assert.equal(owner, subjects.get(token).id);
    }
    return body;
  };
}
