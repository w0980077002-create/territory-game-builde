"""Run against a fresh node scripts/midnight/lab.mjs --serve only."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = 'http://127.0.0.1:18927/'
OUT = Path('/tmp/midnight-proof')
OUT.mkdir(exist_ok=True)
SIZES = [(320, 568), (360, 740), (390, 844), (430, 932)]


def check(browser, lang, index, width, height):
    reduced = width != 390
    pg = browser.new_page(viewport=dict(width=width, height=height), has_touch=True,
                          is_mobile=True, reduced_motion='reduce' if reduced else 'no-preference')
    pg.set_default_timeout(12000)
    errors = []
    pg.on('pageerror', lambda error: errors.append(str(error)))
    pg.route('**/*', lambda route: route.continue_() if route.request.url.startswith(ROOT) else route.abort())
    pg.add_init_script(f"localStorage.setItem('territory-language','{lang}')")
    pg.goto(ROOT + '?fixture=' + str(index))
    entry = pg.locator('.ice-entry')
    modal = pg.locator('.ice-dialog')
    actions = modal.locator('.ice-options button')
    goal = modal.locator('.ice-goal b')
    stamp = modal.locator('.ice-seal')

    def capture(label):
        pg.wait_for_function("Array.from(document.querySelectorAll('.ice-actor img')).every(i=>i.complete && i.naturalWidth)")
        assert pg.evaluate("document.documentElement.scrollWidth<=innerWidth")
        if modal.is_visible():
            assert modal.evaluate('el=>el.scrollWidth<=el.clientWidth && el.scrollHeight<=el.clientHeight+1')
        pg.screenshot(path=OUT / f'{lang}-{width}-{label}.png', animations='disabled')

    expect(entry).to_have_text('Полночь 2027' if lang == 'ru' else 'Midnight 2027')
    assert pg.evaluate("""() => {
        const box = s => document.querySelector(s).getBoundingClientRect();
        const card = box('.ice-entry');
        return card.top >= box('.home-top-hud').bottom && card.bottom <= box('.home-chapter').top;
    }""")
    initial = pg.evaluate('window.inspectGame()')
    capture('city')
    entry.tap()
    expect(actions.first).to_be_enabled()
    expect(goal).to_have_text('0 / 1')
    capture('choice')
    if reduced:
        assert modal.locator('.ice-flakes').evaluate("el=>getComputedStyle(el).animationName") == 'none'
    if width == 320:
        timer = modal.locator('time')
        expect(timer).not_to_have_text(timer.inner_text(), timeout=3000)
    if width == 430:
        pg.context.set_offline(True)
        actions.first.tap()
        expect(modal.locator('[role=status]')).to_contain_text('Нет подтверждения' if lang == 'ru' else 'No confirmation')
        expect(goal).to_have_text('0 / 1')
        pg.context.set_offline(False)
        expect(actions.last).to_be_enabled()
    actions.last.tap()
    expect(modal.locator('[role=status]')).to_contain_text('Волк прорвался' if lang == 'ru' else 'wolf broke through')
    expect(goal).to_have_text('0 / 1')
    capture('retry')
    if width == 360:
        # Lose the response AFTER the database commits. Reconcile via status only.
        def lose_reply(route):
            response = route.fetch()
            assert response.ok and response.json()['receipt']
            route.abort()
        pg.route('**/functions/v1/midnight-2027', lose_reply, times=1)
    actions.first.tap()
    if width == 360:
        expect(modal.locator('[role=status]')).to_contain_text('Нет подтверждения' if lang == 'ru' else 'No confirmation')
        expect(stamp).to_have_count(0)
        modal.locator('.ice-body > button').tap()
    if not reduced:
        expect(modal.locator('[role=status]')).to_contain_text('держит оборону' if lang == 'ru' else 'holds the line')
        modal.locator('.ice-actor strong').first.wait_for()
        capture('fight')
    expect(stamp).to_be_visible()
    expect(goal).to_have_text('1 / 1')
    expect(actions).to_have_count(0)
    expect(modal.locator('footer')).to_contain_text('· ' + str(index))
    capture('victory')
    modal.locator('.ice-body > button').tap()
    expect(modal).not_to_be_visible()
    assert initial == pg.evaluate('window.inspectGame()')
    pg.reload()
    entry.tap()
    expect(stamp).to_be_visible()
    expect(goal).to_have_text('1 / 1')
    expect(actions).to_have_count(0)
    modal.locator('header button').tap()
    expect(modal).not_to_be_visible()
    expect(pg.locator('.home-chapter')).to_be_visible()
    assert not errors, errors
    pg.close()
    print('PASS', lang, width, flush=True)


def check_idle(browser, banned):
    # The disabled flag is a one-shot response. The banned player goes through
    # the actual handler and PG17. Count requests, including automatic retries.
    pg = browser.new_page(viewport=dict(width=360, height=740), reduced_motion='reduce')
    pg.set_default_timeout(15000)
    pg.clock.install()
    calls = []
    endpoint = ROOT + 'functions/v1/midnight-2027'
    pg.route('**/*', lambda route: route.continue_() if route.request.url.startswith(ROOT) else route.abort())
    pg.on('request', lambda req: calls.append(req.post_data_json) if req.url == endpoint else None)
    if not banned:
        pg.route(endpoint, lambda route: route.fulfill(json={'visible': False}), times=1)
    with pg.expect_response(endpoint) as response:
        pg.goto(ROOT + '?fixture=' + ('15' if banned else '14'))
    assert response.value.status == (403 if banned else 200)
    pg.wait_for_timeout(250)
    for _ in range(10):
        pg.clock.fast_forward(60_000)
    pg.evaluate("window.dispatchEvent(new Event('online'))")
    pg.wait_for_timeout(250)
    assert calls == [{'action': 'status'}], calls
    expect(pg.locator('.ice-entry')).to_have_count(0)
    expect(pg.locator('.home-brand-plaque')).to_be_visible()
    pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    if banned:
        pg.wait_for_timeout(250)
        assert len(calls) == 1
    else:
        expect(pg.locator('.ice-entry')).to_be_visible()
        assert len(calls) == 2
    pg.close()
    print('PASS 10 min without polling, online + return', '403' if banned else 'OFF', flush=True)


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
    check_idle(browser, banned=False)
    check_idle(browser, banned=True)
    for offset, language in [(0, 'ru'), (4, 'en')]:
        for i, (w, h) in enumerate(SIZES, 1):
            check(browser, language, offset + i, w, h)
    browser.close()
