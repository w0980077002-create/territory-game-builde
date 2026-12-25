"""Existing unified scene + synthetic transport; never connects to player accounts."""
import json, threading, shutil, os
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'artifacts/cave-expedition/cloud-evidence'; OUT.mkdir(parents=True,exist_ok=True)
class Quiet(SimpleHTTPRequestHandler):
 def log_message(self,*args): pass
server=ThreadingHTTPServer(('127.0.0.1',0),partial(Quiet,directory=str(ROOT/'artifacts/cave-expedition')))
threading.Thread(target=server.serve_forever,daemon=True).start()
URL=f'http://127.0.0.1:{server.server_port}/cloud-fixture.html'
KEY='territory_cave_playtest_checkpoint_v1:fixture-account'
BANK='territory_cave_sandbox_v1:fixture-account'
def world(p): return p.evaluate('__caveDemo.world')
def ledger(p): return p.evaluate('JSON.parse(localStorage.getItem("cave-fixture-server"))')
def button(p,ru,en,lang): return p.get_by_role('button',name=en if lang=='en' else ru,exact=True)
def ready(p): p.wait_for_function('() => window.__caveDemo && window.__caveCloud.calls.includes("status")'); p.wait_for_timeout(150)
def tick(p,seconds=1): p.evaluate('(s)=>__caveDemo.step(s)',seconds); p.wait_for_timeout(20)
def travel(p,phase):
 for _ in range(160):
  if world(p)['phase']==phase: return
  tick(p,1)
 raise AssertionError((phase,world(p)['phase']))
def run_floor(p,lang,reloads=False):
 p.evaluate('__caveDemo.world.auto=true;__caveDemo.world.autoPotions=true')
 phases=set()
 for section in range(4):
  travel(p,'PORTAL_CHOICE')
  if reloads and section==1:
   p.reload();ready(p); assert world(p)['phase']=='PORTAL_CHOICE'; assert world(p)['paused']; button(p,'Продолжить путь','Continue',lang).click()
  p.locator('.cx-portals button').nth(section%3).click()
  # Capture one real mid-wave checkpoint and restore it, without skipping enemies.
  if reloads and section==0:
   travel(p,'FIGHT'); before=world(p); p.reload();ready(p); after=world(p)
   assert after['paused'] and after['kills']==before['kills']; button(p,'Продолжить путь','Continue',lang).click()
  for _ in range(700):
   w=world(p)
   if w['phase']=='BOSS':
    if not phases: p.screenshot(path=str(OUT/f'{lang}-{p.viewport_size["width"]}-boss.png'),animations='disabled')
    phases.add(w['bossPhase'])
    if reloads and len(phases)==1:
     before=w; p.reload();ready(p); assert world(p)['bossSpawned'] and world(p)['paused']; button(p,'Продолжить путь','Continue',lang).click(); reloads=False
   if w['phase'] in ['PORTAL_CHOICE','VICTORY','DEFEAT']: break
   tick(p,2)
  assert world(p)['phase']!='DEFEAT', 'real auto fight should be winnable for fixture hero'
 assert world(p)['phase']=='VICTORY', world(p)['phase']
 assert phases=={1,2,3},phases
 assert world(p)['kills']==sum(9+i%3 for i in range(4))+1
