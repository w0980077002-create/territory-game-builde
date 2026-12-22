import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { handleReminders, TelegramError } from './handler.ts';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { persistSession: false, autoRefreshToken: false } });
const token = Deno.env.get('TELEGRAM_BOT_TOKEN') || Deno.env.get('BOT_TOKEN') || '';
const rpc = async (name: string, args: Record<string, unknown>) => {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
};
Deno.serve(req => handleReminders(req, {
  enabled: Deno.env.get('TERRITORY_REMINDERS_ENABLED') === 'true' && token !== '',
  secret: Deno.env.get('TERRITORY_REMINDERS_KEY') ?? '',
  async identify(jwt) {
    const { data, error } = await db.auth.getUser(jwt);
    return error ? null : data.user?.id ?? null;
  },
  setting: args => rpc('territory_bot_reminders_v1', args),
  claim: limit => rpc('territory_bot_reminders_claim_v1', { p_limit: limit }),
  async telegram(method, args) {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args), signal: AbortSignal.timeout(7000),
    }).catch(() => { throw new TelegramError(0); }); // Never surface a URL with the token.
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.ok !== true) throw new TelegramError(response.status);
    return result.result;
  },
}));
