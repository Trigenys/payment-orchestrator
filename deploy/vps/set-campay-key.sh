#!/bin/sh
# Pose une clé CamPay live dans campay.env (lue sur stdin, jamais affichée), puis active l'API quand le jeu est complet.
set -eu
case "${1:-}" in CAMPAY_LIVE_TOKEN|CAMPAY_LIVE_USERNAME|CAMPAY_LIVE_PASSWORD|CAMPAY_LIVE_WEBHOOK_KEY) ;;
  *) echo "usage: set-campay-key.sh CAMPAY_LIVE_{TOKEN|USERNAME|PASSWORD|WEBHOOK_KEY} < valeur" >&2; exit 2;; esac
IFS= read -r V || true
V=$(printf %s "$V" | tr -d '\r\n')
[ -n "$V" ] || { echo "Valeur vide : rien n'a changé." >&2; exit 3; }
case "$V" in *[[:space:]\']*) echo "Valeur avec espace ou apostrophe refusée : rien n'a changé." >&2; exit 3;; esac
if [ "$1" = CAMPAY_LIVE_WEBHOOK_KEY ] && [ ${#V} -lt 16 ]; then echo "Clé webhook trop courte (< 16) : rien n'a changé." >&2; exit 3; fi
D=/opt/payment-orchestrator; F=$D/campay.env; T=$(mktemp "$D/.campay.XXXXXX")
grep -v -e "^$1=" -e '^CAMPAY_API_ENABLED=' "$F" > "$T" || true
printf "%s='%s'\n" "$1" "$V" >> "$T"   # guillemets simples : Compose ne les interpole pas
READY=0
if grep -q '^CAMPAY_LIVE_WEBHOOK_KEY=' "$T" && { grep -q '^CAMPAY_LIVE_TOKEN=' "$T" || { grep -q '^CAMPAY_LIVE_USERNAME=' "$T" && grep -q '^CAMPAY_LIVE_PASSWORD=' "$T"; }; }; then
  echo CAMPAY_API_ENABLED=true >> "$T"; READY=1; fi
chmod 600 "$T"; mv "$T" "$F"
echo "$1 posée."
[ $READY = 1 ] || { echo "En attente de l'autre clé (jeton + clé webhook)."; exit 0; }
C="docker compose --project-directory $D -f $D/compose.yml"
$C up -d api >/dev/null 2>&1; sleep 6
$C logs --tail 5 api | grep -oE '"(paymentApiEnabled|subscriptionApiEnabled)":[a-z]+|"level":"error".{0,160}' || true
curl -fsS http://127.0.0.1:8799/health && echo
