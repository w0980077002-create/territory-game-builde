// Staging Edge entry. Not in the deployable functions directory.
import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { handlePass } from './pass.ts';

const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Cache-Control': 'no-store' };
Deno.serve(async req => {
  const fail = (status: number) => new Response(null, { status, headers });
  if (req.method === 'OPTIONS') return fail(204);
  if (req.method !== 'POST') return fail(405);
  const token = req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return fail(401);
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const auth = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { auth: { persistSession: false } });
    const { data: { user }, error } = await auth.auth.getUser(token);
    if (error || !user) return fail(401);
    const reader = req.body?.getReader();
    if (!reader) return fail(400);
    const decoder = new TextDecoder();
    let raw = '', size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 256) { await reader.cancel(); return fail(413); }
      raw += decoder.decode(value, { stream: true });
    }
    const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
    const result = await handlePass(JSON.parse(raw + decoder.decode()), async victory => {
      const { data, error } = await db.rpc('midnight_2027_pass', { p_player: user.id, p_victory: victory });
      if (error) throw error;
      return data;
    });
    return Response.json(result, { headers });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === '42501'
        && 'message' in error && error.message === 'player_required') return fail(403);
    return fail(error instanceof SyntaxError || (error instanceof Error && error.message === 'bad_command') ? 400 : 503);
  }
});
