"""Real stage1 components/CSS; offline UI fixtures only, no real accounts or rewards."""
from pathlib import Path
from urllib.parse import urlparse
import json
import re
import shutil
from playwright.sync_api import sync_playwright, expect
ROOT=Path(__file__).resolve().parents[2]
OUT=Path('/tmp/territory-stage1-ui');OUT.mkdir(exist_ok=True)
ORIGIN='http://127.0.0.1:4173'
report={'environment':'Chromium headless, actual production React components and CSS, offline UI fixtures','physical_telegram_device':False,'viewports':[],'clan_transfer':[],'clan_hq':[],'screenshots':[],'errors':[]}
def serve(route):
    route.fulfill(body=Path('/tmp/territory-stage1-preview.html').read_bytes(),content_type='text/html')
def load(browser,width,height,screen,member=False,english=False,mobile=False,clan_scenario=None):
    page=browser.new_page(viewport={'width':width,'height':height},is_mobile=mobile,has_touch=mobile)
    page.route(ORIGIN+'/**',serve)
    page.route('https://**/*',lambda route:route.abort())
    page.on('pageerror',lambda error:report['errors'].append(str(error)))
    if english:page.add_init_script("localStorage.setItem('territory-language','en')")
    if clan_scenario:
        # Record scroll destinations while preserving the browser's native navigation.
        page.add_init_script("""window.__clanScrollTargets=[];const original=Element.prototype.scrollIntoView;
            Element.prototype.scrollIntoView=function(...args){window.__clanScrollTargets.push(this.id);return original.apply(this,args)};""")
    page.goto(ORIGIN+'/?screen='+screen+('&member=1' if member else '')+('&clanScenario='+clan_scenario if clan_scenario else ''))
    page.wait_for_timeout(150)
    return page

def check(page,label):
    assert page.locator('.viking-screen').count()==1, f'{label}: missing real-route wooden style marker'
    assert page.locator('.viking-screen').evaluate("el=>getComputedStyle(el).color")!='rgb(0, 0, 0)', f'{label}: unreadable themed text'
    if not page.evaluate('document.documentElement.scrollWidth<=innerWidth'):
        overflowing=page.evaluate("[...document.querySelectorAll('main *')].filter(el=>el.getBoundingClientRect().right>innerWidth+1).map(el=>({tag:el.tagName,classes:el.className,text:el.textContent.slice(0,100),rect:el.getBoundingClientRect().toJSON()}))")
        page.screenshot(path=str(OUT/(label+'-overflow.png')),full_page=True)
        raise AssertionError(f'{label}: document overflow {overflowing}')
    wide=page.evaluate("""[...document.querySelectorAll('main input,main select,main button')].filter(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&!el.classList.contains('sr-only')&&(r.x<0||r.right>innerWidth+1)}).map(el=>({tag:el.tagName,text:el.textContent,placeholder:el.placeholder,rect:el.getBoundingClientRect().toJSON()}))""")
    assert not wide,f'{label}: clipped controls {wide}'
    assert not page.locator('[role=alert]').count(),f'{label}: unexpected alert'

