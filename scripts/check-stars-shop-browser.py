"""Stars shelf on phone widths: consent, every payment outcome, reopening. Synthetic server, no payment possible."""
import os
import shutil
from pathlib import Path
from playwright.sync_api import sync_playwright

URL = 'https://stars.invalid/'
HTML = Path('/tmp/territory-stars-shop.html')
SHOTS = os.environ.get('STARS_SHOTS')
PAID = {'ru': 'Оплата прошла', 'en': 'Payment complete'}
WAIT = {'ru': 'Не плати второй раз', 'en': 'Do not pay again'}


def shelf(browser, lang='ru', width=320, extra=''):
    context = browser.new_context(viewport={'width': width, 'height': 640}, has_touch=True)
    page = context.new_page()
    page.errors = []
    page.on('pageerror', lambda error: page.errors.append(str(error)))
    page.route('**/*', lambda route: route.fulfill(path=HTML, content_type='text/html') if route.request.url.startswith(URL) else route.abort())
    page.clock.install()
    page.goto(f'{URL}?lang={lang}{extra}')
    page.locator('.stars-terms').wait_for()
    return page


def pack(page):
    return page.get_by_role('button').first


def buy(page, states, outcome='paid'):
    page.evaluate('([s,o])=>{window.__states=s;window.__outcome=o}', [states, outcome])
    page.get_by_role('checkbox').check()
    pack(page).tap()
    for _ in range(40):
        page.clock.run_for(500)
        page.evaluate('0')
    return page.get_by_role('status').inner_text() if page.get_by_role('status').count() else ''


def reopen(page, states):
    page.evaluate('s=>{window.__states=s;window.__open(false)}', states)
    page.clock.run_for(100)
    page.evaluate('window.__open(true)')
    page.clock.run_for(500)
    page.locator('.stars-terms').wait_for()
    page.clock.run_for(500)
    return page.get_by_role('status').inner_text() if page.get_by_role('status').count() else ''


