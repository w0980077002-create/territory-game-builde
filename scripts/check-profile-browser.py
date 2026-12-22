"""Smoke the actual profile component with an offline in-memory player."""
import os, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        public_file = os.path.join(os.getcwd(), 'public', path.lstrip('/'))
        if os.path.isfile(public_file):
            return public_file
        return super().translate_path(path)
    def log_message(self, *args): pass
server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory='/tmp'))
threading.Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/bin/chromium', args=['--no-sandbox'])
    for width in (320, 360, 390, 430):
        for lang in ('ru', 'en'):
            page=browser.new_page(viewport={'width':width, 'height':500})
            page.add_init_script(f"localStorage.setItem('territory-language', '{lang}')")
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html')
            hero = page.locator('[data-testid="living-hero-showcase"]')
            hero.wait_for()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert hero.locator('.hero-showcase__stat').count() == 4
            banner = hero.locator('.hero-showcase__banner')
            assert banner.count() == 1 and banner.is_visible(), (width,lang,'Carved Hero sign missing')
            assert ('Герой' if lang == 'ru' else 'Hero') in banner.inner_text()
            stage = hero.locator('.hero-showcase__stage')
            # The CSS minimum is exactly 310px; layout floats can report 309.99998.
            assert stage.bounding_box()['height'] >= 309.5, (width,lang,'Hero figure stage too small')
            assert hero.locator('.hero-showcase__progress').count() == 1
            assert hero.locator('.hero-showcase__stats').bounding_box()['y'] > stage.bounding_box()['y'], (width,lang,'Stats should follow full hero')
            assert hero.locator('.hero-showcase__slot').count() == 7
            image = hero.locator('.hero-showcase__hero-art')
            assert image.evaluate('(el) => el.complete && el.naturalWidth > 0'), 'Missing canonical hero art'
            assert image.bounding_box()['height'] >= 190, 'Hero art is still too small'
            assert hero.get_by_role('progressbar').count() == 2, 'Saved XP and chapter progress must be visible'
            chapter = hero.locator('.hero-showcase__chapter-track')
            assert chapter.get_attribute('aria-valuemin') == '0'
            assert chapter.get_attribute('aria-valuemax') == '5', 'Real chapter generator defines five enemies'
            assert chapter.get_attribute('aria-valuenow') == '0', 'New player has zero chapter victories'
            boss_art = hero.locator('.hero-showcase__boss-art')
            assert boss_art.evaluate('(el) => el.complete && el.naturalWidth > 0'), 'Missing approved boss art'
            # The owner-approved wooden titles must be visually centered on the
            # carved background, not just painted with the same texture.
            for title in hero.locator('.hero-showcase__plaque-title').all():
                metrics = title.evaluate("""el => {
                  const box=el.getBoundingClientRect();
                  const range=document.createRange(); range.selectNodeContents(el);
                  const glyph=range.getBoundingClientRect();
                  const css=getComputedStyle(el);
                  return { centerError:Math.abs((box.left+box.right-glyph.left-glyph.right)/2),
                           centerStyle:css.textAlign,
                           weight:parseInt(css.fontWeight,10),
                           withinViewport:box.left >= 0 && box.right <= innerWidth+1,
                           textured:css.backgroundImage.includes('wooden-plaque') };
                }""")
                assert metrics['centerStyle'] == 'center', (width,lang,'heading is left-aligned',metrics)
                assert metrics['centerError'] < 9, (width,lang,'heading text displaced on wood',metrics)
                assert metrics['weight'] >= 900, (width,lang,'heading is not bold enough',metrics)
                assert metrics['withinViewport'] and metrics['textured'], (width,lang,'heading plaque misfit',metrics)
            if width == 360 and lang == 'ru':
                hero.screenshot(path='/tmp/territory-hero-360.png')
            page.evaluate('window.__route = null')
            hero.locator('.hero-showcase__equipment-link').click()
            assert page.evaluate('window.__route') == 'equipment'
            page.evaluate('window.__route = null')
            hero.locator('.hero-showcase__adventure').click()
            assert page.evaluate('window.__route') == 'campaign'
            companion = hero.locator('[data-testid="hero-companion-journey"]')
            assert companion.count() == 1
            assert companion.locator('img').evaluate('(el) => el.complete && el.naturalWidth > 0')
            page.evaluate('window.__route = null')
            companion.locator('[data-testid="hero-open-companions"]').click()
            assert page.evaluate('window.__route') == 'companions'
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            # Approved VIP artwork is reachable from the real hero page.
            # Every badge/chest/cosmetic icon must be an independent loaded SVG.
            page.locator('[data-testid="vip-open-page"]').click()
            vip = page.locator('[data-testid="vip-mobile-showcase"]')
            vip.wait_for(timeout=5000)
            assert page.locator('[data-testid="living-hero-showcase"]').count() == 0, 'VIP screen did not replace hero details'
            badges = vip.get_by_role('group', name='VIP levels' if lang == 'en' else 'Уровни VIP').locator('button')
            assert badges.count() == 10, 'VIP 1–10 artwork missing'
            # Owner mobile review: all 10 tiers are readable in two rows,
            # with one character/artwork in the live stage, not stacked portraits.
            assert badges.nth(0).bounding_box()['y'] < badges.nth(5).bounding_box()['y'], 'VIP ranks are not in two rows'
            assert vip.locator('[data-testid="vip-stage-art"]').count() == 1, 'VIP must use one main preview model'
            assert vip.locator('.vip-actual-companion, .vip-tryon-art').count() == 0, 'Duplicated character overlay reintroduced'
            # The page has just opened: give its art time to load. A missing file still fails.
            assert vip.locator('img').evaluate_all('''async images => {
                const ready = () => images.length > 0 && images.every(el => el.complete && el.naturalWidth > 0);
                for (let i = 0; i < 100 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 100));
                return ready();
            }'''), (width, lang, 'VIP art missing')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width,lang,'VIP page causes horizontal scrolling')
            assert vip.locator('[data-testid="vip-preview-not-live"]').count() == 1, 'Unreleased VIP purchases/claims must not be advertised as live'
            if width == 360 and lang == 'ru':
                page.screenshot(path='/tmp/territory-vip-preview-360.png')
            # Two VIP chest appearances only, regardless of VIP 1–10.
            vip.get_by_role('button', name='Chests' if lang == 'en' else 'Сундуки').click()
            cards = vip.locator('.vip-chest-card')
            assert cards.count() == 2, (width,lang,'Expected only daily and weekly VIP chests')
            chest_images = cards.locator('img')
            art_urls = chest_images.evaluate_all('images => images.map(el => el.src)')
            assert len(set(art_urls)) == 2 and all(url.endswith('.webp') for url in art_urls), (width,lang,'VIP chest art must be 2 real WEBP assets')
            page.wait_for_function("""() => {
                const images=[...document.querySelectorAll('.vip-chest-card img')];
                return images.length===2 && images.every(el => el.complete && el.naturalWidth > 0);
            }""", timeout=8000)
            assert chest_images.evaluate_all('images => images.every(el => el.naturalWidth >= 160)'), (width,lang,'Low-resolution VIP chest icon reused')
            assert all(img.bounding_box()['height'] >= 98 for img in chest_images.all()), (width,lang,'VIP illustrations too small in cards')
            cards.nth(0).click()
            assert vip.locator('[data-testid="vip-chest-demo"]').count() == 1
            vip.locator('[data-testid="vip-chest-demo-open"]').click()
            assert vip.locator('[data-testid="vip-chest-opening-stage"]').count() == 1
            page.wait_for_timeout(880)
            assert vip.locator('[data-testid="vip-chest-demo-reward"]').count() == 1
            assert vip.locator('.vip-demo-reward-grid span').count() == 3
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'VIP chest horizontal overflow'
            if width == 360 and lang == 'ru':
                page.screenshot(path='/tmp/territory-vip-chest-daily-360.png')
            vip.locator('.vip-close-demo').click()
            cards.nth(1).click()
            vip.locator('[data-testid="vip-chest-demo-open"]').click()
            page.wait_for_timeout(880)
            assert vip.locator('[data-testid="vip-chest-demo-reward"]').count() == 1
            if width == 360 and lang == 'ru':
                page.screenshot(path='/tmp/territory-vip-chest-weekly-360.png')
            vip.locator('.vip-close-demo').click()
            badges.nth(6).click()  # VIP 7 previews without granting VIP.
            assert vip.locator('[data-testid="vip-live-tryon"]').count() == 1
            vip.locator('.vip-cosmetic-tabs button').nth(3).click()  # Full-size skin, not a ghost overlay.
            assert vip.locator('.vip-stage-skin img[data-testid="vip-stage-art"]').count() == 1
            assert 'companion-vip7.svg' in vip.locator('[data-testid="vip-stage-art"]').get_attribute('src')
            assert vip.locator('[data-testid="vip-stage-transformation"]').get_attribute('data-vip-subject') == 'companion'
            assert vip.locator('.vip-actual-companion, .vip-tryon-art').count() == 0
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'VIP try-on horizontal scroll'
            if width == 360 and lang == 'ru':
                page.screenshot(path='/tmp/territory-vip-tryon-360.png')
            page.get_by_role('button', name='Back to hero' if lang == 'en' else 'Назад к герою').click()
            hero.wait_for(timeout=5000)
            assert page.locator('[data-testid="vip-mobile-showcase"]').count() == 0
            page.locator('[data-testid="profile-appearance"] summary').click()
            assert page.locator('[data-testid="profile-appearance"] button').count() >= 4
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if width == 360 and lang == 'ru':
                page.locator('.territory-shell').evaluate('(el) => el.scrollTop = 0')
                page.screenshot(path='/tmp/territory-profile-360.png')
            # Owner-approved oak parity: fixture must render the SAME new CSS as
            # the live Hero wrapper, not only the old unskinned hero showcase.
            # The earlier 500px screenshot missed the ugly lower card section.
            page.locator('[data-testid="profile-appearance"] summary').click()
            page.locator('.territory-shell').evaluate("""el => {
                el.classList.add('territory-oak-heritage');
                const profile = el.querySelector('.territory-profile');
                const screen = document.createElement('div');
                screen.className = 'territory-screen';
                profile.before(screen);
                screen.append(profile);
            }""")
            cards = page.locator('.territory-profile > .card')
            assert cards.count() >= 4, 'Hero lower menu cards missing'
            for card in cards.all():
                metrics = card.evaluate("""el => {
                    const c = getComputedStyle(el), rope = getComputedStyle(el, '::before');
                    const r = el.getBoundingClientRect();
                    return {planks:c.backgroundImage.includes('territory-dark-oak-mobile.webp'),
                            rope:rope.content, ropeDisplay:rope.display,
                            width:r.width, left:r.left, right:r.right};
                }""")
                assert metrics['planks'], (width,lang,'Missing approved dark walnut on Hero lower card',metrics)
                assert metrics['rope'] == 'none' or metrics['ropeDisplay'] == 'none', (width,lang,'Triple rope returned',metrics)
                assert metrics['left'] >= 0 and metrics['right'] <= width + 1, (width,lang,'Hero card clipped',metrics)
            for summary in page.locator('.territory-profile > details.card > summary').all():
                metrics = summary.evaluate("""el => {
                    const c=getComputedStyle(el),r=el.getBoundingClientRect();
                    return {height:r.height,left:r.left,right:r.right,display:c.display,
                            list:c.listStyleType};
                }""")
                assert metrics['height'] >= 44 and metrics['display'] == 'flex', (width,lang,'Disclosure touch target',metrics)
                assert metrics['right'] <= width + 1, (width,lang,'Disclosure clipped',metrics)
            assert page.locator('[data-testid="vip-open-page"]').evaluate(
                "el=>getComputedStyle(el).backgroundImage.includes('territory-dark-oak-mobile.webp')"), (width,lang,'VIP entry still flat')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if width == 360:
                # Capture both actual RU/EN labels, not just the Russian oak
                # screen. These are fixture images, NOT Telegram device proof.
                page.locator('.territory-shell').evaluate("(el)=>{el.style.height='auto';el.style.overflow='visible';}")
                page.screenshot(path=f'/tmp/territory-profile-oak-360-{lang}.png', full_page=True, animations='disabled')
                if lang == 'ru':
                    page.screenshot(path='/tmp/territory-profile-oak-360.png', full_page=True, animations='disabled')
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?companion')
            companion = page.locator('[data-testid="hero-companion-journey"]')
            companion.wait_for()
            assert ('Loyal Shield' if lang == 'en' else 'Верный щит') in companion.inner_text()
            assert ('Lv. 1' if lang == 'en' else 'Ур. 1') in companion.inner_text()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            # A saved chapter with enough victories must announce the boss;
            # the art and CTA stay bound to the existing campaign, not a fake reward.
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?boss-ready')
            hero = page.locator('[data-testid="living-hero-showcase"]')
            hero.wait_for()
            assert hero.locator('.hero-showcase__chapter-track').get_attribute('aria-valuenow') == '5'
            expected = 'Boss battle unlocked!' if lang == 'en' else 'Босс готов к бою!'
            assert hero.locator('.hero-showcase__next-copy strong').inner_text() == expected
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            # Only existing inventory gear is advertised. Tapping opens the
            # actual equipment route and never auto-equips or grants an item.
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?loot')
            hero = page.locator('[data-testid="living-hero-showcase"]')
            hero.wait_for()
            loot = hero.locator('.hero-showcase__loot')
            assert loot.count() == 1
            assert 'Шлем дозорного' in loot.inner_text()
            assert loot.locator('img').evaluate('(el) => el.complete && el.naturalWidth > 0')
            loot.click()
            assert page.evaluate('window.__route') == 'equipment'
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?inventory')
            assert page.locator('.warehouse-tile__name').evaluate_all('names => names.every(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1)')
            assert page.locator('.warehouse-tile').evaluate_all('tiles => tiles.every(el => { const r=el.getBoundingClientRect(); return r.width >= 44 && r.height >= 44; })')
            tile = page.locator('.warehouse-tile').first
            tile.click()
            dialog = page.get_by_role('dialog')
            assert dialog.count() == 1
            assert dialog.locator('.inventory-item-detail').count() == 1
            close = dialog.locator('.territory-modal-close')
            rect = close.bounding_box()
            assert rect and rect['width'] >= 44 and rect['height'] >= 44
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if width == 360 and lang == 'ru': page.screenshot(path='/tmp/territory-item-360.png')
            close.click()
            assert dialog.count() == 0
            assert tile.evaluate('(el) => document.activeElement === el')
            stone = page.locator('.warehouse-tile').filter(has_text='Awakening Stone' if lang == 'en' else 'Камень пробуждения')
            stone.click()
            assert ('Obtaining and spending are paused; existing stones are safe.' if lang == 'en' else 'Получение и расход пока закрыты, имеющиеся камни сохранены.') in dialog.inner_text()
            dialog.locator('.territory-modal-close').click()
            forge = page.locator('.warehouse-tile--forge')
            forge.click()
            assert dialog.locator('.warehouse-info-content').count() == 1
            page.keyboard.press('Escape')
            assert dialog.count() == 0
            assert forge.evaluate('(el) => document.activeElement === el')
            # A long warehouse stays searchable and keeps the pinned controls reachable.
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?inventory-companions')
            bar = page.locator('[data-testid="companion-journey-actions"]')
            bar.wait_for()
            assert bar.is_visible()
            assert page.get_by_role('tab', name='Companions' if lang == 'en' else 'Спутники').get_attribute('aria-selected') == 'true'
            page.evaluate('window.__route = null')
            bar.get_by_role('button', name='Open Campaign' if lang == 'en' else 'Открыть Поход').click()
            assert page.evaluate('window.__route') == 'campaign'
            page.evaluate('window.__route = null')
            bar.get_by_role('button', name='Hero' if lang == 'en' else 'Герой').click()
            assert page.evaluate('window.__route') == 'hero'
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?inventory-many')
            search = page.locator('.compact-warehouse__search input')
            assert page.locator('.warehouse-tile').count() >= 40
            search.fill('Test material 39')
            assert page.locator('.warehouse-tile').count() == 1
            assert 'Test material 39' in page.locator('.warehouse-tile').inner_text()
            assert page.locator('[data-testid="inventory-pinned-belt"]').is_visible()
            assert page.get_by_role('tablist', name='Inventory sections' if lang == 'en' else 'Разделы инвентаря').is_visible()
            search.fill('')
            page.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?city')
            page.locator('.home-game-scene').wait_for()
            # Check the actual rendered City scene, not only Settings thumbnails.
            stage = page.locator('.live-city-stage')
            assert stage.count() == 1, (width, lang, 'Missing city scene')
            computed = stage.evaluate("""el => ({
                size: getComputedStyle(el).backgroundSize,
                image: getComputedStyle(el).backgroundImage,
                position: getComputedStyle(el).backgroundPosition,
                width: el.clientWidth,
                height: el.clientHeight
            })""")
            assert computed['size'] == 'cover, cover', (width, lang, 'Distorted city background', computed)
            assert 'winter-cliff-approved.webp' in computed['image'], (width, lang, 'Wrong approved cliff scene')
            assert computed['width'] > 0 and computed['height'] > 0, (width, lang, computed)
            assert abs(computed['width'] / computed['height'] - 800 / 1421) < 0.003, (width, lang, 'Distorted winter stage ratio', computed)
            actors = [page.locator('[data-testid="city-' + who + '-slot"]') for who in ('follower', 'hero', 'enemy')]
            boxes = [actor.bounding_box() for actor in actors]
            assert all(box and box['width'] > 48 and box['height'] > 48 for box in boxes), (width, lang, 'Missing readable actor', boxes)
            assert boxes[0]['x'] + boxes[0]['width'] + 2 < boxes[1]['x'], (width, lang, 'Companion overlaps hero', boxes)
            assert boxes[1]['x'] + boxes[1]['width'] + 2 < boxes[2]['x'], (width, lang, 'Hero overlaps foe', boxes)
            assert all(box['x'] > -1 and box['x'] + box['width'] < width + 1 for box in boxes), (width, lang, 'Character clipped', boxes)
            assert page.locator('[data-testid="city-enemy-slot"]').get_attribute('aria-label') is not None
            # The original hand-cut Viking now has independent joints in the
            # real City scene. Other unchanged appearances retain their sprite.
            rig = page.locator('[data-testid="city-hero-joint-rig"] svg[data-rig="male_viking"]')
            rig.wait_for(timeout=10000)
            assert rig.locator('[data-rig-part="head"]').count() == 1
            assert rig.locator('[data-rig-part="arm-right"]').count() == 1
            assert rig.locator('[data-rig-part="leg-left"]').count() == 1
            assert rig.get_attribute('data-motion') == 'idle'
            # A prepared goblin may now show true head/arm/leg joints;
            # other enemies must keep their original sprite and hitbox.
            assert page.locator('[data-testid="city-living-enemy"]').count() == 1
            enemy_rig = page.locator('[data-testid="city-enemy-joint-rig"] svg[data-rig="goblin"]')
            enemy_idle = enemy_rig.locator('[data-rig-part="head"]') if enemy_rig.count() else page.locator('.home-character-stage .city-enemy-idle')
            idle_nodes = [
                page.locator('.home-character-stage .city-follower-idle'),
                rig.locator('[data-rig-part="head"]'),
                enemy_idle,
            ]
            idle_styles = [node.evaluate("""el => ({
                name: getComputedStyle(el).animationName,
                duration: getComputedStyle(el).animationDuration
            })""") for node in idle_nodes]
            assert len(set(style['name'] for style in idle_styles)) == 3, (width, lang, 'Synchronized city idles', idle_styles)
            assert all(style['name'] != 'none' for style in idle_styles), (width, lang, 'Static city character', idle_styles)
            page.emulate_media(reduced_motion='reduce')
            original = page.locator('.home-character-stage .city-hero-idle')
            original.wait_for(timeout=5000)
            assert page.locator('[data-testid="city-hero-joint-rig"]').count() == 0
            assert all(node.evaluate("el => getComputedStyle(el).animationName") == 'none' for node in [
                page.locator('.home-character-stage .city-follower-idle'),
                original,
                page.locator('.home-character-stage .city-enemy-idle'),
            ]), (width, lang, 'Reduced motion must show static original art')
            page.emulate_media(reduced_motion='no-preference')
            rig.wait_for(timeout=10000)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert page.locator('.home-side').count() >= 6
            assert page.locator('.home-side').evaluate_all('buttons => buttons.every(b => { const r=b.getBoundingClientRect(); return r.width >= 40 && r.height >= 40 && r.left >= 0 && r.right <= innerWidth; })')
            page.locator('.home-profile-chip button').first.click()
            assert page.evaluate('window.__route') == 'hero'
            if width == 360 and lang == 'ru':
                page.screenshot(path='/tmp/territory-city-short-360.png')
                # A tall Telegram canvas resembles a real Samsung/iPhone game sheet.
                page.set_viewport_size({'width': 360, 'height': 760})
                page.screenshot(path='/tmp/territory-city-360.png')
                tall_boxes = [page.locator('[data-testid="city-' + who + '-slot"]').bounding_box()
                              for who in ('follower', 'hero', 'enemy')]
                assert tall_boxes[0]['x'] + tall_boxes[0]['width'] + 2 < tall_boxes[1]['x'], ('tall', tall_boxes)
                assert tall_boxes[1]['x'] + tall_boxes[1]['width'] + 2 < tall_boxes[2]['x'], ('tall', tall_boxes)
            page.close()
            # Render all three original non-Viking heroes in the actual HomeScreen.
            # Different heads, weapon arms, guard hands and legs must retain their
            # own original artwork; no substitute Viking/generic sprite is allowed.
            for appearance, portrait in (('m1', 'male_rogue'), ('f1', 'female_warrior'), ('f2', 'female_archer')):
                alt = browser.new_page(viewport={'width': width, 'height': 500})
                alt.add_init_script(f"localStorage.setItem('territory-language', '{lang}')")
                alt.goto(f'http://127.0.0.1:{server.server_port}/territory-profile-preview.html?city&appearance={appearance}')
                art = alt.locator('[data-testid="city-hero-articulated"] svg[data-original-hero="' + portrait + '"]')
                art.wait_for(timeout=10000)
                assert art.locator('[data-articulated-part]').count() == 5, (width, lang, appearance, 'Missing body joints')
                assert art.locator('image').count() == 6, (width, lang, appearance, 'Original art layers')
                assert art.locator('[data-articulated-part="head"]').evaluate(
                    "el=>getComputedStyle(el).animationName !== 'none'"), (width, lang, appearance, 'Head not alive')
                assert art.locator('[data-articulated-part="weapon"]').evaluate(
                    "el=>getComputedStyle(el).animationName !== 'none'"), (width, lang, appearance, 'Weapon not alive')
                assert alt.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width, lang, appearance, 'City clips')
                assert alt.locator('[data-testid="city-enemy-slot"]').get_attribute('aria-label')
                if width == 360 and lang == 'ru':
                    alt.screenshot(path=f'/tmp/territory-city-live-{appearance}-360.png')
                alt.emulate_media(reduced_motion='reduce')
                alt.locator('.home-character-stage .city-hero-idle').wait_for(timeout=5000)
                assert alt.locator('[data-testid="city-hero-articulated"]').count() == 0
                alt.close()
    browser.close()
server.shutdown()
print('City, profile and inventory browser checks passed: 320/360/390/430, RU/EN, short height and item dialogs.')