def shot(page,name):
    page.screenshot(path=str(OUT/(name+'.jpg')),full_page=True,type='jpeg',quality=80)
    report['screenshots'].append(name+'.jpg')
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=shutil.which('chromium') or shutil.which('google-chrome'),headless=True,args=['--no-sandbox'])
    # Isolated land UI: actual component and CSS, no live RPC or controls.
    for width,height in [(320,640),(360,740),(390,844),(430,740)]:
        for english in (False,True):
            page=load(browser,width,height,'clan-land',english=english,mobile=True)
            expect(page.get_by_role('heading',name='Clan lands' if english else 'Клановые владения')).to_be_visible()
            expect(page.get_by_role('heading',name='Land contest history' if english else 'История борьбы за земли')).to_be_visible()
            expect(page.get_by_text('Land captured by challenger' if english else 'Земля перешла претенденту',exact=True)).to_be_visible()
            expect(page.get_by_text('Both sides accepted' if english else 'Обе стороны подтвердили',exact=False)).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),f'clan-land horizontal overflow {width}'
            assert page.locator('main button,main a,main form').count()==0
            assert page.evaluate('window.__uiCalls.length===0')
            shot(page,f'clan-land-{width}-'+('en' if english else 'ru'))
            page.close()
            invalid=load(browser,width,height,'clan-land-invalid',english=english,mobile=True)
            expect(invalid.get_by_text('Ownership data unavailable' if english else 'Данные владений недоступны',exact=True)).to_be_visible()
            expect(invalid.get_by_text('History unavailable' if english else 'История недоступна',exact=True)).to_be_visible()
            assert invalid.evaluate('document.documentElement.scrollWidth<=innerWidth')
            assert invalid.locator('main button,main a,main form').count()==0
            invalid.close()
    # Expansion preview: no interactive controls/API; actual RU/EN responsive component.
    for width,height in [(320,640),(360,740),(390,844),(430,740)]:
        for english in (False,True):
            page=load(browser,width,height,'clan-expansion',english=english,mobile=True)
            expect(page.get_by_role('heading',name='Strategic map' if english else 'Стратегическая карта')).to_be_visible()
            expect(page.get_by_role('heading',name='Territorial hall of fame' if english else 'Зал славы территорий')).to_be_visible()
            expect(page.get_by_role('heading',name='Clan diplomacy' if english else 'Клановая дипломатия')).to_be_visible()
            expect(page.get_by_role('heading',name='Land fortifications' if english else 'Укрепления земель')).to_be_visible()
            expect(page.get_by_role('heading',name='Territorial season' if english else 'Территориальный сезон')).to_be_visible()
            expect(page.get_by_text('Points: 6' if english else 'Очки: 6',exact=True)).to_be_visible()
            expect(page.get_by_role('heading',name='Season clan objectives' if english else 'Цели клана на сезон')).to_be_visible()
            expect(page.get_by_role('progressbar',name='Distinct rivals' if english else 'Разные соперники')).to_have_attribute('aria-valuenow','2')
            expect(page.get_by_role('heading',name='Clan achievements' if english else 'Клановые достижения')).to_be_visible()
            expect(page.get_by_text('Fortress master' if english else 'Мастер крепостей',exact=True)).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            assert page.locator('main button,main a,main form').count()==0
            assert page.evaluate('window.__uiCalls.length===0')
            shot(page,f'clan-expansion-{width}-'+('en' if english else 'ru'))
            page.close()
            invalid=load(browser,width,height,'clan-expansion-invalid',english=english,mobile=True)
            expect(invalid.get_by_text('Data unavailable' if english else 'Данные недоступны',exact=True)).to_be_visible()
            invalid.close()
    # Isolated workshop: every local preview is safe and no purchase is sent.
    for width,height in [(320,640),(360,740),(390,844),(430,740)]:
        for english in (False,True):
            page=load(browser,width,height,'clan-style',english=english,mobile=True)
            expect(page.get_by_role('heading',name='Clan workshop' if english else 'Мастерская клана')).to_be_visible()
            before=page.evaluate('window.__uiCalls?.length ?? 0')
            choice=page.get_by_role('button',name=re.compile('Sun banner' if english else 'Солнечное знамя'))
            expect(choice).to_contain_text('100 Stars')
            choice.click()
            expect(choice).to_have_attribute('aria-pressed','true')
            page.get_by_role('button',name='Restore current appearance' if english else 'Вернуть текущее оформление').click()
            expect(choice).to_have_attribute('aria-pressed','false')
            expect(page.get_by_text('Purchases unavailable in test mode' if english else 'Покупки недоступны в тестовом режиме',exact=True)).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            assert page.evaluate('window.__uiCalls?.length ?? 0')==before
            shot(page,f'clan-style-{width}-'+('en' if english else 'ru'))
            page.close()
            invalid=load(browser,width,height,'clan-style-invalid',english=english,mobile=True)
            expect(invalid.get_by_text('Appearance data unavailable' if english else 'Данные оформления недоступны',exact=True)).to_be_visible()
            invalid.close()
    # Combined release review: all three staged feature surfaces coexist without live calls.
    for width,height in [(320,640),(390,844)]:
        for english in (False,True):
            page=load(browser,width,height,'clan-release-review',english=english,mobile=True)
            expect(page.get_by_role('heading',name='Clan lands' if english else 'Клановые владения')).to_be_visible()
            expect(page.get_by_role('heading',name='Clan diplomacy' if english else 'Клановая дипломатия')).to_be_visible()
            expect(page.get_by_role('heading',name='Clan workshop' if english else 'Мастерская клана')).to_be_visible()
            choice=page.get_by_role('button',name=re.compile('Sun banner' if english else 'Солнечное знамя'))
            choice.click()
            expect(choice).to_have_attribute('aria-pressed','true')
            expect(page.get_by_text('Land captured by challenger' if english else 'Земля перешла претенденту',exact=True)).to_be_visible()
            expect(page.get_by_text('Purchases unavailable in test mode' if english else 'Покупки недоступны в тестовом режиме',exact=True)).to_be_visible()
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            assert page.evaluate('window.__uiCalls.length===0')
            shot(page,f'clan-release-review-{width}-'+('en' if english else 'ru'))
            page.close()
    # Real workshop mount with an explicitly synthetic authenticated catalog (no payment capability).
    for english in (False,True):
        page=load(browser,320,640,'clan-live-style',member=True,english=english,mobile=True)
        expect(page.get_by_role('heading',name='Clan workshop' if english else 'Мастерская клана')).to_be_visible()
        expect(page.get_by_text('New purchases are currently closed.' if english else 'Новые покупки пока закрыты.')).to_be_visible()
        assert page.get_by_role('button',name=re.compile('Buy ·|Купить ·')).count()==0
        for en_name,ru_name,target in [('Iron frame','Железная рамка','clan-applied-crest'),('Frontier banner','Знамя рубежей','clan-applied-banner'),('Stone capital','Каменная столица','clan-applied-capital')]:
            choice=page.get_by_role('button',name=re.compile(en_name if english else ru_name))
            choice.click()
            expect(page.get_by_test_id(target)).to_have_count(0)
            choice.locator('..').get_by_role('button',name='Equip' if english else 'Установить',exact=True).click()
            expect(page.get_by_text('Appearance saved.' if english else 'Оформление сохранено.')).to_be_visible()
            expect(page.get_by_test_id(target)).to_contain_text(en_name if english else ru_name)
        assert page.evaluate("window.__uiCalls.filter(c=>c.name==='style_select').length===3")
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        page.close()
    # HQ acceptance: the real component reads fixture RPC data; navigation must never mutate it.
    scenarios = [
        ('war', 'Go to war', 'К войне', 'clan-war', '3/5'),
        ('spent', 'Go to boss', 'К боссу', 'clan-boss', '0/5'),
        ('reward', 'View rewards', 'К наградам', 'clan-boss-rewards', '3/5'),
    ]
    for width,height in [(320,640),(360,740),(390,844),(430,740)]:
        for english in (False,True):
            for scenario,en_action,ru_action,target,war_count in scenarios:
                page=load(browser,width,height,'clan',member=True,english=english,mobile=True,clan_scenario=scenario)
                hq=page.get_by_test_id('clan-next-step')
                progress=hq.get_by_test_id('clan-daily-progress')
                expect(progress).to_be_visible()
                expect(progress.get_by_text('0/1',exact=True)).to_be_visible()
                expect(progress.get_by_text('4',exact=True)).to_be_visible()
                expect(progress.get_by_text(war_count,exact=True)).to_be_visible()
                expect(progress).to_contain_text('War strikes left' if english else 'Ударов в войне осталось')
                action=hq.get_by_role('button',name=en_action if english else ru_action,exact=True)
                expect(action).to_be_visible()
                assert action.evaluate('el=>el.getBoundingClientRect().height>=44')
                check(page,f'clan-hq-{scenario}-{width}')
                # Ignore read-only refreshes; assert no mutation call is introduced.
                before=page.evaluate("window.__uiCalls.filter(c=>!['directory','clan_state'].includes(c.name))")
                action.tap()
                expect(page.locator('#'+target)).to_be_visible()
                assert page.evaluate('window.__clanScrollTargets.at(-1)') == target
                assert page.evaluate("window.__uiCalls.filter(c=>!['directory','clan_state'].includes(c.name))") == before
                report['clan_hq'].append({'width':width,'language':'en' if english else 'ru','scenario':scenario,'target':target,'navigation_only':True})
                page.close()
    for width,height in [(320,640),(360,740),(390,844),(430,740)]:
        for english in (False,True):
            page=load(browser,width,height,'clan',member=True,english=english,mobile=True)
            transfer=page.get_by_role('button',name='Transfer leadership' if english else 'Передать лидерство',exact=True)
            dialog=page.get_by_role('dialog',name='Transfer leadership' if english else 'Передать лидерство',exact=True)
            transfer.tap()
            expect(dialog).to_be_visible()
            expect(dialog).to_contain_text('Эйрик')
            expect(dialog).to_contain_text('You will become an officer.' if english else 'Ты станешь офицером.')
            assert dialog.evaluate("""el=>{
                const rect=el.getBoundingClientRect();
                return rect.left>=0&&rect.right<=innerWidth&&rect.top>=0&&rect.bottom<=innerHeight
                    &&Math.abs(rect.top-(innerHeight-rect.bottom))<=1
                    &&el.scrollWidth<=el.clientWidth&&el.scrollHeight<=el.clientHeight;
            }"""), f'{width}px: transfer dialog is clipped or off-center'
            check(page,f'clan-transfer-{width}')
            screenshot=f'clan-transfer-{"en" if english else "ru"}-{width}.jpg'
            page.screenshot(path=str(OUT/screenshot),type='jpeg',quality=80)
            report['screenshots'].append(screenshot)
            cancel=dialog.get_by_role('button',name='Cancel' if english else 'Отмена',exact=True)
            expect(cancel).to_be_focused()
            cancel.tap()
            expect(dialog).to_have_count(0)
            transfer.click()
            page.keyboard.press('Escape')
            expect(dialog).to_have_count(0)
            assert page.evaluate("window.__uiCalls.filter(c=>c.name==='clanTransfer').length") == 0
            transfer.click()
            confirm=dialog.get_by_role('button',name='Confirm' if english else 'Подтвердить',exact=True)
            confirm.evaluate("button=>{button.click();button.click()}")
            expect(dialog).to_have_count(0)
            recipient=page.get_by_text('Эйрик',exact=True).locator('..')
            expect(recipient).to_contain_text(re.compile('Leader' if english else 'Глава'))
            old_leader=page.get_by_text('Рагнар',exact=False).filter(has_text='(you)' if english else '(ты)')
            expect(old_leader.locator('..')).to_contain_text('Officer' if english else 'Офицер')
            expect(transfer).to_have_count(0)
            assert page.evaluate("window.__uiCalls.filter(c=>c.name==='clanTransfer')") == [
                {'name':'clanTransfer','args':['friend']}
            ]
            assert page.evaluate("window.__uiCalls.at(-1).name") == 'clan_state'
            report['clan_transfer'].append({'width':width,'height':height,'language':'en' if english else 'ru'})
            page.close()
    for width,height in [(320,640),(390,844),(430,740)]:
        page=load(browser,width,height,'clan')
        try:
            expect(page.get_by_role('heading',name='Клан',exact=True)).to_be_visible()
        except AssertionError as exc:
            raise AssertionError(f'Clan fixture did not render: page errors={report["errors"]}, body={page.locator("body").inner_text()[:1500]}') from exc
        check(page,f'clan-home-{width}')
        page.get_by_role('button',name='Рейтинг кланов',exact=True).click()
        expect(page.get_by_role('heading',name='Рейтинг кланов',exact=True)).to_be_visible()
        expect(page.get_by_text('Северные волки',exact=False)).to_be_visible()
        check(page,f'clan-rankings-{width}');shot(page,f'clan-rankings-{width}')
        page=load(browser,width,height,'clan')
        page.get_by_role('button',name='Найти клан',exact=True).first.click()
        page.get_by_placeholder('Название клана или тег…').fill('Север')
        page.get_by_role('button',name='Найти',exact=True).click()
        fit=page.get_by_role('button',name='Подходят по уровню и местам',exact=True)
        expect(fit).to_be_visible()
        expect(page.get_by_text('Активны за 5 мин: 2',exact=True)).to_be_visible()
        before=page.evaluate("window.__uiCalls.length")
        fit.click()
        expect(fit).to_have_attribute('aria-pressed','true')
        expect(page.get_by_text('1/1 результатов поиска',exact=True)).to_be_visible()
        assert page.evaluate("window.__uiCalls.length")==before,'Local filtering must not send an RPC'
        page.get_by_role('button',name='Подать заявку',exact=True).click()
        expect(page.get_by_role('button',name='Отменить заявку',exact=True)).to_be_visible()
        check(page,f'clan-search-{width}');shot(page,f'clan-search-{width}')
        page=load(browser,width,height,'clan')
        page.get_by_role('button',name='Принять',exact=True).click()
        expect(page.get_by_role('heading',name='Заявки и приглашения')).to_be_visible()
        expect(page.get_by_test_id('clan-member-contribution').first).to_contain_text('Вклад:')
        expect(page.get_by_test_id('clan-member-contribution').first).to_contain_text('10 очков')
        page.get_by_role('button',name='Принять',exact=True).click()
        expect(page.get_by_text('Бьёрн · 22')).to_have_count(0)
        page.get_by_placeholder('Имя игрока (от 2 символов)').fill('Хара')
        page.get_by_role('button',name='Найти',exact=True).click()
        page.get_by_role('button',name='Пригласить',exact=True).click()
        expect(page.get_by_text('Харальд · 28')).to_have_count(0)
        page.get_by_placeholder('Написать сообщение…').fill('Вперёд, воины!')
        page.get_by_placeholder('Написать сообщение…').press('Enter')
        expect(page.get_by_text('Вперёд, воины!',exact=True)).to_be_visible()
        check(page,f'clan-detail-{width}');shot(page,f'clan-detail-{width}')
        assert page.evaluate("window.__uiCalls.some(c=>c.name==='accept_invite')&&window.__uiCalls.some(c=>c.name==='invite_player')&&window.__uiCalls.some(c=>c.name==='chat_send')")
        # Capital is the real screen, with isolated fixture RPCs.
        capital=page.get_by_test_id('clan-capital')
        expect(capital).to_be_visible()
        upgrade=capital.get_by_role('button',name='Улучшить: Зал',exact=True)
        upgrade.click()
        dialog=capital.get_by_role('dialog',name='Подтверждение улучшения')
        expect(dialog).to_contain_text('2400')
        expect(dialog).to_contain_text('60 очков')
        # Real clans have six buildings: the card must not open below the screen.
        expect(dialog).to_be_in_viewport(ratio=1)
        dialog.get_by_role('button',name='Отмена',exact=True).click()
        expect(dialog).to_have_count(0)
        assert page.evaluate("window.__uiCalls.filter(c=>c.name==='clanBuildingUpgrade').length")==0
        upgrade.click()
        dialog.get_by_role('button',name='Подтвердить',exact=True).click()
        expect(capital).to_be_visible()
        assert page.evaluate("window.__uiCalls.filter(c=>c.name==='clanBuildingUpgrade')")==[{'name':'clanBuildingUpgrade','args':['clan1','hall']}]
        check(page,f'clan-capital-{width}');shot(page,f'clan-capital-{width}')
        capital.get_by_role('button',name='Улучшить: Кузница',exact=True).click()
        expect(dialog).to_contain_text('Сначала улучши Зал до 3 уровня.')
        expect(dialog.get_by_role('button',name='Подтвердить',exact=True)).to_be_disabled()
        for scenario in ('poor','refused'):
            page=load(browser,width,height,'clan&member=1&clanScenario='+scenario)
            capital=page.get_by_test_id('clan-capital')
            capital.get_by_role('button',name='Улучшить: Зал',exact=True).click()
            confirm=capital.get_by_role('button',name='Подтвердить',exact=True)
            if scenario=='poor':
                expect(capital.get_by_role('dialog')).to_contain_text('В казне не хватает: 1400 золота.')
                expect(confirm).to_be_disabled()
            else:
                confirm.click()
                expect(page.get_by_role('alert')).to_have_text('В казне клана не хватает золота или очков.')
                expect(capital).to_be_visible()
        page=load(browser,width,height,'auction')
        expect(page.get_by_role('heading',name='Аукционный дом')).to_be_visible()
        page.get_by_label('Поиск предмета или продавца').fill('Секира')
        page.get_by_label('Редкость',exact=True).select_option('epic')
        page.get_by_label('Сортировка',exact=True).select_option('price_asc')
        page.get_by_role('button',name='Найти',exact=True).click()
        assert page.evaluate("window.__uiCalls.some(c=>c.name==='auction_overview'&&c.args.search==='Секира'&&c.args.rarity==='epic'&&c.args.sort==='price_asc')")
        check(page,f'auction-lots-{width}');shot(page,f'auction-lots-{width}')
        page.get_by_role('tab',name='Мои лоты',exact=True).click()
        expect(page.get_by_role('heading',name='Выставить предмет мастера')).to_be_visible()
        check(page,f'auction-mine-{width}')
        page.get_by_role('tab',name='История',exact=True).click()
        expect(page.get_by_role('heading',name='История сделок')).to_be_visible()
        expect(page.get_by_text('Комиссия: 100 · Получено: 900')).to_be_visible()
        check(page,f'auction-history-{width}')
        # Standalone championship is paused in player navigation, but the
        # retained component must still render the shared read-only Arena board.
        page=load(browser,width,height,'season')
        expect(page.get_by_role('heading',name='Недельный чемпионат')).to_be_visible()
        expect(page.get_by_role('heading',name='ТОП-50 АРЕНЫ')).to_be_visible()
        page.get_by_role('button',name='Посмотреть награды ТОП-50').click()
        prize=page.get_by_role('dialog',name='Награды ТОП-50 Арены')
        expect(prize).to_be_visible()
        expect(prize.get_by_text('Текущее место в таблице не гарантирует приз.',exact=False)).to_be_visible()
        prize.get_by_role('button',name='Закрыть',exact=True).click()
        check(page,f'season-{width}');shot(page,f'season-{width}')
        report['viewports'].append({'width':width,'height':height,'clan_search_application_invite_chat':True,'auction_filters_history':True,'paused_season_shared_arena_board':True})
    assert not report['errors'],report['errors']
    browser.close()
(OUT/'verification.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
print(json.dumps(report,ensure_ascii=False,indent=2))
