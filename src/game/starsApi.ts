import { supabase } from './supabase';

/** Telegram Stars bridge. Prices and rewards come only from the server catalog. */
export type StarsItem = { sku: string; title: string; description: string; amount: number; darkStones: number; available: boolean };
export type StarsState = 'pending' | 'paid' | 'review' | 'refunded' | 'unknown';
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const positive = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && (v as number) > 0 && (v as number) <= max;
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function call(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.functions.invoke('territory-stars', { body });
  if (error || !record(data)) throw new Error('stars_unavailable');
  return data;
}

export function parseStarsCatalog(data: unknown): StarsItem[] {
  if (!record(data) || !Array.isArray(data.items)) throw new Error('invalid_stars_catalog');
  return data.items.flatMap(item => record(item) && typeof item.sku === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.sku)
    && typeof item.title === 'string' && item.title.length > 0 && item.title.length <= 32
    && typeof item.description === 'string' && item.description.length <= 255
    && item.currency === 'XTR' && positive(item.amount, 10000) && (item.amount >= 100 || (item.sku === 'test_stone' && item.amount === 1)) && positive(item.darkStones, 1000)
    && typeof item.available === 'boolean'
    ? [{ sku: item.sku, title: item.title, description: item.description, amount: item.amount, darkStones: item.darkStones, available: item.available }]
    : []);
}

export const starsCatalog = async () => parseStarsCatalog(await call({ action: 'catalog' }));

export async function starsInvoice(sku: string, operationId: string) {
  const data = await call({ action: 'invoice', sku, operationId });
  if (data.operationId !== operationId || typeof data.orderId !== 'string' || !uuid.test(data.orderId)
    || typeof data.invoiceLink !== 'string' || !/^https:\/\/t\.me\/\$[A-Za-z0-9_-]+$/.test(data.invoiceLink)) throw new Error('invalid_invoice');
  return { orderId: data.orderId, invoiceLink: data.invoiceLink };
}

export async function starsStatus(orderId: string): Promise<StarsState> {
  const data = await call({ action: 'status', orderId });
  return ['pending', 'paid', 'review', 'refunded', 'unknown'].includes(String(data.state)) ? data.state as StarsState : 'unknown';
}
