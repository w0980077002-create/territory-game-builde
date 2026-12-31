import { supabase } from '@/game/supabase';

export type Action = 'status' | 'guard' | 'charge';
export type Hit = { actor: 'hero' | 'enemy'; damage: number };
export type Snapshot = {
  visible: true; active: boolean; receipt: string | null; defenders: number;
  now: number; opens: number; closes: number; hits?: Hit[];
};

export async function requestPass(owner: string, action: Action): Promise<Snapshot | null | 'forbidden'> {
  // Read the existing Supabase session (including its normal token refresh).
  // Opening a city preview must never initiate Telegram sign-in or change accounts.
  const { data: { session } } = await supabase.auth.getSession();
  if (session?.user.id !== owner) throw Error('session_changed');
  const { data, error } = await supabase.functions.invoke('midnight-2027', {
    body: { action }, headers: { Authorization: 'Bearer ' + session.access_token },
  });
  if (error?.context?.status === 403) return 'forbidden';
  if (error) throw error;
  if (data?.visible === false) return null;
  if (data?.visible !== true || ![data.now, data.opens, data.closes, data.defenders].every(Number.isSafeInteger)
      || data.defenders < 0 || data.closes <= data.opens
      || data.active !== (data.now >= data.opens && data.now < data.closes)
      || (data.receipt !== null && (typeof data.receipt !== 'string' || !data.receipt || !data.defenders))
      || (data.hits !== undefined && (!Array.isArray(data.hits) || !data.hits.length || data.hits.length > 50
        || data.hits.some((h: Hit) => !h || !['hero','enemy'].includes(h.actor) || !Number.isSafeInteger(h.damage) || h.damage < 1)))) {
    throw Error('invalid_snapshot');
  }
  return data;
}
