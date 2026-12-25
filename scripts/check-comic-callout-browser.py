"""Comic hit plates: real PveFight and synthetic figure events, offline."""
from pathlib import Path
from urllib.parse import urlparse
import mimetypes, os, re, shutil
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(os.environ.get('COMIC_OUT', '/tmp/territory-comic')); OUT.mkdir(parents=True, exist_ok=True)
ORIGIN = 'http://127.0.0.1:4173'

def serve(route):
    path = urlparse(route.request.url).path
    file = Path('/tmp/territory-combat-preview.html') if path == '/' else ROOT / 'public' / path.lstrip('/')
    if file.is_file():
        route.fulfill(body=file.read_bytes(), content_type='text/html' if path == '/' else mimetypes.guess_type(str(file))[0] or 'application/octet-stream')
    else:
        route.fulfill(status=404, body='missing')

def open_page(browser, query, width, lang, reduced=False):
    page = browser.new_page(viewport={'width': width, 'height': 800}, has_touch=True, device_scale_factor=2,
                            reduced_motion='reduce' if reduced else 'no-preference')
    page.add_init_script("localStorage.setItem('territory-language','" + lang + "')")
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.route('**/*', lambda r: r.abort())
    page.route(ORIGIN + '/**', serve)
    page.goto(ORIGIN + '/?' + query)
    page.wait_for_function('!!window.__combat')
    return page, errors

def event(key, tone):
    return {'key': key, 'attacker': 'Рагнар', 'target': 'Противник', 'tone': tone, 'amount': 17 if tone in ('hit', 'crit') else None}

PLATE = '[data-testid=comic-callout]'
SHOWN = "Number(getComputedStyle(document.querySelector('" + PLATE + "')||document.body).opacity)>.95&&!!document.querySelector('" + PLATE + "')"

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=shutil.which('chromium') or shutil.which('google-chrome'), args=['--no-sandbox'])
    for width in (320, 360, 390, 430):
        for lang in ('ru', 'en'):
            page, errors = open_page(b, 'comic=1', width, lang, reduced=width == 320)
            plate = page.locator(PLATE)
            for key, word in ((300, 'БАМ!' if lang == 'ru' else 'BAM!'), (301, 'ХРЯСЬ!' if lang == 'ru' else 'CRACK!'), (302, 'БДЫЩ!' if lang == 'ru' else 'BOOM!')):
                page.evaluate('s=>window.__combat.set({speed:.4,strike:s})', event(key, 'crit'))
                assert plate.text_content() == word
                assert float(plate.evaluate('e=>getComputedStyle(e).opacity')) < .01, 'The plate waits for contact'
                page.wait_for_function(SHOWN, timeout=4000)
                fit = page.evaluate("""() => { const s=document.querySelector('[data-testid=comic-callout] svg'),t=s.querySelector('text').getBBox();
                  const r=s.getBoundingClientRect(),n=document.querySelector('#fixture-enemy .fighter-impact__label, #fixture-enemy .combat2d-label').getBoundingClientRect();
                  return {text:t.width,left:r.left,right:r.right,bottom:r.bottom,number:n.top}; }""")
                assert fit['text'] <= 112, ('The word must stay inside the plate', word, fit)
                assert fit['left'] >= 0 and fit['right'] <= width, fit
                assert fit['number'] >= fit['bottom'] - 14, ('The plate must not cover the damage number', fit)
            for tone, count in (('hit', 0), ('dodge', 0), ('block', 1)):
                page.evaluate('s=>window.__combat.set({strike:s})', event(400 + len(tone), tone))
                assert plate.count() == count, tone
            page.evaluate('window.__combat.set({strike:null})')
            assert plate.count() == 0 and not errors, errors
            page.close()
    # Arena shows an already confirmed server strike on both fighters.
    for width in (320, 430):
        page, errors = open_page(b, 'scene=arena', width, 'ru')
        for key, tone, attacker in ((300, 'crit', 'Рагнар'), (301, 'crit', 'Противник'), (302, 'block', 'Противник')):
            strike = event(key, tone)
            strike.update(attacker=attacker, target='Противник' if attacker == 'Рагнар' else 'Рагнар')
            page.evaluate('s=>window.__combat.set({strike:s})', strike)
            page.wait_for_function(SHOWN, timeout=4000, polling=16)
            assert page.locator(PLATE).count() == 1
            page.screenshot(path=str(OUT / f'arena-{width}-{key}.png'))
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth') and not errors, errors
        page.close()

    # Real campaign fights. Only Math.random is fixed; playRound decides the crit.
    for width in (320, 390, 430):
        for scene in ('pve', 'trial'):
            page, errors = open_page(b, 'scene=' + scene + '&appearance=m1&enemy=bandit', width, 'ru')
            page.wait_for_selector('img[src*=male_rogue]')
            for label in ('Защита: Голова', 'Защита: Грудь', 'Удар: Живот'):
                page.get_by_role('button', name=label, exact=True).tap()
            page.evaluate("""() => { let n=0; Math.random=()=>(n++%2?.001:.9); }""")
            page.get_by_role('button', name=re.compile('^УДАР')).first.tap()
            page.wait_for_function(SHOWN, timeout=5000, polling=16)
            page.screenshot(path=str(OUT / f'{scene}-{width}.png'))
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth') and not errors, errors
            page.close()
    b.close()
print('PASS comic plates: crit words and block, 320/360/390/430 RU/EN, reduced motion, number visible, campaign, trials and arena')
