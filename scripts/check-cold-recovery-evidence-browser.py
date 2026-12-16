"""Isolated Chromium test of Web Locks and the predecessor fixture."""
from pathlib import Path
import shutil

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent
ORIGIN = "http://127.0.0.1:4173"
MODULE = ROOT / "fixtures" / "cold-recovery-evidence.mjs"

ENTRY = """<!doctype html><html><meta charset="utf-8">
<script type="module">
import * as store from '/evidence.mjs';
const request = (owner, id) => ({
  filters: {id: owner, updated_at: '2026-12-01T10:00:00.000Z'},
  columns: {updated_at: '2026-12-01T10:00:00.001Z', gold: 50, gems: 7, game_state: {saveWriteId: id}},
});
const journal = owner => JSON.stringify({
  playerId: owner, baseRevision: '2026-12-01T10:00:00.000Z', snapshot: {chapterWins: 1},
});
const run = (owner, op, locks = navigator.locks) => store.withEvidenceLock(locks, owner, op);
window.fixture = {
  capture: (owner, id) => run(owner, () => store.capturePredecessor(localStorage, owner, request(owner, id))),
  bind: (owner, id) => run(owner, () => store.bindPredecessor(localStorage, owner, id, journal(owner))),
  held: (owner, id) => {
    void run(owner, () => new Promise(resolve => {
      window.release = () => resolve(store.capturePredecessor(localStorage, owner, request(owner, id)));
      document.body.dataset.holding = 'true';
    })).then(result => { window.heldResult = result; });
  },
  active: owner => store.readBoundPredecessor(localStorage, owner, journal(owner)),
  withoutLocks: owner => store.withEvidenceLock(null, owner,
    () => store.capturePredecessor(localStorage, owner, request(owner, 'unsupported'))),
  raw: owner => localStorage.getItem(store.evidenceKey(owner)),
  clear: (owner, id, outcome, differentJournal = false) => run(owner, () => store.clearConfirmedPredecessor(
    localStorage, owner, id, journal(owner) + (differentJournal ? ' ' : ''), async () => {
      if (outcome === 'offline') throw Error('readback unavailable');
      if (outcome === 'replaced') localStorage.setItem(store.evidenceKey(owner), 'newer evidence');
      return outcome !== 'refused';
    },
  )),
  saveWal: owner => localStorage.setItem('fixture:wal:' + owner, journal(owner)),
  wal: owner => localStorage.getItem('fixture:wal:' + owner),
  replaceRaw: (owner, raw) => localStorage.setItem(store.evidenceKey(owner), raw),
  reset: owner => run(owner, () => store.resetCorruptPredecessor(localStorage, owner)),
  conflict: (owner, id, outcome) => run(owner, () => store.clearConflictedPredecessor(
    localStorage, owner, id, journal(owner), async () => {
      const row = {id: owner, ...request(owner, id).columns};
      if (outcome === 'offline') throw Error('readback unavailable');
      if (outcome === 'missing') return null;
      if (outcome === 'other-owner') row.id = 'someone-else';
      if (outcome === 'pending') row.updated_at = request(owner, id).filters.updated_at;
      if (outcome === 'invalid-wallet') row.gems = null;
      if (outcome === 'new-id') row.game_state.saveWriteId = 'peer';
      // The other-owner response differs from the accepted advanced case
      // only by owner, so the revision would qualify without that guard.
      if (['advanced', 'replaced', 'other-owner'].includes(outcome)) row.updated_at = '2026-12-01T10:00:00.002Z';
      if (outcome === 'wallet') row.gems += 1;
      if (outcome === 'replaced') localStorage.setItem(store.evidenceKey(owner), 'replacement');
      return row;
    },
  )),
  ignoredDelete: (owner, id) => run(owner, () => store.clearConfirmedPredecessor(
    {getItem: key => localStorage.getItem(key), removeItem() {}}, owner, id, journal(owner), async () => true,
  )),
};
</script><body></body></html>"""


def serve(route):
    if route.request.url == ORIGIN + "/":
        route.fulfill(body=ENTRY, content_type="text/html")
    elif route.request.url == ORIGIN + "/evidence.mjs":
        route.fulfill(body=MODULE.read_text(encoding="utf-8"), content_type="text/javascript")
    else:
        route.abort()


