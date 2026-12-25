#!/usr/bin/env bash
# Prepare the TERRITORY rewarded-video test environment on an ISOLATED
# Supabase project. Production ads stay off: this never builds the client.
# Usage (owner's machine, Supabase CLI logged in):
#   TERRITORY_ADS_TEST_CONFIRM=isolated TEST_DB_URL='postgresql://...' \
#     scripts/territory-ads-test-env.sh <test-project-ref>
# The postback key is generated locally, stored in a 0600 file and never printed.
set -euo pipefail
REF="${1:-}"
ZONE=12491928   # TERRITORY Rewarded Interstitial (never the VIKING VS ROME zone)
PROD=wmyrdpbwlkzsktnhookx VVR=cemifozgxyhnbknsexzt
die(){ echo "REFUSED: $*" >&2; exit 1; }
[[ "$REF" =~ ^[a-z0-9]{20}$ ]] || die "pass the 20-char test project ref"
[[ "$REF" != "$PROD" && "$REF" != "$VVR" ]] || die "production / VIKING VS ROME project"
[[ "${TERRITORY_ADS_TEST_CONFIRM:-}" == isolated ]] || die "set TERRITORY_ADS_TEST_CONFIRM=isolated"
[[ -n "${TEST_DB_URL:-}" && "$TEST_DB_URL" == *"$REF"* ]] || die "TEST_DB_URL must point to $REF"
[[ "$TEST_DB_URL" != *"$PROD"* && "$TEST_DB_URL" != *"$VVR"* ]] || die "TEST_DB_URL is not isolated"
cd "$(dirname "$0")/.."
KEYFILE="${TERRITORY_ADS_KEYFILE:-$HOME/.territory-ads-test-$REF.key}"
umask 077
[[ -s "$KEYFILE" ]] || openssl rand -hex 32 > "$KEYFILE"
KEY="$(cat "$KEYFILE")"; [[ ${#KEY} -eq 64 ]] || die "bad key file $KEYFILE"

echo "1/4 SQL: fixture, Dark Stones wallet, cave video (one transaction each)"
STONES=supabase/staged/territory_dark_stones_20261030.sql
psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -q -f supabase/test-env/territory_ads_fixture.sql
psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -q -c "$(sed '/^-- The player/,$d' "$STONES")"
if [[ "$(psql "$TEST_DB_URL" -tA -c "SELECT to_regclass('territory_private.cave_video_v1') IS NOT NULL")" != t ]]; then
  psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -q -f supabase/staged/territory_cave_video_v1.sql
fi
psql "$TEST_DB_URL" -v ON_ERROR_STOP=1 -q -f supabase/staged/territory_cave_video_valued_v2.sql

echo "2/4 Edge secrets (values hidden)"
npx --yes supabase secrets set --project-ref "$REF" \
  TERRITORY_MONETAG_ZONE="$ZONE" TERRITORY_MONETAG_POSTBACK_KEY="$KEY" TERRITORY_VIDEO_ENABLED=true >/dev/null

echo "3/4 Deploy cave-video (gateway JWT off: the handler checks key or Auth itself)"
npx --yes supabase functions deploy cave-video --project-ref "$REF" --no-verify-jwt

echo "4/4 Postback smoke test"
BASE="https://$REF.supabase.co/functions/v1/cave-video"
TERRITORY_ADS_BASE="$BASE" TERRITORY_ADS_KEYFILE="$KEYFILE" TERRITORY_ADS_ZONE="$ZONE" \
  node scripts/territory-ads-postback-smoke.mjs
printf '%s/postback?key=%s&ymid={ymid}&zone={zone_id}&reward={reward_event_type}\n' "$BASE" "$KEY" > "$KEYFILE.postback-url"
echo "DONE. Postback URL for the Monetag cabinet (contains the key): $KEYFILE.postback-url"
echo "Do not paste it into chat, GitHub or logs. Production remains off."
