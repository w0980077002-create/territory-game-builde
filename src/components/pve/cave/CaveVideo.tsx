import { useEffect, useRef, useState } from 'react';
import { waitForVideo } from '@/game/caveVideoWait';
import { caveVideo } from '@/game/caveCloudPve';
import { captureGameEvent } from '@/game/analytics';
import { useTelegramReady } from '@/game/telegramReady';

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
  const telegram = useTelegramReady();
  useEffect(() => {
    setLeft(0);
    if (!owner || !open || import.meta.env.VITE_CAVE_VIDEO !== 'true' || !telegram) return;
    let ignore = false;
    void bounded(caveVideo(owner, 'status'), 12000).then(info => {
      if (!ignore && info.state === 'ready' && [1,2,3].includes(info.remaining ?? 0)) setLeft(info.remaining!);
    }).catch(() => {});
    return () => { ignore = true; };
  }, [owner, open, telegram]);
  return left;
}

export function CaveVideo({owner,en,refresh}:{owner:string; en:boolean; refresh:()=>void}) {
  const [mode,setMode] = useState('hidden');
  const [left,setLeft] = useState(0);
  // Late confirmations: keep asking for about two minutes while the panel is open.
  const [recheck,setRecheck] = useState(0);
  const live = useRef(false);
  const telegram = useTelegramReady();
  const request = (action: Parameters<typeof caveVideo>[1], id?:string) =>
    bounded(caveVideo(owner,action,id),12000);

  useEffect(() => {
    live.current = true;
    let ignore = false;
    if (telegram) {
      void request('status').then(info => {
        if (ignore) return;
        // A postback may have arrived after the previous panel closed.
        if (info.state === 'ready' || info.state === 'limit') refresh();
        if (info.state === 'ready' && [1,2,3].includes(info.remaining ?? 0)) {
          setLeft(info.remaining!);
          setMode('ready');
        } else if (info.state === 'pending' || info.state === 'limit') setMode(info.state);
      }).catch(() => {});
    }
    return () => { ignore = true; live.current = false; };
  }, [owner, telegram]);

  async function watch() {
    if (showing || mode !== 'ready') return;
    showing = true;
    setRecheck(0);
    setMode('loading');
    let id: string | undefined;
    let completed = false;
    try {
      const info = await request('start');
      if (info.state === 'limit' || info.state === 'pending') return setMode(info.state);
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
      setMode('checking');
      // A lost response can safely retry the same completion. Never replay the ad.
      let receipt = await request('done',id).catch(() => request('done',id));
      for (const delay of [1000,2000,4000]) {
        if (receipt.state !== 'pending' || !live.current) break;
        await new Promise(resolve => setTimeout(resolve,delay));
        receipt = await request('check',id);
      }
      if (!live.current) return;
      if (receipt.state === 'paid') {
        captureGameEvent('territory_ad_video', { mode: 'dark-stone-video', outcome: 'success' });
        refresh();
        setMode('paid');
      } else setMode(receipt.state === 'pending' ? 'pending' : 'failed');
    } catch {
      if (id && !completed) void request('cancel',id).catch(() => {});
      if (live.current) setMode(completed ? 'pending' : 'failed');
    } finally {
      showing = false;
    }
  }

  useEffect(() => {
    if ((mode !== 'paid' && mode !== 'failed' && mode !== 'pending') || recheck > 10) return;
    const timer = window.setTimeout(() => {
      void request('status').then(info => {
        if (!live.current) return;
        if (info.state === 'ready' && [1,2,3].includes(info.remaining ?? 0)) {
          setLeft(info.remaining!);
          setMode('ready');
          refresh();
        } else if (info.state === 'limit') { setMode('limit'); refresh(); }
        else if (info.state === 'pending') { setMode('pending'); setRecheck(n => n + 1); }
      }).catch(() => { if (live.current) setRecheck(n => n + 1); });
    }, 11000);
    return () => clearTimeout(timer);
  }, [mode,owner,recheck]);

  if (mode === 'hidden') return null;
  const messages: Record<string,string> = en ? {
    slow:'Waiting for the video to finish. You can close this panel.',
    loading:'Opening video…', checking:'Checking the view…', limit:'Daily video limit reached. Resets at 00:00 UTC.',
    pending:'Waiting for confirmation. Reopen Dark Stones later to check your balance.',
    paid:'View confirmed. One Dark Stone awarded.', failed:'Video unavailable. Try again later.',
  } : {
    slow:'Ждём завершения видео. Эту панель можно закрыть.',
    loading:'Открываем видео…', checking:'Проверяем просмотр…', limit:'Лимит просмотров исчерпан до 00:00 UTC.',
    pending:'Ждём подтверждения. Позже откройте «Тёмные камни» снова, чтобы проверить баланс.',
    paid:'Просмотр подтверждён. Получен один Тёмный камень.', failed:'Видео недоступно. Попробуйте позже.',
  };
  return mode === 'ready' ? <>
    <button className="cx-primary" type="button" onClick={() => void watch()}>
      {en ? 'Watch video · +1 Dark Stone' : 'Смотреть видео · +1 Тёмный камень'}
    </button>
    <small>{en ? `Optional Monetag ad. Today: ${left} of 3 left. Reward after confirmation.`
      : `Реклама Monetag по желанию. Сегодня осталось ${left} из 3. Камень поступит после подтверждения.`}</small>
  </> : <p role="status">{messages[mode]}</p>;
}