# Exercise the real CaveVideo component and authoritative fixture balance,
# never the provider SDK, a real postback, production or external services.
def late_video(browser,lang,width,initial='unpaid'):
 ctx=browser.new_context(viewport={'width':width,'height':740},is_mobile=True,has_touch=True)
 try:
  v=ctx.new_page(); errors=[];external=[]
  v.on('pageerror',lambda e:errors.append(str(e)))
  v.on('request',lambda r:external.append(r.url) if r.url.startswith(('https://','http://')) and not r.url.startswith(URL.rsplit('/',1)[0]+'/') else None)
  v.add_init_script("""{
    const t={calls:[],shows:0,paid:false,started:false,initial:INITIAL_STATE,id:'00000000-0000-4000-8000-000000000011'};
    window.__videoFixture=t;
    window.Telegram={WebApp:{initData:'fixture'}};
    window.show_123=async ({ymid})=>{if(ymid!==t.id)throw Error('attempt mismatch');t.shows++};
    window.__caveVideoMock=async(owner,action,id)=>{
      if(owner!=='fixture-account')throw Error('owner mismatch');
      t.calls.push(action);
      if(action==='status')return t.started&&!t.paid&&t.initial==='pending'?{state:'pending'}:{state:'ready',remaining:t.paid?2:3};
      if(action==='start'){if(t.started)throw Error('new ad forbidden in this test');t.started=true;return {state:'started',attempt:t.id,zone:'123'}}
      if(id!==t.id)throw Error('receipt mismatch');
      if(action==='done'||action==='check')return {state:t.paid?'paid':t.initial};
      throw Error('unexpected action '+action);
    };
  }""".replace('INITIAL_STATE',json.dumps(initial)))
  v.goto(URL+'?lang='+lang);ready(v)
  v.locator('.cx-cloud-progress button').first.click()
  watch=button(v,'Смотреть видео · награда при подтверждении','Watch video · reward if confirmed',lang)
  watch.wait_for();watch.click()
  unpaid='Сеть не засчитала просмотр, камень не начислен.' if lang=='ru' else 'The ad network did not validate this view. No Dark Stone was awarded.'
  paid='Просмотр подтверждён. Награда начислена.' if lang=='ru' else 'View confirmed. Dark Stone reward credited.'
  pending='Ждём подтверждения сети. Камень выдаётся только за подтверждённый оплачиваемый просмотр.' if lang=='ru' else 'Waiting for ad network confirmation. A stone is awarded only for an eligible view.'
  v.get_by_text(unpaid if initial=='unpaid' else pending,exact=True).wait_for()
  if initial=='unpaid':
   button(v,'Проверить статус награды','Check reward status',lang).click()
   watch.wait_for()
   assert v.get_by_text(unpaid,exact=True).is_visible(), 'unpaid remains explicit when new start is available'
  assert v.locator('.cx-camp').get_by_text('◆ 50',exact=True).is_visible()
  assert v.evaluate('__videoFixture.shows===1')
  # Simulate the trusted store settling that same receipt later. Still on the
  # same open panel; the UI must read the receipt and balance, not replay SDK.
  v.evaluate("""()=>{const t=__videoFixture;t.paid=true;
    const s=JSON.parse(localStorage.getItem('cave-fixture-server')||'{"completed_stage":0,"unlocked_stage":1,"dark_stones":50,"runs":{}}');
    s.dark_stones++;localStorage.setItem('cave-fixture-server',JSON.stringify(s));}""")
  button(v,'Проверить статус награды','Check reward status',lang).click()
  v.get_by_text(paid,exact=True).wait_for()
  v.locator('.cx-camp').get_by_text('◆ 51',exact=True).wait_for()
  watch.wait_for()
  assert v.evaluate('__videoFixture.shows===1 && __videoFixture.calls.filter(x=>x==="start").length===1 && __videoFixture.calls.includes("check")')
  assert v.evaluate('document.documentElement.scrollWidth<=innerWidth')
  assert not errors,errors
  assert not external,external
 finally:
  ctx.close()