def close(page):
    assert page.errors == [], page.errors
    page.context.close()


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=shutil.which('chromium'), args=['--no-sandbox'])
    for lang in ('ru', 'en'):
        for width in (320, 360, 390, 430):
            page = shelf(browser, lang, width)
            assert not page.evaluate('document.documentElement.scrollWidth>innerWidth')
            assert page.locator('.stars-terms label').bounding_box()['height'] >= 44
            pack(page).tap()
            assert page.evaluate('window.__calls.includes("invoice")') is False, 'no invoice before consent'
            assert page.get_by_role('status').count() == 1, 'the missing consent is explained'
            if SHOTS:
                page.screenshot(path=f'{SHOTS}/stars_{lang}_{width}.png')
            close(page)

        page = shelf(browser, lang)
        assert PAID[lang] in buy(page, ['pending', 'paid'])
        assert reopen(page, ['paid']) == '', 'a settled order is forgotten, consent is kept'
        assert page.get_by_role('checkbox').is_checked()
        close(page)

        for states in (['pending'], ['unknown'], ['offline']):
            page = shelf(browser, lang)
            text = buy(page, states)
            assert WAIT[lang] in text and PAID[lang] not in text, (states, text)
            assert pack(page).is_disabled(), 'no second payment while the first is unsettled'
            if SHOTS and states == ['pending']:
                page.screenshot(path=f'{SHOTS}/stars_wait_{lang}.png')
            assert WAIT[lang] in reopen(page, states)
            assert PAID[lang] in reopen(page, ['paid']), 'a late receipt is reported on reopening'
            assert pack(page).is_enabled()
            close(page)

        page = shelf(browser, lang)
        assert WAIT[lang] in buy(page, ['review']) and pack(page).is_disabled()
        assert WAIT[lang] in reopen(page, ['review']) and pack(page).is_disabled()
        text = reopen(page, ['refunded'])
        assert pack(page).is_enabled()
        assert text and PAID[lang] not in text and WAIT[lang] not in text
        assert reopen(page, ['refunded']) == ''
        close(page)

        page = shelf(browser, lang)
        assert buy(page, ['pending'], 'cancelled') == '' and pack(page).is_enabled()
        assert reopen(page, ['pending']) == '', 'a cancelled invoice is not remembered as a payment'
        close(page)

    # Closing and reopening the panel at any moment never offers a second payment and never loses the first.
    def start(page, setup):
        page.evaluate(setup)
        page.get_by_role('checkbox').check()
        pack(page).tap()
        page.clock.run_for(100)

    def toggle(page):
        page.evaluate('window.__open(false)')
        page.clock.run_for(50)
        page.evaluate('window.__open(true)')
        page.clock.run_for(50)
        page.locator('.stars-terms').wait_for()

    def settle(page, seconds=40):
        for _ in range(seconds * 2):
            page.clock.run_for(500)
            page.evaluate('0')
        return page.get_by_role('status').inner_text()

    def opened(page):
        return page.evaluate('window.__calls.filter(c=>c==="open").length')

    page = shelf(browser)  # reopened while the payment is being checked
    start(page, 'window.__states=["pending"]')
    toggle(page)
    assert pack(page).is_disabled() and page.get_by_role('status').count() == 1
    assert WAIT['ru'] in settle(page) and pack(page).is_disabled()
    page.evaluate('window.__states=["paid"]')
    assert PAID['ru'] in settle(page), 'the open panel learns the result by itself'
    assert opened(page) == 1
    close(page)

    page = shelf(browser)  # reopened while the Telegram invoice is open
    start(page, 'window.__hold=true;window.__states=["pending"]')
    toggle(page)
    assert pack(page).is_disabled()
    page.evaluate('window.__done("paid")')
    assert WAIT['ru'] in settle(page) and opened(page) == 1
    close(page)

    page = shelf(browser)  # closed while the server is answering "paid"
    start(page, 'window.__slow=2000;window.__states=["paid"]')
    page.evaluate('window.__open(false)')
    page.clock.run_for(5000)
    page.evaluate('0')
    toggle(page)
    assert PAID['ru'] in page.get_by_role('status').inner_text()
    close(page)

    for paid in (True, False):  # the game itself was closed with the invoice open
        page = shelf(browser)
        start(page, 'window.__hold=true')
        assert opened(page) == 1
        page.add_init_script('addEventListener("DOMContentLoaded",()=>{window.__slow=3000;window.__states=["%s"]})' % ('paid' if paid else 'pending'))
        page.reload()
        page.locator('.stars-terms').wait_for()
        page.clock.run_for(100)
        assert pack(page).is_disabled(), 'no purchase before the saved order is checked'
        if paid:
            assert PAID['ru'] in settle(page, 10)
        else:
            for _ in range(80):
                page.clock.run_for(500)
                page.evaluate('0')
            assert pack(page).is_enabled() and page.get_by_role('status').count() == 0, 'an abandoned invoice does not lock the shop'
        close(page)

    def run(page, seconds):
        for _ in range(seconds * 2):
            page.clock.run_for(500)
            page.evaluate('0')

    def restart(page, state):  # the game was closed with the invoice open and started again
        page.add_init_script('addEventListener("DOMContentLoaded",()=>{window.__states=%s})' % state)
        page.reload()
        page.locator('.stars-terms').wait_for()

    page = shelf(browser)  # the order expired while the panel was closed
    assert WAIT['ru'] in buy(page, ['pending'], 'pending')
    page.evaluate('window.__open(false)')
    page.clock.fast_forward('01:01:00')
    page.evaluate('window.__open(true)')
    run(page, 1)
    assert pack(page).is_enabled() and page.get_by_role('status').count() == 0
    close(page)

    page = shelf(browser)  # no connection after a restart proves nothing about the payment
    start(page, 'window.__hold=true')
    restart(page, '["offline"]')
    run(page, 40)
    assert pack(page).is_disabled()
    page.evaluate('window.__states=["paid"]')
    assert PAID['ru'] in settle(page)
    close(page)

    page = shelf(browser)  # a disputed payment stays known when a request is lost
    start(page, 'window.__hold=true')
    restart(page, '["review"]')
    run(page, 20)
    page.evaluate('window.__states=["offline"]')
    run(page, 40)
    assert WAIT['ru'] in page.get_by_role('status').inner_text() and pack(page).is_disabled()
    close(page)

    page = shelf(browser)  # a very late receipt is still reported and the shop was not locked
    start(page, 'window.__hold=true')
    restart(page, '["pending"]')
    run(page, 40)
    assert pack(page).is_enabled()
    page.evaluate('window.__states=["paid"]')
    toggle(page)
    assert PAID['ru'] in settle(page, 2)
    close(page)

    page = shelf(browser)  # Telegram never answers, the server does
    start(page, 'window.__hold=true;window.__states=["pending","pending","paid"]')
    assert PAID['ru'] in settle(page) and pack(page).is_enabled()
    page.evaluate('window.__done("cancelled")')
    run(page, 1)
    assert PAID['ru'] in page.get_by_role('status').inner_text(), 'a late answer does not undo the result'
    # The finished order's checks never touch the next one.
    page.evaluate('window.__states=["pending"]')
    pack(page).tap()
    run(page, 40)
    assert opened(page) == 2 and pack(page).is_disabled()
    close(page)

    page = shelf(browser)  # paid in an invoice that stayed open longer than the order was remembered
    start(page, 'window.__hold=true;window.__states=["pending"]')
    run(page, 2)
    page.clock.fast_forward('31:00')
    run(page, 20)
    page.evaluate('window.__done("paid")')
    run(page, 1)
    assert pack(page).is_disabled() and page.get_by_role('status').count() == 1
    assert WAIT['ru'] in settle(page)
    page.evaluate('window.__states=["paid"]')
    assert PAID['ru'] in settle(page) and opened(page) == 1
    close(page)

    page = shelf(browser)  # a failed new invoice does not forget the earlier order
    start(page, 'window.__hold=true')
    restart(page, '["pending"]')
    run(page, 20)
    # Reopened while that invoice is still loading: the earlier order must be followed again after the failure.
    page.evaluate('window.__invoiceFails=true;window.__invoiceSlow=3000;window.__states=["paid"]')
    pack(page).tap()
    page.wait_for_function('window.__calls.includes("invoice")')
    toggle(page)
    assert PAID['ru'] in settle(page, 10)
    close(page)

    page = shelf(browser)  # the earlier order does not answer for a purchase being opened
    start(page, 'window.__hold=true')
    restart(page, '["pending"]')
    run(page, 20)
    page.evaluate('window.__invoiceSlow=3000;window.__hold=true;window.__states=["paid"]')
    pack(page).tap()
    toggle(page)
    page.clock.run_for(1000)
    page.evaluate('0')
    assert pack(page).is_disabled() and PAID['ru'] not in page.get_by_role('status').inner_text()
    close(page)

    page = shelf(browser, 'ru', 320, '&test')  # only the test pack may cost one Star
    assert page.get_by_role('button').count() == 4
    assert page.get_by_role('button').filter(has_text='1 Тёмный камень').count() == 1
    if SHOTS:
        page.screenshot(path=f'{SHOTS}/stars_test.png')
    close(page)

    for paid in (True, False):  # Telegram's script arrives after the shelf has been opened
        page = shelf(browser)
        if paid: start(page, 'window.__hold=true')
        # The stand sets Telegram before the shelf is drawn: keep it aside from the very first line.
        page.add_init_script('Object.defineProperty(window,"Telegram",{configurable:true,get(){},set(sdk){window.__late=sdk}})')
        page.reload()
        run(page, 3)
        assert page.get_by_role('button').count() == 0 and page.evaluate('window.__calls.length') == 0, 'nothing to sell without Telegram'
        page.evaluate('window.__states=["paid"];delete window.Telegram;window.Telegram=window.__late;dispatchEvent(new Event("territory-telegram-ready"))')
        page.locator('.stars-terms').wait_for()
        run(page, 1)
        assert pack(page).is_enabled() and page.evaluate('window.__calls.filter(c=>c==="catalog").length') == (2 if paid else 1)
        assert (PAID['ru'] in page.get_by_role('status').inner_text()) if paid else page.get_by_role('status').count() == 0, 'the saved payment is found'
        close(page)

    page = shelf(browser, 'ru', 320, '&cave')
    assert PAID['ru'] in buy(page, ['paid']) and page.evaluate('window.__refresh') == 1
    page.evaluate('window.__paused=true;window.__open(false)')
    page.clock.run_for(100)
    page.evaluate('window.__open(true)')
    page.clock.run_for(500)
    assert page.get_by_role('button').count() == 0, 'a paused shop shows no packs'
    close(page)
    browser.close()
print('Stars shelf PASS: consent, paid/late/review/refunded/unknown/offline/cancelled, reopening, pause, RU/EN 320-430 px.')
