"""Offline campaign/trial UI: actual React screen, simulated combat and transport."""
import os, threading, shutil
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright
class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        asset=os.path.join(os.getcwd(),'public',path.lstrip('/').split('?')[0])
        return asset if os.path.isfile(asset) else super().translate_path(path)
    def log_message(self,*args): pass

def check_first_session(page, url, lang):
    # Real App navigation. Only the combat result and drop are injected here.
    page.goto(url + '?first-session')
    enemy = page.get_by_test_id('city-enemy-slot')
    enemy.wait_for()
    initial = page.evaluate('window.__journey()')
    assert initial['wins'] == initial['inBag'] == 0
    current = page.locator('.nav-btn[aria-current="page"]')
    assert current.is_enabled()
    enemy.tap()
    first = page.get_by_test_id('fixture-first-fight')
    assert first.inner_text() == 'stage'
    assert first.get_attribute('data-enemy') == initial['next']
    paid = dict(initial, stones=initial['stones'] - initial['cost'])
    assert page.evaluate('window.__journey()') == paid
    assert current.is_disabled()
    first.tap()
    open_gear = page.get_by_test_id('battle-open-equipment')
    open_gear.wait_for()
    assert current.is_enabled()
    before = page.evaluate('window.__journey()')
    assert before['stones'] == paid['stones'] and before['next'] != initial['next']
    assert before['wins'] == 1 and before['inBag'] == 1 and before['next']
    assert before['stones'] >= 2 * before['cost'] > 0
    open_gear.tap()
    page.locator('.gear-bag-tile').tap()
    assert page.evaluate('window.__journey()') == before
    page.locator('.gear-action-equip').tap()
    equipped = page.evaluate('window.__journey()')
    assert equipped['weapon'] == 'fixture-sword' and equipped['inBag'] == 0
    assert equipped['attack'] > before['attack']
    for key in ('stones', 'next', 'wins'):
        assert equipped[key] == before[key]

    page.get_by_test_id('equipment-campaign-return').get_by_role('button').tap()
    fight = page.locator('.journey-encounter').get_by_role('button', name='Fight' if lang=='en' else 'Бой')
    fight.wait_for()
    stats = page.get_by_test_id('battle-preparation-journey').inner_text()
    assert ('Attack: ' if lang == 'en' else 'Атака: ') + str(equipped['attack']) in stats
    assert page.evaluate('window.__journey()') == equipped
    assert page.get_by_test_id('fixture-fight').count() == 0
    # Dispatch both clicks in the same task before React can replace the button.
    fight.evaluate('(button) => { button.click(); button.click() }')
    combat = page.get_by_test_id('fixture-fight')
    assert combat.inner_text() == 'stage'
    assert current.is_disabled()
    assert combat.get_attribute('data-enemy') == before['next']
    assert page.evaluate('window.__journey()') == dict(equipped, stones=before['stones']-before['cost'])


