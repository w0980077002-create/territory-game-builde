"""Reproduce #466 via real PvE UI and a synthetic snapshot/CAS transport.

Build with node scripts/build-combat-preview.mjs, then run this file.
The case records current behavior. Remove or invert its reproduction
assertions when the classic modes use an authoritative session.
"""
from dataclasses import dataclass
from pathlib import Path
import mimetypes
import os
import shutil
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "http://territory-fixture.invalid"
ELIXIR = "Test attack elixir"


@dataclass
class SnapshotStore:
    quantity: int = 1
    revision: int = 0

    def commit(self, expected_revision, quantity):
        if expected_revision != self.revision:
            return False
        self.quantity = quantity
        self.revision += 1
        return True


def route_asset(route):
    path = urlparse(route.request.url)
    if path.netloc != "territory-fixture.invalid":
        route.abort()
        return
    file = Path("/tmp/territory-combat-preview.html") if path.path == "/" else ROOT / "public" / path.path.lstrip("/")
    if not file.is_file():
        route.fulfill(status=404)
        return
    route.fulfill(path=file, content_type=mimetypes.guess_type(file)[0])


def enter(page, scene, store):
    page.goto(f"{ORIGIN}/?scene={scene}&auditBelt={store.quantity}")
    page.wait_for_function("Boolean(window.__combat)")
    return store.revision


def quantity(page):
    return page.evaluate("window.__combat.game().belt[0]?.qty ?? 0")


def drink(page):
    page.get_by_role("button", name=ELIXIR, exact=True).click()
    page.get_by_text("+10 к атаке до конца боя", exact=True).wait_for()
    assert quantity(page) == 0


with sync_playwright() as playwright:
    executable = os.environ.get("CHROMIUM_EXECUTABLE") or shutil.which("chromium") or shutil.which("google-chrome")
    browser = playwright.chromium.launch(executable_path=executable, args=["--no-sandbox"])
    for scene in ("pve", "trial"):
        first = browser.new_page(viewport={"width": 360, "height": 740})
        second = browser.new_page(viewport={"width": 390, "height": 740})
        for page in (first, second):
            page.route("**/*", route_asset)
            page.add_init_script("localStorage.setItem('territory-language', 'ru')")

        store = SnapshotStore()
        enter(first, scene, store)
        drink(first)
        assert first.get_by_role("button", name=ELIXIR, exact=True).count() == 0, "second tap has no charge"

        # Request never reached the server. New mount reads the original save.
        enter(first, scene, store)
        assert quantity(first) == 1
        drink(first)

        # Commit happened, but its response was lost. Retry the old revision.
        assert store.commit(0, quantity(first))
        assert not store.commit(0, quantity(first))
        enter(first, scene, store)
        assert quantity(first) == 0
        assert first.get_by_text("+10 к атаке до конца боя", exact=True).count() == 0

        # Two independent mounts from the same saved revision. Both effects
        # happen before either write. Deliver the two in-flight saves in order.
        store = SnapshotStore()
        first_revision = enter(first, scene, store)
        second_revision = enter(second, scene, store)
        drink(first)
        drink(second)
        assert store.commit(first_revision, quantity(first))
        assert not store.commit(second_revision, quantity(second))
        assert (store.quantity, store.revision) == (0, 1)
        print(f"{scene}: effects=2, accepted debits=1 across two devices. Lost-before-commit restores the charge. Lost ACK does not debit twice.")
        first.close()
        second.close()
    browser.close()
