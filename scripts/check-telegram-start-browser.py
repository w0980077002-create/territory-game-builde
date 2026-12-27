"""Start of the real build when telegram.org is fine, refused, hanging or late.

Offline: the SDK is a small double, the sign-in endpoint always refuses, so the
check covers what is sent and what the player sees, not a real account.
"""
import mimetypes, os, re, sys, time
from pathlib import Path
from urllib.parse import quote, urlparse
from playwright.sync_api import sync_playwright

DIST = Path(sys.argv[1] if len(sys.argv) > 1 else 'dist')
OUT = Path(os.environ.get('START_OUT', '/tmp/territory-start')); OUT.mkdir(parents=True, exist_ok=True)
ORIGIN, BASE = 'http://127.0.0.1:4173', '/territory-game-builde/'
SIGNED = 'user=%7B%22id%22%3A1%2C%22first_name%22%3A%22T%22%7D&auth_date=1&hash=abc'
HASH = '#tgWebAppData=' + quote(SIGNED, safe='') + '&tgWebAppVersion=8.0&tgWebAppPlatform=android'
SDK = """window.__calls=window.__calls||[];const data=new URLSearchParams(location.hash.slice(1)).get('tgWebAppData')||'';
const say=n=>()=>window.__calls.push(n);window.Telegram={WebApp:{initData:data,initDataUnsafe:{user:{id:1,first_name:'T'}},platform:'android',
ready:say('ready'),expand:say('expand'),setHeaderColor(){},setBackgroundColor(){},onEvent(){},viewportStableHeight:innerHeight,isVersionAtLeast:()=>false}};"""


def run(browser, mode, width, lang, launched=True):
    page = browser.new_context(viewport={'width': width, 'height': 700}, is_mobile=True, has_touch=True).new_page()
    page.add_init_script(f"localStorage.setItem('territory-language','{lang}');window.__calls=[];window.__native=[];window.__ready=0;"
                         "addEventListener('territory-telegram-ready',()=>window.__ready++);"
                         "window.TelegramWebviewProxy={postEvent:n=>window.__native.push(n)}")
    sent, held, errors = [], [], []
    page.on('pageerror', lambda e: errors.append(str(e)))

    def route(r):
        url = urlparse(r.request.url)
        if url.hostname == '127.0.0.1':
            file = DIST / (url.path.removeprefix(BASE) or 'index.html')
            if file.is_file():
                return r.fulfill(body=file.read_bytes(), content_type=mimetypes.guess_type(str(file))[0] or 'application/octet-stream')
            return r.fulfill(status=404, body='')
        if url.hostname == 'telegram.org':
            if mode == 'fine': return r.fulfill(body=SDK, content_type='text/javascript')
            if mode == 'refused': return r.abort('connectionrefused')
            held.append(r); return None
        if url.path.endswith('/telegram-auth'):
            cors = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*'}
            if r.request.method == 'OPTIONS': return r.fulfill(status=204, headers=cors)
            sent.append(r.request.post_data_json['initData'])
            return r.fulfill(status=503, headers=cors, body='{}')
        return r.abort()

    page.route('**/*', route)
    page.goto(ORIGIN + BASE + (HASH if launched else ''), wait_until='commit')
    page.wait_for_function("document.querySelector('#root')?.innerText.includes('Territory')", timeout=3000)
    began = time.monotonic()
    retry = page.get_by_role('button', name='Try again' if lang == 'en' else 'Повторить')
    prompt = page.get_by_text('Open the game in Telegram' if lang == 'en' else 'Откройте игру через Telegram')
    (retry if launched else prompt).wait_for(timeout=7000)
    waited = time.monotonic() - began
    name = f'{mode} {width} {lang}' + ('' if launched else ' browser')
    if launched:
        assert sent == [SIGNED], f'{name}: the signed launch data must reach the server once, got {sent}'
        assert prompt.count() == 0, f'{name}: do not send a Telegram player to Telegram'
        box = retry.bounding_box()
        assert box['height'] >= 44 and box['x'] >= 0 and box['x'] + box['width'] <= width, box
        if lang == 'en': assert not re.search('[А-Яа-я]', page.locator('#root').inner_text()), 'Russian text on the English screen'
    else:
        assert sent == [] and retry.count() == 0, f'{name}: no sign-in outside Telegram'
    if mode in ('refused', 'hangs', 'late') and launched:
        assert page.evaluate('__native') == ['web_app_ready', 'web_app_expand'], f'{name}: Telegram must learn the game is ready'
        assert page.evaluate('__calls') == []
    if mode == 'fine': assert page.evaluate('__calls.includes("ready")') and page.evaluate('__native') == [] and waited < 3
    if mode == 'hangs': assert 3 < waited < 6.5, f'{name}: {waited:.1f} s'
    if mode == 'late':
        held[0].fulfill(body=SDK, content_type='text/javascript')
        page.wait_for_function('__calls.includes("ready")', timeout=3000)
        assert sent == [SIGNED], f'{name}: a late SDK must not sign in again'
        assert page.evaluate('__ready') == 1, f'{name}: purchases and videos must learn that Telegram has arrived'
    if mode == 'hangs':
        for r in held: r.abort()  # A screenshot waits for the page load, which the held SDK blocks.
    page.screenshot(path=str(OUT / (name.replace(' ', '-') + '.png')))
    if launched and mode == 'refused':
        retry.click()
        page.wait_for_function("performance.getEntriesByType('navigation')[0].type==='reload'", timeout=5000)
        retry.wait_for(timeout=7000)
        assert sent == [SIGNED, SIGNED], f'{name}: retry must sign in with the same launch data'
    assert not errors, errors
    page.context.close()
    print(f'PASS {name}: {waited:.1f} s')


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CAVE_BROWSER') or None, args=['--no-sandbox'])
    for case in [('fine', 390, 'ru'), ('refused', 320, 'ru'), ('refused', 390, 'en'), ('hangs', 360, 'ru'), ('late', 430, 'en')]:
        run(browser, *case)
    run(browser, 'refused', 390, 'en', launched=False)
    run(browser, 'fine', 320, 'ru', launched=False)
    browser.close()