server=ThreadingHTTPServer(('127.0.0.1',0),partial(Handler,directory='/tmp'))
threading.Thread(target=server.serve_forever,daemon=True).start()
journey_url = f'http://127.0.0.1:{server.server_port}/territory-journey-after.html'
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('CAVE_BROWSER') or shutil.which('chromium'),args=['--no-sandbox'])
    for width in (320,360,390,430):
        for lang in ('ru','en'):
            page=browser.new_page(viewport={'width':width,'height':500},has_touch=True,reduced_motion='reduce')
            page.add_init_script(f"localStorage.setItem('territory-language','{lang}')")
            errors=[]
            page.on('pageerror',lambda e:errors.append(str(e)))
            page.goto(journey_url)
            encounter=page.locator('.journey-encounter')
            page.wait_for_timeout(500)
            assert not errors,errors
            encounter.wait_for()
            assert encounter.locator('.journey-encounter__art img').evaluate('(el)=>el.complete && el.naturalWidth>0')
            fight=encounter.get_by_role('button',name='Fight' if lang=='en' else 'Бой')
            assert fight.bounding_box()['height'] >= 43.99
            heading=encounter.locator('h3')
            heading.evaluate("el => el.textContent = 'Очень длинное имя великого повелителя северных земель / Extremely long northern overlord name'")
            assert heading.evaluate('(el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 3'), heading.evaluate('(el) => [el.scrollWidth,el.clientWidth,el.scrollHeight,el.clientHeight]')
            assert heading.bounding_box()['y'] + heading.bounding_box()['height'] <= encounter.locator('.journey-encounter__stats').bounding_box()['y'] + 1
            assert fight.is_visible() and fight.bounding_box()['x'] + fight.bounding_box()['width'] <= width
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            fight.click()
            assert page.get_by_test_id('fixture-fight').inner_text() == 'stage'
            page.get_by_test_id('fixture-fight').click()
            page.get_by_role('tab',name='Trials' if lang=='en' else 'Испытания').click()
            page.get_by_role('button',name='Start trial' if lang=='en' else 'Начать испытание').click()
            assert page.get_by_test_id('fixture-fight').inner_text() == 'trial'
            # Actual nested BattleScreen -> demo focus -> safe return. No real transport.
            page.get_by_test_id('fixture-fight').click()
            page.get_by_role('tab',name='Dark Cave' if lang=='en' else 'Тёмная пещера').click()
            page.get_by_role('button',name='Set out' if lang=='en' else 'В путь').wait_for()
            assert page.get_by_test_id('dark-cave-single-entry').is_visible()
            assert not page.locator('[data-testid="dark-cave-new-expedition"]').count()
            saved=page.evaluate('JSON.stringify(Object.entries(localStorage).filter(([k])=>!["territory_cave_playtest_checkpoint_v1","territory_cave_playtest_checkpoint_v1:fixture","territory_cave_sandbox_v1"].includes(k)).sort())')
            page.get_by_role('button',name='Set out' if lang=='en' else 'В путь').tap()
            page.wait_for_timeout(500)
            box=page.locator('.cx-focus').bounding_box()
            assert box['x']==0 and box['y']==0 and abs(box['height']-500)<1 and abs(box['width']-width)<1
            # This fixture is only 500px tall: HP, seven belt slots and native nav stay reachable.
            assert page.locator('.cx-stage').bounding_box()['height']>140
            assert page.locator('#root').evaluate('(el)=>el.inert')
            page.get_by_role('button',name='Return to entrance' if lang=='en' else 'Вернуться ко входу').tap()
            page.get_by_role('button',name='Back to entrance' if lang=='en' else 'К входному порталу').tap()
            assert page.get_by_role('tab',name='Поход' if lang=='ru' else 'Campaign').get_attribute('aria-selected') == 'true'
            assert not page.locator('#root').evaluate('(el)=>el.inert')
            assert saved==page.evaluate('JSON.stringify(Object.entries(localStorage).filter(([k])=>!["territory_cave_playtest_checkpoint_v1","territory_cave_playtest_checkpoint_v1:fixture","territory_cave_sandbox_v1"].includes(k)).sort())')
            page.reload();page.get_by_role('tab',name='Dark Cave' if lang=='en' else 'Тёмная пещера').click()
            page.get_by_role('button',name='Set out' if lang=='en' else 'В путь').wait_for()
            # Fresh storage, no real accounts, remote assets or API requests.
            session = browser.new_page(viewport={'width':width,'height':500},has_touch=True,reduced_motion='reduce')
            session.add_init_script(f"localStorage.setItem('territory-language','{lang}')")
            session.on('pageerror', lambda error: errors.append(str(error)))
            session.route('**/*', lambda route: route.continue_()
                          if route.request.url.startswith(f'http://127.0.0.1:{server.server_port}/') else route.abort())
            check_first_session(session, journey_url, lang)
            session.close()
            assert not errors, errors
            # A newcomer is told before the boss, and before a stone is spent, that auto-battle strikes at random.
            page.goto(journey_url + '?boss-auto')
            warning = page.get_by_test_id('boss-auto-warning')
            warning.wait_for()
            stones = page.evaluate('window.__journeyState().battleStones')
            assert warning.get_by_role('button').bounding_box()['height'] >= 43.9
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
            if os.environ.get('JOURNEY_SHOTS'):
                warning.scroll_into_view_if_needed()
                page.screenshot(path=f"{os.environ['JOURNEY_SHOTS']}/boss-{lang}-{width}.png")
            warning.get_by_role('button').click()
            warning.wait_for(state='detached')
            after = page.evaluate('window.__journeyState()')
            assert after['settings']['auto'] is False and after['battleStones'] == stones and after['settings']['speed'] == 1
            page.goto(journey_url + '?boss')
            assert page.get_by_test_id('boss-auto-warning').count() == 0
            assert page.locator('.journey-encounter__eyebrow').inner_text()
            assert page.locator('.journey-encounter').count() == 1
            page.evaluate("localStorage.setItem('territory_adventure_start_v1:fixture','pending')")
            page.reload()
            assert page.locator('.journey-encounter button').is_disabled()
            assert page.get_by_test_id('pending-cave-recovery').is_visible()
            page.get_by_role('button', name='Recover Dark Cave battle' if lang=='en' else 'Восстановить бой в пещере').click()
            page.get_by_test_id('fixture-cave').wait_for(state='visible')  # async legacy recovery chunk
            assert page.get_by_test_id('fixture-cave').is_visible()
            page.close()
    page=browser.new_page(viewport={'width':360,'height':640})
    page.route('**/cave-expedition/party-run.webp',lambda route:route.abort())
    page.goto(journey_url)
    page.get_by_role('tab',name='Тёмная пещера').click()
    page.get_by_role('button',name='Повторить загрузку').wait_for()
    assert page.get_by_text('Не удалось открыть пещеру').is_visible()
    page.unroute('**/cave-expedition/party-run.webp')
    page.get_by_role('button',name='Повторить загрузку').click()
    page.get_by_role('tab',name='Тёмная пещера').click()
    page.get_by_role('button',name='В путь').wait_for()
    page.close()
    browser.close()
server.shutdown()
print('Campaign/trial browser checks passed: App city to first fight, equipment return, single campaign debit, simulated combat and transport, 320/360/390/430, RU/EN.')