def open_tab(context):
    page = context.new_page()
    page.goto(ORIGIN + "/")
    page.wait_for_function("!!window.fixture && !!navigator.locks")
    return page


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        executable_path=shutil.which("chromium") or shutil.which("google-chrome"),
        args=["--no-sandbox"],
    )
    context = browser.new_context()
    context.route("**/*", serve)
    a, b = open_tab(context), open_tab(context)

    a.evaluate("fixture.held('hero', 'first')")
    a.wait_for_selector("body[data-holding=true]", state="attached")
    assert b.evaluate("fixture.capture('hero', 'rival')") is False
    assert b.evaluate("fixture.raw('hero')") is None
    assert b.evaluate("fixture.capture('another', 'independent')") is True
    a.evaluate("release()")
    a.wait_for_function("window.heldResult === true")
    assert b.evaluate("fixture.capture('hero', 'rival')") is False
    assert b.evaluate("fixture.bind('hero', 'first')") is True
    a.reload()
    a.wait_for_function("!!window.fixture")
    assert a.evaluate("fixture.active('hero').request.columns.game_state.saveWriteId") == "first"

    linked = a.evaluate("fixture.raw('hero')")
    for statement in (
        "fixture.clear('hero', 'rival', 'confirmed')",
        "fixture.clear('hero', 'first', 'confirmed', true)",
        "fixture.clear('hero', 'first', 'offline')",
        "fixture.clear('hero', 'first', 'refused')",
        "fixture.ignoredDelete('hero', 'first')",
    ):
        assert a.evaluate(statement) is False, statement
        assert b.evaluate("fixture.raw('hero')") == linked, statement
    assert a.evaluate("fixture.clear('hero', 'first', 'confirmed')") is True
    assert b.evaluate("fixture.raw('hero')") is None
    assert b.evaluate("fixture.capture('hero', 'next')") is True
    assert b.evaluate("fixture.bind('hero', 'next')") is True
    assert a.evaluate("fixture.clear('hero', 'first', 'confirmed')") is False
    assert a.evaluate("fixture.clear('hero', 'next', 'replaced')") is False
    assert b.evaluate("fixture.raw('hero')") == "newer evidence"

    assert a.evaluate("fixture.withoutLocks('unsupported')") is False
    assert b.evaluate("fixture.raw('unsupported')") is None
    a.evaluate("fixture.held('closed-tab', 'abandoned')")
    a.wait_for_function("!!window.release")
    assert b.evaluate("fixture.capture('closed-tab', 'retry')") is False
    a.close()
    b.wait_for_function("async () => !(await navigator.locks.query()).held.some(lock => lock.name.endsWith(':closed-tab'))")
    assert b.evaluate("fixture.capture('closed-tab', 'retry')") is True
    assert b.evaluate("fixture.raw('another')") is not None
    assert b.evaluate("fixture.capture('conflict-owner', 'bound')") is True
    assert b.evaluate("fixture.bind('conflict-owner', 'bound')") is True
    b.evaluate("fixture.saveWal('conflict-owner')")
    wal = b.evaluate("fixture.wal('conflict-owner')")
    linked = b.evaluate("fixture.raw('conflict-owner')")
    a = open_tab(context)
    a.evaluate("fixture.held('conflict-owner', 'busy')")
    a.wait_for_selector("body[data-holding=true]", state="attached")
    assert b.evaluate("fixture.conflict('conflict-owner', 'bound', 'advanced')") is False
    assert b.evaluate("fixture.reset('conflict-owner')") is False
    assert b.evaluate("fixture.raw('conflict-owner')") == linked
    assert b.evaluate("fixture.wal('conflict-owner')") == wal
    a.evaluate("release()")
    a.wait_for_function("window.heldResult === false")
    for outcome in ('offline', 'missing', 'other-owner', 'pending', 'invalid-wallet', 'own'):
        assert b.evaluate("result => fixture.conflict('conflict-owner', 'bound', result)", outcome) is False, outcome
        assert b.evaluate("fixture.raw('conflict-owner')") == linked, outcome
    assert b.evaluate("fixture.reset('conflict-owner')") is False
    for outcome in ('new-id', 'advanced', 'wallet'):
        assert b.evaluate("result => fixture.conflict('conflict-owner', 'bound', result)", outcome) is True, outcome
        assert a.evaluate("fixture.raw('conflict-owner')") is None
        assert a.evaluate("fixture.wal('conflict-owner')") == wal
        assert b.evaluate("fixture.capture('conflict-owner', 'bound')") is True
        assert b.evaluate("fixture.bind('conflict-owner', 'bound')") is True
    assert b.evaluate("fixture.conflict('conflict-owner', 'bound', 'replaced')") is False
    assert a.evaluate("fixture.raw('conflict-owner')") == "replacement"
    assert b.evaluate("fixture.reset('conflict-owner')") is True
    assert a.evaluate("fixture.wal('conflict-owner')") == wal
    assert b.evaluate("fixture.capture('conflict-owner', 'after-reset')") is True
    b.evaluate("fixture.replaceRaw('conflict-owner', '{\"version\":2}')")
    assert a.evaluate("fixture.reset('conflict-owner')") is False
    assert a.evaluate("fixture.raw('conflict-owner')") == '{"version":2}'
    b.evaluate("fixture.replaceRaw('conflict-owner', JSON.stringify({version:1, owner:'someone-else'}))")
    assert a.evaluate("fixture.reset('conflict-owner')") is False
    b.evaluate("fixture.replaceRaw('conflict-owner', JSON.stringify({version:1, owner:'conflict-owner'}))")
    assert a.evaluate("fixture.reset('conflict-owner')") is True
    assert a.evaluate("fixture.raw('conflict-owner')") is None
    assert a.evaluate("fixture.wal('conflict-owner')") == wal
    print("PASS #466 final conflict cleanup, explicit corrupt reset and unchanged WAL under contention")
    browser.close()

print("PASS #466 Chromium tabs: owner lock, closed tab, missing locks, exact confirmation and safe cleanup")
