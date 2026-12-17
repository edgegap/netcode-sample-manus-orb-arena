# Orb Arena: a Manus game on Edgegap

![Two drones in one Orb Arena match](docs/images/card.jpg)

A 2-4 player neon drone arena made with [Manus](https://manus.im) Game Dev, hosted on [Edgegap](https://edgegap.com): one authoritative server per match, near the players, that stops itself when the match is over. Finding a match through the Edgegap matchmaker is **optional**; without it the game works exactly as Manus built it (room code + server address).

Manus Game Dev asks for a Manus Cloud Computer before it writes a multiplayer game. This sample is what you get by asking Manus for a self-hostable server instead and running that server on Edgegap. The tag [`manus-original`](../../tree/manus-original) is Manus's untouched output; every change after it is in the history.

## What's here

| Path | What |
|---|---|
| `server/` | Node.js WebSocket server (Manus), `src/edgegap.js` (self-stop + matchmaker tickets, inert off Edgegap), `Dockerfile` |
| `client/` | Browser client (Manus): canvas game, room code, `?server=`; optional FIND MATCH (`config.js`) |
| `matchmaker/arena.json` | Edgegap matchmaker config: profile `arena`, 2-4 players, a solo match after 20 s |
| `scripts/edgegap-setup.mjs` | Registry, app version and matchmaker through the Edgegap API |
| `tests/` | `e2e.mjs` (matchmaker end to end), `ws-check.cjs` (message counts per client), `two-players.cjs`, `mock-delete.cjs` (local self-stop check) |

## Run it locally

```bash
cd server && npm install && npm start          # ws://localhost:8787/ws
cd client && python -m http.server 8091        # open http://localhost:8091/ in two tabs, same room code
```

## Set up with the API

One script does it all on your own Edgegap account with API v3, no dashboard steps: registry, short-lived push credentials, `docker build` + push (tagged with the UTC build time), app + app version (port **8787**, protocol **WS**, TLS Upgrade on, restart policy `never`), the matchmaker from `matchmaker/arena.json` (free tier), start, and the URL + token.

```bash
export EDGEGAP_API_TOKEN="token <your API token>"   # Edgegap dashboard > Account > API tokens
node scripts/edgegap-setup.mjs                      # needs Node.js 22 and Docker
```

```powershell
$env:EDGEGAP_API_TOKEN = "token <your API token>"
node scripts/edgegap-setup.mjs
```

It is idempotent (reuses the registry, the app and a matchmaker with the same `--name`), prints the matchmaker **URL** and **token** without writing them to any tracked file, and takes `--app`, `--name`, `--version`, `--origin <page origin>` (added to `allowed_cors_origins`), `--skip-image`, `--image-only` and `--delete` (stop and remove the matchmaker). Put the printed URL and token in `client/config.local.js` (git-ignored) or open the client with `?mm=<url>&token=<token>`: the lobby shows FIND MATCH. A free account has up to 3 matchmakers.

The same calls by hand (`$AUTH` is your token, `Authorization: $AUTH`):

```bash
H='content-type: application/json'; API=https://api.edgegap.com
# 1. registry, then a short-lived push credential (use .username and .secret)
curl -sX POST $API/v3/container-registry -H "Authorization: $AUTH"
curl -sX POST $API/v3/container-registry/short-lived-credentials -H "Authorization: $AUTH" -H "$H" -d '{"label":"manual"}'
docker build --platform linux/amd64 -t registry.edgegap.com/<project>/manus-orb-arena:<YYYYMMDD-HHMM> server
echo "<secret>" | docker login registry.edgegap.com --username <username> --password-stdin
docker push registry.edgegap.com/<project>/manus-orb-arena:<YYYYMMDD-HHMM>
curl -sX DELETE $API/v3/container-registry/short-lived-credentials/<id> -H "Authorization: $AUTH"
# 2. app and version
curl -sX POST $API/v1/app -H "Authorization: $AUTH" -H "$H" -d '{"name":"manus-orb-arena","is_active":true,"image":"<base64 icon>"}'
curl -sX POST $API/v1/app/manus-orb-arena/version -H "Authorization: $AUTH" -H "$H" -d '{"name":"<tag>","is_active":true,"docker_repository":"registry.edgegap.com","registry_profile":"Edgegap","docker_image":"<project>/manus-orb-arena","docker_tag":"<tag>","req_cpu":256,"req_memory":512,"req_video":0,"max_duration":30,"restart_policy":"never","ports":[{"name":"gameport","port":8787,"protocol":"WS","to_check":true,"tls_upgrade":true}]}'
# 3. matchmaker: "config" = matchmaker/arena.json with application.name/version set
curl -sX POST $API/v3/managed-services/matchmaking/instances -H "Authorization: $AUTH" -H "$H" -d '{"name":"manus-orb-arena","tier":"free","location":null,"service_version":"3.3.3","config":{...}}'
curl -sX POST $API/v3/managed-services/matchmaking/instances/<id>/start -H "Authorization: $AUTH"
curl -s $API/v3/managed-services/matchmaking/instances/<id>/access -H "Authorization: $AUTH"   # url + token
```

Prefer the dashboard? It works too: Matchmakers → Create → upload `matchmaker/arena.json`.

Without a matchmaker, deploy one server from the app version (`POST /v1/deploy`, the Edgegap MCP or the dashboard) and open the client with `?server=wss://<fqdn>:<external port>/ws&room=ARENA1` in two tabs.

The matchmaker Auth Token is a client token meant to ship in game clients; it gives no access to your Edgegap account. Never put your Edgegap API token in the client.

### Test it

```bash
cd tests && npm install
MM_URL=<matchmaker url> MM_TOKEN=<token> node e2e.mjs 2        # 2 headless players: match, play the 3-minute match, server stops itself
```

## How the server behaves on Edgegap

- `ARBITRIUM_*` variables present → it stops its own deployment when nobody joined in 120 s, everyone left 30 s ago, or the match ended 60 s ago (`EDGEGAP_NO_JOIN_SEC`, `EDGEGAP_EMPTY_SEC`, `EDGEGAP_RESULTS_SEC`).
- Started by the matchmaker (`MM_TICKET_IDS` present) → only the matched tickets get a seat (others get `NOT_MATCHED`), and the match starts when every matched player is in, or 15 s after the second one.
- Anywhere else (your machine, the `pkg` binaries Manus builds) → none of this runs.

## Verified (2026-11-20, Edgegap, Toronto)

- Direct deploy: two scripted players got 15 snapshots/s over `wss://`; two browser tabs played one match; the deployment stopped itself ~36 s after both left.
- Matchmaker: two browser tabs clicked FIND MATCH, were matched (`HOST_ASSIGNED` in under 20 s, image not cached), landed on the same deployment and played; a third client without a ticket was refused; the deployment stopped itself within 40 s of both leaving.

## Changes from Manus's output

- Snapshots stopped after the first one (`room.revision % 2` while sending bumps `revision`): fixed to every 2nd tick.
- A replaced socket's close handler cleared the new socket (reconnect): guarded.
- Added `src/edgegap.js`, the Dockerfile, the optional matchmaker, a clean socket close on page exit.
