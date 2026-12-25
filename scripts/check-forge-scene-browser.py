"""Forge hearth, strike and confirmed-result scenes in the real ForgeScreen, mobile, RU/EN."""
import os, shutil, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

OUT = '/tmp/territory-stage1-ui'


class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        asset = os.path.join(os.getcwd(), 'public', path.lstrip('/').split('?')[0])
        return asset if os.path.isfile(asset) else super().translate_path(path)

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory='/tmp'))
threading.Thread(target=server.serve_forever, daemon=True).start()
os.makedirs(OUT, exist_ok=True)
FITS = """root => [...root.querySelectorAll('h2,p,dl,button')].every(e => {
  const r = e.getBoundingClientRect(), p = root.getBoundingClientRect();
  return r.left >= p.left - 1 && r.right <= p.right + 1 && e.scrollWidth <= e.clientWidth + 1; })"""
MOVING = """() => document.getAnimations().filter(a => a.playState === 'running'
  && /^forge-/.test(a.animationName || '')).length"""

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CAVE_BROWSER') or shutil.which('chromium'), args=['--no-sandbox'])
    for width in (320, 360, 390, 430):
        for lang in ('ru', 'en'):
            for motion in ('no-preference', 'reduce'):
                where = (width, lang, motion)
                ru, still = lang == 'ru', motion == 'reduce'
                page = browser.new_page(viewport={'width': width, 'height': 568 if width == 320 else 720}, reduced_motion=motion)
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.add_init_script(f"localStorage.setItem('territory-language','{lang}');Math.random=()=>window.__roll??0")
                page.goto(f'http://127.0.0.1:{server.server_port}/territory-forge-scene.html')
                hearth = page.get_by_test_id('forge-hearth')
                hearth.wait_for()
                page.wait_for_timeout(500)
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), (where, 'overflow')
                page.wait_for_function("[...document.querySelectorAll('.forge-hearth img')].every(i=>i.complete&&i.naturalWidth>0)")
                assert hearth.locator('.forge-hearth__fx').evaluate("e=>getComputedStyle(e).pointerEvents==='none'")
                assert (page.evaluate(MOVING) == 0) == still, (where, 'reduced motion ignored', page.evaluate(MOVING))
                if not still:
                    page.screenshot(path=f'{OUT}/forge-hearth-{lang}-{width}.png')

                def attempt(roll, fail=False):
                    page.evaluate(f'()=>{{window.__roll={roll};window.__failSave={str(fail).lower()};window.__saveDelay=500}}')
                    page.get_by_role('dialog').locator('.forge-upgrade-actions button').click()
                    strike = page.get_by_test_id('forge-strike')
                    strike.wait_for()
                    page.wait_for_timeout(1250)
                    # The roll exists locally by now, yet nothing may be announced before the server confirms it.
                    assert strike.is_visible() and page.get_by_test_id('forge-result').count() == 0, (where, 'result before confirmation')
                    if not still:
                        page.screenshot(path=f'{OUT}/forge-strike-{lang}-{width}.png')
                    strike.wait_for(state='detached')

                page.get_by_test_id('forge-equipped-slot').click()
                gold = page.evaluate('__game().player.gold')
                attempt(0)
                result = page.get_by_test_id('forge-result')
                result.wait_for()
                page.wait_for_timeout(250)
                text = result.inner_text()
                assert ('Улучшено!' if ru else 'Forged!') in text, (where, text)
                sword = page.evaluate('__game().player.equipped.weapon')
                assert sword['level'] == 3 and f"14 → {sword['attack']}" in text, (where, text, sword)
                spent = gold - page.evaluate('__game().player.gold')
                assert str(spent) in text.replace('\u00a0', '').replace(',', ''), (where, 'wrong cost', spent, text)
                assert result.evaluate(FITS), (where, 'result text clipped')
                box = result.bounding_box()
                assert box['y'] >= 0 and box['y'] + box['height'] <= page.viewport_size['height'], (where, box)
                for button in result.get_by_role('button').all():
                    assert button.bounding_box()['height'] >= 43.99, (where, 'small button')
                assert (page.evaluate(MOVING) == 0) == still
                if not still:
                    page.screenshot(path=f'{OUT}/forge-success-{lang}-{width}.png')

                # Back to the same live item: it shows the new level, and nothing is rolled by itself.
                saves = page.evaluate('__saves')
                result.get_by_role('button', name='К этой вещи' if ru else 'To this item').click()
                sheet = page.get_by_role('dialog')
                assert ' 3 · ' in sheet.inner_text(), (where, sheet.inner_text())
                page.wait_for_timeout(300)
                assert page.evaluate('__saves') == saves, (where, 'unexpected roll')

                attempt(.999999)
                result.wait_for()
                text = result.inner_text()
                assert ('Металл не поддался' if ru else 'The metal did not yield') in text and '→' not in text, (where, text)
                assert page.evaluate('__game().player.equipped.weapon.level') == 3
                assert result.evaluate(FITS), (where, 'failure text clipped')
                if not still:
                    page.wait_for_timeout(250)
                    page.screenshot(path=f'{OUT}/forge-failed-{lang}-{width}.png')
                page.keyboard.press('Escape')
                assert page.get_by_role('dialog').count() == 0, (where, 'escape')

                # An unconfirmed save must never be celebrated.
                page.get_by_test_id('forge-equipped-slot').click()
                attempt(0, fail=True)
                page.wait_for_timeout(200)
                assert page.get_by_test_id('forge-result').count() == 0, (where, 'unconfirmed attempt celebrated')
                assert ('не подтверждён сервером' if ru else 'not confirmed on the server') in page.locator('body').inner_text(), where
                assert not errors, (where, errors)
                page.close()
    browser.close()
print('Forge scene PASS: hearth, strike, confirmed success/failure, unconfirmed save, 320/360/390/430, RU/EN, reduced motion.')
