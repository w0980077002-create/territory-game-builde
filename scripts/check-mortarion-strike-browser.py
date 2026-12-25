"""Comic word of a confirmed Mortarion strike: real screen, offline raid server.

Run: node scripts/build-mortarion-strike-preview.mjs && python scripts/check-mortarion-strike-browser.py
"""
from pathlib import Path
from urllib.parse import urlparse
import mimetypes, os, shutil
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(os.environ.get('MORTARION_OUT', '/tmp/territory-mortarion-strike')); OUT.mkdir(parents=True, exist_ok=True)
ORIGIN = 'http://127.0.0.1:4175'
WORDS = {'ru': ('БАМ!', 'ХРЯСЬ!', 'БДЫЩ!'), 'en': ('BAM!', 'CRACK!', 'BOOM!')}

def serve(route):
    path = urlparse(route.request.url).path
    file = Path('/tmp/territory-mortarion-strike.html') if path == '/' else ROOT / 'public' / path.lstrip('/')
    if file.is_file():
        route.fulfill(body=file.read_bytes(), content_type='text/html' if path == '/' else mimetypes.guess_type(str(file))[0] or 'application/octet-stream')
    else:
        route.fulfill(status=404, body='missing')

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=shutil.which('chromium') or shutil.which('google-chrome'), args=['--no-sandbox'])
    for width, lang, reduced in ((320, 'ru', False), (360, 'en', False), (390, 'ru', False), (430, 'en', False), (390, 'en', True)):
        page = browser.new_page(viewport={'width': width, 'height': 760}, device_scale_factor=2, reduced_motion='reduce' if reduced else 'no-preference')
        page.set_default_timeout(8000)
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        # Only the closing timer is stretched, so the frozen contact frame can be measured and photographed.
        page.add_init_script("localStorage.setItem('territory-language','" + lang + "');const real=window.setTimeout.bind(window);window.setTimeout=(f,ms,...rest)=>real(f,ms===1560?5000:ms,...rest);")
        page.route('**/*', lambda r: r.abort())
        page.route(ORIGIN + '/**', serve)
        page.goto(ORIGIN + '/')
        attack, word = page.locator('.mortarion-raid__attack'), page.get_by_test_id('comic-callout')
        page.wait_for_function("!document.querySelector('.mortarion-raid__attack').disabled")
        page.evaluate('window.__refuse=true')
        attack.click(); page.wait_for_timeout(600)
        assert word.count() == 0, 'A refused strike shows no word'
        # The click and the first look share one task: the word must wait for contact.
        page.evaluate('window.__refuse=false')
        assert page.evaluate("async()=>{document.querySelector('.mortarion-raid__attack').click();await new Promise(r=>requestAnimationFrame(r));return document.querySelectorAll('[data-testid=comic-callout]').length}") == 0, 'The word waits for contact'
        page.wait_for_function("""()=>{const e=document.querySelector('[data-testid=comic-callout]');if(!e||Number(getComputedStyle(e).opacity)<=.95)return false;document.getAnimations().forEach(a=>a.pause());return true}""", polling='raf')
        assert word.text_content() in WORDS[lang]
        page.locator('.mortarion-raid__arena').screenshot(path=str(OUT / f"{width}-{lang}{'-reduced' if reduced else ''}.png"))
        box = page.evaluate("""()=>{const r=s=>{const b=document.querySelector(s).getBoundingClientRect();return {left:b.left,right:b.right,top:b.top,bottom:b.bottom}};
          return {word:r('.comic-callout svg'),damage:r('.mortarion-raid__damage'),arena:r('.mortarion-raid__arena')}}""")
        w, d, a = box['word'], box['damage'], box['arena']
        assert w['right'] <= d['left'] + 6 or w['bottom'] <= d['top'] + 6 or w['top'] >= d['bottom'] - 6, ('The word covers the damage', width, box)
        assert w['left'] >= a['left'] and w['right'] <= a['right'] and w['top'] >= a['top'], ('The word is cut', width, box)
        page.wait_for_function("!document.querySelector('[data-testid=comic-callout]')")
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth') and not errors, errors
        page.close()
    browser.close()
print('PASS Mortarion strike: comic word only after a confirmed hit, damage readable, 320/360/390/430 RU/EN, reduced motion')