reports=[]
with sync_playwright() as pw:
 browser=pw.chromium.launch(headless=True,executable_path=os.getenv('CAVE_BROWSER') or shutil.which('chromium') or shutil.which('chromium-browser'),args=['--no-sandbox'])
 for lang in ['ru','en']:
  for width in [320,360,390,430]:
   if os.getenv('CAVE_CASE') and os.getenv('CAVE_CASE')!=f'{lang}-{width}': continue
   late_video(browser,lang,width)
   if lang=='ru' and width==320: late_video(browser,lang,width,'pending')
   ctx=browser.new_context(viewport={'width':width,'height':740},is_mobile=True,has_touch=True)
   p=ctx.new_page(); errors=[];p.on('pageerror',lambda e:errors.append(str(e)))
   p.goto(URL+'?lang='+lang);ready(p)
   assert p.evaluate('!localStorage.getItem("'+BANK+'")'),'no fake starter kit in an account'
   for ru,en in [('Тёмных камней','Dark Stones')]:
    p.locator('.cx-cloud-progress button').first.click(); assert p.locator('.cx-panel').is_visible(); button(p,'← В бой','← To battle',lang).click()
   for ru,en in [('Этажи пещеры','Cave floors'),('Снаряжение','Equipment'),('Благословения','Blessings'),('Фонд','Fund')]:
    button(p,ru,en,lang).click(); assert p.locator('.cx-panel').is_visible()
    assert p.evaluate('document.documentElement.scrollWidth<=innerWidth')
    p.wait_for_timeout(250); p.screenshot(path=str(OUT/f'{lang}-{width}-{en.split()[0]}.png'),animations='disabled')
    button(p,'← В бой','← To battle',lang).click()
   # The optional video is visible at the entrance, only while the server offers one. Opening it never starts an ad.
   v=ctx.new_page(); v.on('pageerror',lambda e:errors.append(str(e)))
   v.add_init_script("window.Telegram={WebApp:{initData:'fixture'}};window.__caveVideoState={state:'ready',remaining:2}")
   v.goto(URL+'?lang='+lang);ready(v)
   shortcut=v.get_by_test_id('cave-video-shortcut'); shortcut.wait_for()
   assert shortcut.bounding_box()['height']>=43.9
   assert v.evaluate('document.documentElement.scrollWidth<=innerWidth')
   entry=button(v,'В путь →','Set out →',lang); assert entry.bounding_box()['y']>=shortcut.bounding_box()['y']+44
   v.screenshot(path=str(OUT/f'{lang}-{width}-video.png'),animations='disabled')
   shortcut.click(); assert v.locator('.cx-panel').is_visible()
   button(v,'Смотреть видео · награда при подтверждении','Watch video · reward if confirmed',lang).wait_for()
   v.evaluate("window.__caveVideoState={state:'limit'}"); button(v,'← В бой','← To battle',lang).click()
   v.wait_for_timeout(150); assert shortcut.count()==0
   # Without a stone the refusal leads to the place that explains how to get one.
   saved=v.evaluate("localStorage.getItem('cave-fixture-server')")
   v.evaluate("localStorage.setItem('cave-fixture-server',JSON.stringify({completed_stage:0,unlocked_stage:1,dark_stones:0,runs:{}}))")
   v.reload();ready(v); entry.click(); v.get_by_test_id('cave-get-stones').click()
   assert v.locator('.cx-panel').is_visible() and ledger(v)['runs']=={}
   v.evaluate("(s)=>s===null?localStorage.removeItem('cave-fixture-server'):localStorage.setItem('cave-fixture-server',s)",saved)
   v.close()
   # Telegram fullscreen draws its own buttons over the top of the page.
   p.evaluate("()=>{const s=document.documentElement.style;s.setProperty('--territory-top-inset','84px');s.setProperty('--territory-bottom-inset','24px')}")
   p.locator('.cx-cloud-progress button').first.click(); back=button(p,'← В бой','← To battle',lang)
   p.wait_for_timeout(250); p.screenshot(path=str(OUT/f'{lang}-{width}-fullscreen.png'),animations='disabled')
   box=back.bounding_box(); assert box['y']>=84,box
   panel=p.locator('.cx-panel').bounding_box(); nav=p.locator('.cx-native-nav').bounding_box()
   assert panel['y']==0 and panel['y']+panel['height']<=nav['y']+1,(panel,nav)
   back.click()
   p.evaluate("()=>{const s=document.documentElement.style;s.removeProperty('--territory-top-inset');s.removeProperty('--territory-bottom-inset')}")
   if width==320:
    p.set_viewport_size({'width':320,'height':568})
    assert p.evaluate('document.documentElement.scrollWidth<=innerWidth')
    p.screenshot(path=str(OUT/f'{lang}-320-short-entrance.png'),animations='disabled')
    p.set_viewport_size({'width':width,'height':740})
   p.evaluate('__caveCloud.failStartAfterCommit=true')
   button(p,'В путь →','Set out →',lang).click(); p.wait_for_timeout(200)
   assert ledger(p)['dark_stones']==49
   p.reload();ready(p); assert world(p)['paused']; assert ledger(p)['dark_stones']==49
   button(p,'Продолжить путь','Continue',lang).click()
   p.wait_for_timeout(1100)
   if width==320 and lang=='ru':
    # Production-style account: rotating an active floor must safely pause,
    # journal its checkpoint and never auto-resume on return to portrait.
    assert not world(p)['paused']
    p.set_viewport_size({'width':740,'height':320})
    p.wait_for_timeout(250)
    assert world(p)['paused'], 'Cave must pause when a phone turns landscape'
    assert p.evaluate('(key)=>!!localStorage.getItem(key)',KEY), 'Rotate must preserve checkpoint'
    paused_time=world(p)['time']
    p.set_viewport_size({'width':320,'height':740})
    p.wait_for_timeout(250)
    assert world(p)['paused'] and world(p)['time']==paused_time, 'Portrait must not auto-resume'
    button(p,'Продолжить путь','Continue',lang).click()
    assert not world(p)['paused']
   assert p.locator('[aria-label="'+('Уровень героя 23' if lang=='ru' else 'Hero level 23')+'"]').count()==1
   assert world(p)['maxHp']==1620 and world(p)['attackBonus']==60 and world(p)['defenseBonus']==45
   p.evaluate('__caveCloud.failFinishAfterCommit=true')
   run_floor(p,lang,reloads=width==320 and lang=='ru')
   p.wait_for_timeout(300)
   assert ledger(p)['completed_stage']==1
   p.reload();ready(p);p.wait_for_timeout(300)
   assert ledger(p)['dark_stones']==49 and ledger(p)['unlocked_stage']==2
   bank=p.evaluate('JSON.parse(localStorage.getItem("'+BANK+'"))');assert bank['playtestWins']==1
   p.reload();ready(p);p.wait_for_timeout(300)
   assert p.evaluate('JSON.parse(localStorage.getItem("'+BANK+'")).playtestWins')==1
   p.screenshot(path=str(OUT/f'{lang}-{width}-victory.png'))
   button(p,'К входному порталу','Back to entrance',lang).click()
   button(p,'Этажи пещеры','Cave floors',lang).click();p.locator('.cx-floor-picker button').nth(0).click()
   run_floor(p,lang);p.wait_for_timeout(250)
   assert ledger(p)['completed_stage']==1 and ledger(p)['unlocked_stage']==2 and ledger(p)['dark_stones']==48
   assert p.evaluate('JSON.parse(localStorage.getItem("'+BANK+'")).playtestWins')==2
   # An offline exit journals the loss and keeps the checkpoint until retry.
   button(p,'К входному порталу','Back to entrance',lang).click()
   button(p,'В путь →','Set out →',lang).click();p.wait_for_timeout(160)
   p.evaluate('__caveCloud.failFinishBeforeCommit=true')
   button(p,'Пауза','Pause',lang).click();button(p,'К входному порталу','Back to entrance',lang).click();p.wait_for_timeout(180)
   assert world(p)['phase']=='DEFEAT' and ledger(p)['dark_stones']==47
   p.reload();ready(p);p.wait_for_timeout(180)
   assert ledger(p)['dark_stones']==48 and world(p)['phase']=='DEFEAT'
   # New UUID after a confirmed loss, a burst of taps must debit once.
   button(p,'К входному порталу','Back to entrance',lang).click()
   p.locator('.cx-lobby .cx-primary').evaluate('e=>{e.click();e.click();e.click()}');p.wait_for_timeout(180)
   assert ledger(p)['dark_stones']==47
   # A second device has no local checkpoint and sees the same active server run.
   second=ctx.new_page();second.on('dialog',lambda d:d.accept())
   second.add_init_script('''{const original=Storage.prototype.getItem;Storage.prototype.getItem=function(k){if(k==='''+json.dumps(KEY)+''')return null;return original.call(this,k)}}''')
   second.goto(URL+'?lang='+lang);ready(second)
   button(second,'Закрыть старый забег · вернуть камень','Close old run · refund Stone',lang).click();second.wait_for_timeout(180)
   assert ledger(second)['dark_stones']==48
   second.close()
   button(p,'Пауза','Pause',lang).click();button(p,'К входному порталу','Back to entrance',lang).click();p.wait_for_timeout(180)
   assert ledger(p)['dark_stones']==48,'first receipt wins; no repeated refund'
   if lang=='ru' and width==320:
    # A late ACK from a screen closed by SPA navigation cannot overwrite a later run's checkpoint.
    if world(p)['phase']!='LOBBY': button(p,'К входному порталу','Back to entrance',lang).click()
    button(p,'В путь →','Set out →',lang).click();p.wait_for_timeout(150)
    p.evaluate('__caveCloud.finishDelay=800')
    button(p,'Пауза','Pause',lang).click();button(p,'К входному порталу','Back to entrance',lang).click()
    p.wait_for_timeout(100);p.evaluate('__caveDemo.unmount()')
    p.evaluate('(key)=>localStorage.setItem(key,"newer-checkpoint-sentinel")',KEY)
    p.wait_for_timeout(950)
    assert p.evaluate('(key)=>localStorage.getItem(key)',KEY)=='newer-checkpoint-sentinel'
   assert not errors,errors
   reports.append({'language':lang,'width':width,'full_floor':True,'boss_phases':[1,2,3],'lost_start_response':True,'lost_finish_response':True,'repeat_farm':True,'offline_exit':True,'double_tap':True,'second_device':True,'no_page_errors':True,'late_video_receipt_without_replay':True})
   print('PASS',lang,width,'real full floor, replay, lost start/finish response, reload, floor farm, windows, hero stats',flush=True)
   ctx.close()
 browser.close()
server.shutdown()
(OUT/'report.json').write_text(json.dumps(reports,ensure_ascii=False,indent=2))
