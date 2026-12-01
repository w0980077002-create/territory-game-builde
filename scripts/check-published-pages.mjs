// Public HTTP smoke check only: does not log in or mutate real player accounts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
const base = 'https://w0980077002-create.github.io/territory-game-builde/';
let lastError;
for (let attempt = 0; attempt < 12; attempt++) {
  try {
    const response = await fetch(base, { signal: AbortSignal.timeout(20_000), cache: 'no-store' });
    assert.equal(response.status, 200, 'Published homepage must respond successfully');
    const html = await response.text();
    const expectedSha = process.env.EXPECTED_PAGES_SHA;
    if (expectedSha) {
      assert.match(expectedSha, /^[a-f0-9]{40}$/i, 'Expected Pages revision must be a Git SHA');
      const identityTag = html.match(/<meta\b[^>]*\bname=["']territory-build-sha["'][^>]*>/i)?.[0];
      const publishedSha = identityTag?.match(/\bcontent=["']([a-f0-9]{40})["']/i)?.[1];
      assert.equal(publishedSha, expectedSha,
        'Published Pages revision does not match the completed deploy workflow (stale or missing release)');
    }
    const entry = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map(match => match[1]).find(src => { const url = new URL(src, base); return url.origin === new URL(base).origin && /\/assets\/.*\.js$/.test(url.pathname); });
    assert.ok(entry, 'Published page must reference a JavaScript entry');
    const url = new URL(entry, base);
    assert.equal(url.origin, new URL(base).origin, 'Entry must use the Pages origin');
    const asset = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    assert.equal(asset.status, 200, 'Published JavaScript must exist');
    const source = await asset.text();
    assert.ok(source.length > 10_000, 'Entry must contain the built game');
    assert.ok(source.includes('wmyrdpbwlkzsktnhookx.supabase.co'), 'Published game must use the V1 database');
    if (expectedSha) {
      // Real published binary check, not a source-code or CI-green assumption.
      const frameUrl = new URL('assets/territory/ui/honors/mortarion-lord-approved.avif',base);
      const frameResponse = await fetch(frameUrl,{ signal:AbortSignal.timeout(20_000), cache:'no-store' });
      assert.equal(frameResponse.status,200,'Approved transparent Mortarion frame missing from published game');
      const bytes = Buffer.from(await frameResponse.arrayBuffer());
      assert.equal(bytes.length,10787);
      assert.equal(createHash('sha256').update(bytes).digest('hex'),
        '7830e264d961ba609d62f87fbee9b80258e34600f52ca1a15955a38f1b936624',
        'Published Mortarion frame must be the owner-approved pixels, not previous art');
    }
    const winterArtPath = 'assets/territory/events/frost-titan.webp';
    const winterArtSource = new URL('../public/' + winterArtPath, import.meta.url);
    if (expectedSha && existsSync(winterArtSource)) {
      assert.ok(source.includes('territory_winter_marathon_state_v1'), 'Published City entry must use the winter state RPC');
      const winterChunk = source.match(/WinterMarathonScreen-[\w-]+\.js/)?.[0];
      assert.ok(winterChunk, 'Published client is missing the winter raid route');
      const [chunkResponse, artResponse] = await Promise.all([
        fetch(new URL('assets/' + winterChunk, base), { signal: AbortSignal.timeout(20_000) }),
        fetch(new URL(winterArtPath, base), { signal: AbortSignal.timeout(20_000), cache: 'no-store' }),
      ]);
      assert.equal(chunkResponse.status, 200, 'Published winter raid route is unavailable');
      assert.ok((await chunkResponse.text()).includes('Коллективные подарки'), 'Published route is missing the Frost Titan display');
      assert.equal(artResponse.status, 200, 'Published Frost Titan artwork is unavailable');
      const artDigest = value => createHash('sha256').update(value).digest('hex');
      assert.equal(artDigest(Buffer.from(await artResponse.arrayBuffer())), artDigest(readFileSync(winterArtSource)),
        'Published Frost Titan artwork must match the release');
      const layers = ['winter-citadel','winter-titan-body','winter-titan-head','winter-titan-axe','winter-gild','winter-banner','winter-chest-open','winter-chest-sealed'];
      if (existsSync(new URL('../public/assets/territory/events/winter-citadel.webp', import.meta.url))) {
        assert.ok(source.includes('territory_winter_marathon_presentation_v1'), 'Published raid is missing the presentation RPC');
        await Promise.all(layers.map(async layer => {
          const path = `assets/territory/events/${layer}.webp`;
          const delivered = await fetch(new URL(path, base), { signal: AbortSignal.timeout(20_000), cache: 'no-store' });
          assert.equal(delivered.status, 200, `Published winter layer is unavailable: ${layer}`);
          assert.equal(artDigest(Buffer.from(await delivered.arrayBuffer())),
            artDigest(readFileSync(new URL('../public/' + path, import.meta.url))), `Published winter layer differs: ${layer}`);
        }));
        console.log('Published layered scene and open treasury artwork verified');
      }
      console.log('Published winter marathon route, City state RPC wiring and boss art verified');
    }
    console.log(`Published Pages HTTP smoke PASS: ${base}, entry ${url.pathname}, revision ${expectedSha || 'not enforced'}`);
    process.exit(0);
  } catch (error) {
    lastError = error;
    if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 5_000));
  }
}
throw lastError;
