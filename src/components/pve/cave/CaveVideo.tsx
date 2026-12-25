import { useEffect, useRef, useState } from 'react';
import { waitForVideo } from '@/game/caveVideoWait';
import { caveVideo } from '@/game/caveCloudPve';
import { captureGameEvent } from '@/game/analytics';

type Show = (options: {ymid:string}) => Promise<unknown>;
let showing = false;

function bounded<T>(work: Promise<T>, ms: number) {
  let timer: number;
  return Promise.race([work, new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(Error('timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

async function load(zone: string): Promise<Show> {
  const name = 'show_' + zone;
  const sdk = window as unknown as Record<string,Show | undefined>;
  if (!sdk[name]) {
    const tag = document.createElement('script');
    tag.src = 'https://libtl.com/sdk.js';
    tag.dataset.zone = zone;
    tag.dataset.sdk = name;
    tag.async = true;
    try {
      await bounded(new Promise<void>((resolve,reject) => {
        tag.onload = () => resolve();
        tag.onerror = () => reject(Error('sdk'));
        document.head.appendChild(tag);
      }), 12000);
    } catch (error) { tag.remove(); throw error; }
  }
  const show = sdk[name];
  if (typeof show !== 'function') throw Error('sdk');
  return show;
}

/** Paid videos left today, read from the server while the Cave entrance is open. Zero hides the shortcut. */
export function useVideosLeft(owner: string | undefined, open: boolean) {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    setLeft(0);
    if (!owner || !open || import.meta.env.VITE_CAVE_VIDEO !== 'true' || !window.Telegram?.WebApp?.initData) return;
    let ignore = false;
    void bounded(caveVideo(owner, 'status'), 12000).then(info => {
      if (!ignore && info.state === 'ready' && [1,2,3].includes(info.remaining ?? 0)) setLeft(info.remaining!);
    }).catch(() => {});
    return () => { ignore = true; };
  }, [owner, open]);
  return left;
}

export function CaveVideo({owner,en,refresh}:{owner:string; en:boolean; refresh:()=>void}) {
  const [mode,setMode] = useState('hidden');
  const [left,setLeft] = useState(0);
  const [notice,setNotice] = useState<'paid'|'unpaid'|null>(null);
  const [verifying,setVerifying] = useState(false);
  const live = useRef(false);
  const checking = useRef(false);
  // IDs come only from the server. Keep unresolved receipts in memory while
  // this panel is open; a late confirmation of an older view must still count.
  const outstanding = useRef(new Map<string,number>());
  const request = (action: Parameters<typeof caveVideo>[1], id?:string) =>
    bounded(caveVideo(owner,action,id),12000);

  function applyStatus(info: Awaited<ReturnType<typeof caveVideo>>) {
    if (info.state === 'ready' && [1,2,3].includes(info.remaining ?? 0)) {
      setLeft(info.remaining!);
      setMode('ready');
    } else if (info.state === 'pending' || info.state === 'limit' || info.state === 'cooldown') {
      setMode(info.state);
    }
  }

  function observe(results: {id:string;state:string}[]) {
    let paid = false, unpaid = false;
    for (const {id,state} of results) {
      if (state === 'paid' && outstanding.current.delete(id)) {
        paid = true;
        captureGameEvent('territory_ad_video', { mode: 'dark-stone-video', outcome: 'success' });
      } else if (state === 'unpaid' && outstanding.current.has(id)) unpaid = true;
      else if (['expired','cancelled','unavailable'].includes(state)) outstanding.current.delete(id);
    }
    if (paid) { setNotice('paid'); refresh(); }
    else if (unpaid) setNotice('unpaid');
    return paid;
  }

  async function verify() {
    if (checking.current || showing || !live.current) return;
    checking.current = true;
    setVerifying(true);
    try {
      // Only check the existing IDs. No new start, SDK call or client credit.
      const ids = [...outstanding.current.keys()];
      const results = await Promise.all(ids.map(async id => {
        try { return {id,state:(await request('check',id)).state}; }
        catch { return {id,state:'unknown'}; }
      }));
      if (!live.current) return;
      const paid = observe(results);
      for (const [id,ack] of outstanding.current) {
        if (performance.now()-ack >= 600000) outstanding.current.delete(id);
      }
      const info = await request('status');
      if (!live.current) return;
      applyStatus(info);
      // Always refresh the authoritative balance, including when an older
      // attempt was paid while another one remained pending on this device.
      if (!paid && ['ready','limit','pending','cooldown'].includes(info.state)) refresh();
    } catch { /* An explicit status retry remains available while the panel is open. */ }
    finally {
      checking.current = false;
      if (live.current) setVerifying(false);
    }
  }

  useEffect(() => {
    live.current = true;
    let ignore = false;
    if (window.Telegram?.WebApp?.initData) {
      void request('status').then(info => {
        if (ignore) return;
        // A postback may have arrived after the previous panel closed.
        if (['ready','limit','pending','cooldown'].includes(info.state)) refresh();
        applyStatus(info);
      }).catch(() => {});
    }
    return () => { ignore = true; live.current = false; };
  }, [owner]);

  async function watch() {
    if (showing || checking.current || mode !== 'ready') return;
    showing = true;
    setNotice(null);
    setMode('loading');
    let id: string | undefined;
    let completed = false;
    try {
      const info = await request('start');
      if (info.state === 'limit' || info.state === 'pending' || info.state === 'cooldown') return setMode(info.state);
      if (info.state !== 'started' || !info.attempt || !info.zone || !/^[1-9]\d{0,14}$/.test(info.zone))
        throw Error('unavailable');
      const acknowledgedAt = performance.now();
      const attempt = info.attempt;
      id = attempt;
      if (!live.current) throw Error('closed');
      const show = await load(info.zone);
      if (!live.current) throw Error('closed');
      const outcome = await waitForVideo(acknowledgedAt, () => show({ymid:attempt}), () => {
        if (live.current) setMode('slow');
      });
      if (outcome === 'expired') {
        if (live.current) setMode('failed');
        return;
      }
      completed = true;
      outstanding.current.set(id,acknowledgedAt);
      if (live.current) setMode('checking');
      // A lost response can safely retry the same completion. Never replay the ad.
      let receipt = await request('done',id).catch(() => request('done',id));
      for (const delay of [1000,2000,4000]) {
        if (receipt.state !== 'pending' || !live.current) break;
        await new Promise(resolve => setTimeout(resolve,delay));
        receipt = await request('check',id);
      }
      if (!live.current) return;
      observe([{id,state:receipt.state}]);
      setMode(['paid','unpaid','pending','limit'].includes(receipt.state) ? receipt.state : 'failed');
    } catch {
      if (id && !completed) void request('cancel',id).catch(() => {});
      if (live.current) setMode(completed ? 'pending' : 'failed');
    } finally {
      showing = false;
    }
  }

  useEffect(() => {
    if (!['paid','failed','pending','unpaid','cooldown'].includes(mode)) return;
    const timer = window.setTimeout(() => void verify(), 11000);
    return () => clearTimeout(timer);
  }, [mode,owner]);

  if (mode === 'hidden') return null;
  const messages: Record<string,string> = en ? {
    slow:'Waiting for the video to finish. You can close this panel.',
    loading:'Opening video…', checking:'Checking the view…', limit:'Daily video reward limit reached. Resets at 00:00 UTC.',
    cooldown:'Please wait a few seconds before starting another video.',
    pending:'Waiting for ad network confirmation. A stone is awarded only for an eligible view.',
    unpaid:'The ad network did not validate this view. No Dark Stone was awarded.',
    paid:'View confirmed. Dark Stone reward credited.', failed:'Video unavailable. Try again later.',
  } : {
    slow:'Ждём завершения видео. Эту панель можно закрыть.',
    loading:'Открываем видео…', checking:'Проверяем просмотр…', limit:'Лимит наград за видео исчерпан до 00:00 UTC.',
    cooldown:'Подождите несколько секунд перед следующим видео.',
    pending:'Ждём подтверждения сети. Камень выдаётся только за подтверждённый оплачиваемый просмотр.',
    unpaid:'Сеть не засчитала просмотр, камень не начислен.',
    paid:'Просмотр подтверждён. Награда начислена.', failed:'Видео недоступно. Попробуйте позже.',
  };
  const canVerify = ['ready','paid','unpaid','pending','failed','limit','cooldown'].includes(mode);
  return <>
    {notice && notice !== mode && canVerify && <p role="status">{messages[notice]}</p>}
    {mode === 'ready' ? <>
      <button className="cx-primary" type="button" disabled={verifying} onClick={() => void watch()}>
        {en ? 'Watch video · reward if confirmed' : 'Смотреть видео · награда при подтверждении'}
      </button>
      <small>{en ? `Optional Monetag ad. Today: ${left} of 3 rewards left. +1 Dark Stone only for an eligible, confirmed view.`
        : `Реклама Monetag по желанию. Сегодня осталось ${left} из 3 наград. +1 Тёмный камень только за подтверждённый оплачиваемый просмотр.`}</small>
    </> : <p role="status">{messages[mode]}</p>}
    {canVerify && (outstanding.current.size > 0 || ['pending','unpaid','cooldown','failed'].includes(mode)) &&
      <button type="button" disabled={verifying} onClick={() => void verify()}>
        {en ? 'Check reward status' : 'Проверить статус награды'}
      </button>}
  </>;
}
