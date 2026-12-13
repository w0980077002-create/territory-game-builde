import { timingSafeEqual } from 'node:crypto';

function matchesKey(value: string | null, expected: string) {
  if (value === null) return false;
  const encoder = new TextEncoder();
  const supplied = encoder.encode(value);
  const key = encoder.encode(expected);
  return supplied.length === key.length && timingSafeEqual(supplied, key);
}

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
};
const reply = (data: unknown, status = 200) => Response.json(data, { headers, status });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
interface Settings {
  enabled: boolean;
  zone: string;
  secret: string;
  identify: (token: string) => Promise<string | null>;
  call: (args: Record<string, string | null>) => Promise<unknown>;
}

export async function handleVideo(req: Request, api: Settings) {
  if (req.method === 'OPTIONS') return new Response(null, { headers });
  const off = { state: 'unavailable' };
  if (!api.enabled || !/^[1-9]\d{0,14}$/.test(api.zone) || api.secret.length < 32) return reply(off, 503);
  try {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname.endsWith('/postback')) {
      const q = url.searchParams;
      const event = q.get('reward');
      const id = q.get('ymid');
      if (['zone','ymid','key','reward'].some(k => q.getAll(k).length !== 1) ||
          !matchesKey(q.get('key'), api.secret) || q.get('zone') !== api.zone || !id || !uuid.test(id) ||
          (event !== 'valued' && event !== 'non_valued')) return reply(off, 403);
      await api.call({action:'postback', account:null, zone_id:api.zone, attempt:id, event_type:event});
      return reply({ok:true});
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/cave-video')) return reply(off,405);
    const token = req.headers.get('Authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    const account = token && await api.identify(token);
    if (!account) return reply(off,401);
    const body = await req.json().catch(() => null);
    if (!body || body.owner !== account || !['start','done','check','status','cancel'].includes(body.action))
      return reply(off,403);
    const needsId = !['start','status'].includes(body.action);
    const attempt = needsId ? body.attempt : null;
    if (needsId && (typeof attempt !== 'string' || !uuid.test(attempt))) return reply(off,400);
    return reply(await api.call({action:body.action,account,zone_id:api.zone,attempt,event_type:null}));
  } catch {
    return reply(off,503);
  }
}
