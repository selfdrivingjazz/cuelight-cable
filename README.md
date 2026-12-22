# Cuelight Cable

A cable-TV experience for Cuelight screens: author **deployments** (lineups) of
numbered **channels**, schedule **blocks** of Cuelight playlists or media on them, and show a
retro channel **guide** on any Cuelight screen. Pick a channel with the screen's remote and the
guide tunes to whatever is on air.

After a restart, each published screen rejoins its last channel live. Returning to the
guide keeps it there on the next restart. Cable remembers this per screen and deployment,
even with a fresh browser profile. Deleted, retired or off-air channels open the guide.
Preview and viewer links do not change what a screen remembers.

When **Play now** interrupts Cable, **Back to TV** on the phone remote or
dashboard rejoins the saved channel live. Tuning another channel ends the
interruption and goes straight to that channel.

Cable stores schedules and screen choices in SQLite. Media and playlists live in Cuelight: blocks store
Cuelight playlist and media ids, the Cable server reads their metadata through the Cuelight
operator API, and Cable streams media with the screen's app token or plays
[verified local copies](#keep-upcoming-files-on-desktop-screens) on opted-in screens.

Keep Cable on a trusted network. Configure `CABLE_ACCESS` to protect editor writes
and enable the Cable MCP server. Without it, MCP is off and editor writes are open.

```mermaid
flowchart LR
  editor[Editor /] -->|/api| server[Cable server<br/>SQLite]
  guide[Guide /guide/] -->|schedule /api/deployments/id/presentation| server
  server -->|operator token: media, playlists, create web item| cuelight[Cuelight]
  guide -->|app token: media, remote, renewal| server
  server -->|screen's app token| cuelight
  cuelight -->|screen opens the web media item with an app token| guide
```

## Setup

Requires Node 24 and pnpm.

For Cable 0.4.x, upgrade Cuelight control to 0.7.0 first. Older controllers
reject the `frameOrigin` argument Cable uses to check whether a page can
appear in the guide.

```sh
pnpm install
pnpm build                     # editor + guide into dist/
CUELIGHT_URL=https://cuelight.example:8454 \
CUELIGHT_TOKEN=<operator token> \
CABLE_PUBLIC_URL=http://10.0.0.5:4190 HOST=0.0.0.0 \
pnpm start
```

Open `CABLE_PUBLIC_URL` (or `http://127.0.0.1:4190`) for the editor. The header badge shows
whether Cuelight is reachable and whether the token can write media.

Create the operator token in Cuelight with `media_read` (pickers, schedule metadata,
thumbnails) and, optionally, `media_write` (publish the guide or convert a channel to a playlist).

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `CUELIGHT_URL` | required | Cuelight origin, e.g. `https://cuelight.example.ts.net:8443`. |
| `CUELIGHT_TOKEN` | required | Cuelight operator token (`media_read`, optionally `media_write`). |
| `CUELIGHT_CA_FILE` | none | Extra CA certificate(s), PEM, trusted when calling Cuelight (self-signed control planes). |
| `CABLE_DB_PATH` | `data/cable.db` | SQLite database (created and migrated on start). |
| `CABLE_PUBLIC_URL` | `http://HOST:PORT` | Origin screens use to reach this server; guide URLs are built from it. |
| `PORT` | `4190` | Listen port. |
| `HOST` | `127.0.0.1` | Listen address. Use `0.0.0.0` so screens on the LAN can load the guide. |

### Keep upcoming files on desktop screens

Requires Cuelight control and desktop player 0.7.0 or later. Start with one
deployment. Publish its guide, then have a Cuelight security administrator
[authorize the app and its files](https://github.com/selfdrivingjazz/cuelight#cache-files-for-an-app).
Use the published guide's origin, web media ID, deployment UUID and the **file
media IDs** of the videos, bumpers and audio tracks allowed to play offline.

Set `CABLE_APP_ASSETS` on the private Cable server to a JSON array of
`{"deploymentId":"…","token":"…"}` entries using the returned grant token.
Keep it in a private service environment file, never in the guide URL or viewer.
Restart Cable and reassign the guide to open a new session. Omit the variable
to leave all deployments streaming. Check any same-origin games and their
phone input before enabling caching: the desktop guide isolates those frames.

For games that wrap an isolated child, append `#cable-sandbox=play/` to
the wrapper's directory URL before rollout. For example, change The Bell
Below's media URL from `/bell-below/` to `/bell-below/#cable-sandbox=play/`.
A desktop guide with the bridge loads `/bell-below/play/` in its own
sandbox so the game can verify its parent and accept remote controls.
Other clients still load the wrapper. Only one child directory on the
guide's origin is allowed. Its scripts must load in an opaque frame.

Tune to a channel while online. Cable asks for the current programme and
audio, then up to 30 minutes on that channel. After 20 seconds of buffered
playback it can also request what's on either side, up to 32 MiB total.
Returning to the grid clears the request. Players with shared downloads
can start watching while the file fills. Older players stream the current
programme and cache only upcoming files. The open guide can
continue with cached files on its last valid schedule. It cannot fetch new
listings or open a website without a connection. Restarting the player requires
a connection to launch the guide again. Browsers and Android still stream.

If Cuelight restarts, streaming screens keep playing buffered video. If playback
stops, the guide retries automatically and rejoins live programmes in progress.

To stop caching, revoke the grant in Cuelight and remove the matching entry
from the server configuration. Offline screens learn about revocation when
they reconnect; existing authority expires in at most six hours.

### Watch on a private LAN

Run `node src/server/viewer-main.ts` from the built checkout as a **separate**
service, never on the editor origin. The viewer listens only on `127.0.0.1:4191`.
At its root, tap a channel to tune live, **Sound on** to listen, and **Guide**
to return. Reopening a background tab rejoins the current program. Unapproved
web pages, including games, show a slate. Approved sites load in the viewer's
browser and must permit framing.

Share `/?ch=66` to open channel 66 live. An exact channel ID also works.
If the channel is unknown or off air, the viewer opens the guide.

Use a private directory (0700), a separate environment file (0600), and a new
Cuelight operator with **only** `media_read`. Never reuse the editor's bearer.
For the example user unit `deploy/cable-viewer.service`, the one-time issuance
command on the control host (as the service user) is:

```bash
set -eo pipefail
umask 077
dir=/data/mars/state/cable-viewer
install -d -m 700 "$dir"
test ! -e "$dir/token"
systemd-run --user --quiet --wait --pipe --collect \
  -p EnvironmentFile=/data/mars/state/cuelight/cuelight-control.env \
  -- /data/mars/opt/cuelight/current/cuelight-control admin token create \
  --actor-name cable-viewer --scopes media_read |
  jq -er '.secret | select(type=="string" and length>0)' > "$dir/token.new"
mv "$dir/token.new" "$dir/token"
```

Cable uses a **different** bearer for its private presentation. Generate it
once in the same private directory, then add only its SHA-256 digest and the
chosen deployment to the private Cable service environment:

```bash
set -eo pipefail
umask 077
dir=/data/mars/state/cable-viewer
test ! -e "$dir/cable-token"
openssl rand -hex 32 | tr -d '\n' > "$dir/cable-token"
printf 'CABLE_VIEWER_DEPLOYMENT=%s\nCABLE_VIEWER_SHA256=%s\n' \
  5d76d1d2-770d-4cee-ba3c-c79473920ea5 \
  "$(sha256sum "$dir/cable-token" | cut -d' ' -f1)" > "$dir/projection.env"
```

Load `projection.env` as an additional `EnvironmentFile` **on private Cable**,
not the viewer. Without it, the projection is disabled. Never log Authorization
headers or put either credential in a URL. Restart both services after rotation.

Example `viewer.env` in that directory:

```ini
VIEWER_DEPLOYMENT=5d76d1d2-770d-4cee-ba3c-c79473920ea5
VIEWER_CABLE_URL=http://127.0.0.1:4190
VIEWER_CABLE_TOKEN_FILE=/data/mars/state/cable-viewer/cable-token
VIEWER_CONTROL_URL=https://saturn.tail59f599.ts.net:8470
VIEWER_CA_FILE=/data/mars/state/cuelight/tls/server-root.pem
VIEWER_TOKEN_FILE=/data/mars/state/cable-viewer/token
VIEWER_WEB_FILE=/data/mars/state/cable-viewer/weather.json
VIEWER_MBIT=100
```

Omit `VIEWER_CA_FILE` for publicly trusted control and `VIEWER_WEB_FILE` to
disable web programs. The latter is a JSON array of reviewed, exact HTTPS URLs,
including their queries. Include only public, credential-free URLs on external
origins you trust. Restart the viewer after changing the files or guide build.
Stopping the viewer does not stop the private Cable or control services.

The public origin defaults to HTTPS (`VIEWER_PUBLIC_SCHEME=https`), with a
Secure `__Host-CableViewer` cookie. For an isolated LAN serving plain HTTP,
set `VIEWER_PUBLIC_SCHEME=http` in `viewer.env`. This sends `CableViewer` only
under `/viewer/media/`, without Secure. Neither mode sets a cookie domain or
trusts forwarded scheme headers. HTTP traffic is readable and modifiable on
the network; never expose it to the Internet.

On a dedicated host, restrict source networks to the LAN and overwrite
`X-Real-IP` from the socket peer. Forward only query-free GET/HEAD for `/`,
`/assets/*`, `/skins/*`, `/viewer/presentation` and `/viewer/media/<id>/content`
to 4191, except that `/` also accepts a single `ch` parameter (one to four
digits or a channel UUID). Preserve cookies and byte ranges. Deny everything else, omit request
URLs and headers from logs, and never fall back to the editor or control.
Use a dedicated hostname: cookies are not scoped to ports.

Guide refresh grants a three-minute, IP-bound HttpOnly cookie. The viewer checks
each requested file against the selected deployment's current three-minute
playout window (cached for 15 seconds) and pins its content digest. Only tracks
audible during a scheduled cut are granted. Upgrade private Cable alongside
the viewer: only the direct loopback `GET /api/deployments/{id}/viewer-presentation`
accepts the dedicated grant. It limits playout to three minutes and grid listings
to three hours. The viewer goes off air rather than
parse a presentation over 8 MiB after decompression. The limits
are 180 requests/minute and six simultaneous media transfers per IP, 48 transfers
in total and `VIEWER_MBIT` Mbit/s aggregate media throughput (default 100).
Only publish content cleared for all viewers on that network.

### Agent access

Set `CABLE_ACCESS` to private JSON with `editor` (a SHA-256 hex digest) and
`grants` (one or more objects). Use separate random 32-byte bearers. Hash the exact
text without a newline. The editor prompts on first write and remembers its own
bearer only for that page. Use the configured public origin over HTTPS.

Each grant has `sha256`, `deployment` (UUID), `scopes` (see below),
`maxRole` (`member` by default) and
`principal`. For a direct caller, set `principal` to `{ "sub": "alice", "name":
"Alice", "role": "member" }`. To grant organizer rights set both role and
maxRole to `organizer`. Send `Authorization: Bearer …` on every Streamable HTTP
request to `/mcp`. Use a native MCP client, not a web page.

For a delegating gateway use a principal with `issuer`, `audience` (the exact
endpoint URL) and `publicKey` (Ed25519 SPKI, base64url). On `tools/call` send
`X-MCP-Delegation: payload.signature`, signing the ASCII base64url-encoded JSON
payload with Ed25519. The signature is also base64url. Claims: `type` =
`mcp-delegation-v1`, `iss`, `aud`, `sub`, `name`, `role`, `via`, `op` (unprefixed
tool), `hash` (hex SHA-256 of compact JSON arguments in wire order), `iat` and
`exp` (Unix seconds, at most 60 seconds apart), and a fresh UUID `jti`.
The gateway bearer alone cannot execute a tool.

For a shared kiosk, set `kioskSubject` (for example `kiosk:lobby`) on the
delegating principal and on both corresponding control grants. The gateway
must sign that exact `sub` with `role: kiosk` and `via: service:NAME`.
Within the grant’s scopes the kiosk can list channels, create one, append
or reorder its lineup, tune a screen and check what’s playing. It cannot
retire or delete channels or start a playback override. **Back to TV** uses
control’s `clear_override` directly. Discovery marks eligible tools with
`_meta["mcp/kiosk"]`. Control receives the kiosk role for imports and
screen changes, so enable the program grant before switching the gateway.

| Scope | Operations |
|---|---|
| `read` | Read the granted deployment, installed skins, channels, lineups, blocks, programs and presentation. |
| `channels` | Create channels and edit details, fit and audio beds. |
| `lineup` | Append or reorder repeating items. |
| `schedule` | Create and edit bookings and standalone program entries. |
| `appearance` | Edit guide settings including skin, banner, fit and scroller. Replacing bumper pools or metadata maps requires an organizer. |
| `screens` | Read and replace overrides for one node UUID on this deployment. |
| `tune` | Change one screen’s channel or read its current Cable view. |
| `library` | Browse media and playlists, including file posters up to 256 KiB. Web captures stay off MCP. |
| `editor_prepare` | Delegated service only: `prepare_editor_playlist` returns a channel’s playlist IDs, converting media-only schedules first. |
| `delete` | Retire, restore, set standby or delete a channel; remove individual bookings, programs and lineup items. Members can only do this to their own work, up to five operations per minute. |
| `audit` | Organizer: `channel_audit` shows the last 100 changes and failed attempts in this deployment or on one channel. |
| `publish` | Organizer: create or reuse app-access media for this deployment’s fixed guide URL. |
| `deployments` | Direct organizer only: create a deployment or delete the granted one if empty and unpublished. Issue a new grant to manage a new deployment. |

Follow `nextCursor` on `tools/list`. Tools returning `nextOffset` take `offset`
and `limit` (up to 50). `presentation` takes a channel ID and returns up to 50
cuts; pass `nextFrom` as `from` for the next page. Library lists use
`page.nextCursor` as `cursor`. Use `version` from a read when editing.
`deployment_update` and `channel_update` take just the changes; `block_update`,
`program_update` and `screen_update` replace the specified record.
For `screen_update`, use version 0 for a screen without saved choices and
`settings: {}` to restore inheritance. Running guides refresh within a minute.
`skins` lists installed IDs; installing a package is a local operation.

Use `tune` with `{"node":"mars37","channel":"DooM tv"}` or a channel number.
Instead of `channel`, pass `direction` (`up`, `down` or `guide`). A tune ends
any temporary override. If the screen normally shows something other than
Cable, tuning replaces that assignment with the published guide.
Check `confirmed` or call `now_playing` with `{"node":"mars37"}`. A pending
command expires after 45 seconds; a report older than 25 seconds is unknown.
The editor API uses `POST /api/deployments/{id}/tune` with the same body and
`GET /api/deployments/{id}/now-playing?node=mars37`. Phone input can stay off.
On updated guides, `programId` identifies the on-air cut, `mediaId` identifies
its library item (absent for slates), and `resumeLabel` names the saved choice.
`lineupReady` is false if the lineup failed to load and true once the guide has
loaded its channels. Earlier guides omit this field. A tune sent while the
lineup loads waits in the screen's mailbox.

Give the signed control bridge below `node_signal`, `program_state` and
`launch_program` scopes. Set `programMediaId` to this deployment’s published
guide, `signalTypes` to `["cable.tune.v1"]` and `nodeIds` to the allowed
screen IDs (or `["*"]` for all screens). Keep the Cable `tune` scope.
Upgrade Cable first. On control 0.5.2 keep its `tune` scope and `cableMediaId`
until the control upgrade. Guides already open on 0.5.2 can still change
channels, but can’t distinguish a remote tune from local input to the same
channel. Until they reload, `tune` returns `confirmed: false`. Use
`now_playing` to check what the screen shows.

Use `channels` for versions and `lineup_add` for repeating half-hour slots.
Pass an existing `mediaId` or a public HTTPS video or page as `webUrl`.
Cable checks whether the site allows the guide to embed the page. If it
refuses, use the site's embed URL. A `warning` on a successful addition means
the site blocked the import check with HTTP 401 or 403. Check playback on
the screen before announcing the channel.
For URL imports set `CABLE_CONTROL_IMPORT` to private JSON with `url` (the
control `https://hostname:port/mcp`), `caFile`, `issuer`, `bearer` and
Ed25519 `privateKey` (PKCS#8, base64url). Cable connects to 127.0.0.1 with
that TLS hostname and CA. Configure a separate member-level `import` grant
in control for this issuer and key. Cable signs the verified contributor's
ID and name for each import. Without this grant, use media IDs.
An editor booking overrides overlapping slots. Members can edit one another's
lineups; only creators or organizers can retire, restore or delete. Deletion
requires retirement first, and only organizers can delete other contributors'
work. The optional `scheduler` grant (`sha256`, `deployment`) permits local
schedule automation to append blocks and prune its own unedited, expired ones.

### Playlist editing

For `editor_prepare`, set `editorService` on the grant to the exact signed
`via`, e.g. `service:editor`. Only delegated members and organizers with
numeric subjects can call it. Pass `{channelId}`. The result is `{playlistIds}`
in airing order, starting with the current slot and listing past bookings
last. A mixed schedule keeps its existing playlists. An empty
channel, unplayable or protected item, or fractional duration prevents conversion.

Converted slots retain their time windows, repeats and padding. Each follows
its position in the playlist, so reordering items changes playback. If the list
grows, Cable divides it among fixed slots in order. Repeating schedules
continue through the new order across cycles. Appending, removing or
reordering lineup entries changes the cycle clock. If the list shrinks, it wraps.

With a scheduler, set `CABLE_EXTENDER_PLAN` and `CABLE_EXTENDER_OWNED` to the
absolute paths of the JSON roster (`deploymentId`, `channels` keyed by ID with
`anchor`, `minutes`, `block`) and owned block ID array. Before each roll, use
the local scheduler bearer to read `GET /api/channels/{id}/extender`. Prefer
its `template` over the roster, skip additions when `recurring` is true, and
send its `version` as `X-Cable-Channel-Version` on each POST and DELETE.
Prune owned blocks only at `ownedVersions[id]` (default 1) using `If-Match`.
Refresh after a conflict.

Adding a repeating lineup suspends the extender, not its saved playlist.
The lineup can have its own conversion. Removing the last lineup item
resumes the extender with its previous playlist. `editor-list` shows the
extender as `active` or `suspended`.

Use `pnpm cable editor-list` with the service’s database settings to find a
conversion. Retry an interrupted request with the same channel. To undo an
applied conversion, run `pnpm cable editor-restore <conversion-id>` with the
same roster settings. Restore includes subsequent rolls and skips expired
blocks pruned by the scheduler. It refuses intervening channel, booking or
template edits. Removing the last reference to a converted playlist marks
its conversion `stale`. The snapshot and playlist remain available.

## Authoring

- **Deployments**: time zone, [skin and auto-scroll](skins/README.md), display scale, guide slot size and horizon, default tune
  behaviour, and bumper pools. Guide slot size controls the grid; it does not round the schedule.
- **Channels**: number (unique per deployment), name, callsign, accent colour, enabled/standby,
  and an optional default audio bed.
- **Blocks**: order Cuelight playlist and media segments. Repeat a segment a set number of
  times, or set the final segment to repeat until the block ends. Otherwise the whole sequence
  repeats. Direct media in a composed block need a duration; omit it when one item should hold
  for the whole block. Authored windows on one channel cannot overlap. An unsupported playlist
  item keeps its slot. Cable plays MP4, JPEG, PNG, WebP, and web pages.
- **Padding**: align the block end to the next slot in the deployment time zone, for example
  `:00` / `:30`. An aligned end is not moved. During daylight saving changes, skipped times do
  not air and repeated times can air twice. The next scheduled block takes precedence.
  Padding fits complete runs (one pass of a playlist or one media segment), then plays whole
  bumpers that fit, and loops or holds a slate for any remainder. Optional breaks between
  programme items use the same pool. Bumpers and slates play on the channel, not in the listings.
- **Audio bed**: choose ordered audio files, give their durations, and set a level. The bed
  follows the block clock through visual cuts. Mix keeps the video soundtrack; Replace mutes
  it. If the browser blocks sound, use **Enable audio** on the player. Cable cannot mute audio
  inside a cross-origin web page; turn it off at the source (for WeatherStar, use
  `mediaPlaying=false`).
- **Programs**: standalone programme entries with metadata, kept for authoring (the guide plays
  blocks).

The guide checks for edits every minute. If a remote tune names a channel
the screen hasn’t seen yet or has no current programme for, the screen
checks again immediately. It reuses unchanged half-hour sections and
keeps the full guide horizon across a lost connection.

## Putting the guide on a screen

Each deployment's page shows its **Guide URL**:
`${CABLE_PUBLIC_URL}/guide/?deployment=<deployment id>`.

1. Click **Add to Cuelight**. The server creates (or reuses) a Cuelight web media item for that
   URL, titled `Cable · <deployment>`, with *Cuelight app* access enabled. If the token lacks
   `media_write`, the page shows the URL instead: add it in Cuelight as a web item and turn on
   “Cuelight app — give this page access to the screen's remote and the media library”.
2. In Cuelight, assign that web media item to a screen.

The screen opens the guide with `#cuelight-token=…&cuelight-api=…` appended. The guide strips
the fragment and uses Cable's own origin for media, signals, channel choices, remote input, game controls and token
renewal. Cable relays only these `/api/v1/app/` calls to `CUELIGHT_URL` with the screen's
token. Screens need no separate route to the controller from the guide. Don't log request
URLs on your reverse proxy: media requests include `access_token` in the query string.

Arrows move through channels, Enter tunes, Channel Up/Down
and channel numbers tune directly, Guide/Back return to the guide, volume and mute work while
watching. If the player shows the phone remote QR, Cable leaves the bottom-right corner
clear. On older players, the QR appears in the guide instead.

**Info bar** defaults to four seconds on channel changes. Choose **Every item** to show
it at each cut, including ads, or **Off** to hide it. Set the default in deployment settings
or change one screen from the phone's App tab while the guide is open. Gallery credits
stay visible regardless of this setting; the channel label follows the info bar setting.

**Picture background** fills unused space with a blurred, dimmed picture by default.
Choose **Black** for plain bars. Video and images always keep their original proportions.
Set `fit` to `blur-fill` or `black` on a deployment or channel. A screen’s choice in
the phone’s App tab takes priority; **Use channel setting** restores inheritance.

Opened without a token (e.g. the **Preview** link in the editor), the guide renders the schedule
in preview mode with thumbnails proxied by the Cable server. The keyboard stands in for the
remote: arrows, Enter, Escape/Backspace, PageUp/PageDown for channel up/down, digits for a
channel number, `G` for the guide, `I` (Info) to cycle skins, `M` and `+`/`-` for audio.

With **Join in progress**, the tuned player seeks to the on-air offset.
A looping video wraps at its source duration; a website runs on its own clock.
Set **On tune** on a block to override its deployment. Gallery mode shows the current title
and attribution through programme, bumper and slate cuts. The screen's Gallery setting wins
over Cable's deployment default. Add the artist in Cuelight and put `Credit: …` on a separate
line in the media description for any additional credit.

The guide shows saved posters for videos and images, and station art for
websites, games and missing posters. Only tuning starts playback. Screens
use the 1080p video when the display supports it, otherwise 720p. If no
suitable rendition is ready, the original plays unless it needs HEVC decoding.

Web programmes play in an `<iframe>` at the media item's URL, in preview mode too.
RetroCast and WeatherStar kiosk forecasts keep their broadcast aspect ratio; other
sites get the full viewport.
The frame may autoplay and go fullscreen; it is sandboxed to scripts, its own origin's storage,
forms and pointer lock (no top-level navigation, popups or dialogs), and if the page takes
keyboard focus the guide takes it back so the remote keeps working.

## Scripted setup

Use `GET /api/openapi.json` for the Cable OpenAPI 3.1 contract. With `CABLE_ACCESS`
set, send the editor bearer for writes and for targeted screen reads. The
examples below assume an isolated local instance without `CABLE_ACCESS`.
Times are RFC 3339; updates are
full replacements (`PATCH` takes the same body as `POST`) and need `If-Match` with the `ETag`
from the last read (`"v1"`, …); deletes need it too. Errors are `{"error", "field"?}` with 400
(validation), 404, 409 (overlap or stale `If-Match`) or 502 (Cuelight).

```sh
CABLE=http://127.0.0.1:4190

# Cuelight library, as the server's token sees it (kind=file|web, search=…, cursor=…)
curl -s "$CABLE/api/cuelight/media?kind=web" | jq '.items[] | {id, title, url}'
curl -s "$CABLE/api/cuelight/playlists" | jq '.items[] | {id, name, items: [.items[] | {mediaId, durationSeconds}]}'

# Deployment: name and timezone required; theme nebula|gallery|noir, guideDensity
# quarter-hour|half-hour|hour, guideHorizonSeconds 3600..2678400 (default 86400)
DEP=$(curl -s -X POST $CABLE/api/deployments -H 'Content-Type: application/json' \
  -d '{"name":"Turf TV","timezone":"America/Los_Angeles","theme":"nebula"}' | jq -r .id)

# Channel: number (unique per deployment) and name required; callsign, description,
# accent (CSS colour), enabled (default true), standby (default false)
CH=$(curl -s -X POST $CABLE/api/deployments/$DEP/channels -H 'Content-Type: application/json' \
  -d '{"number":3,"name":"Turf","callsign":"TURF","accent":"#5eead4"}' | jq -r .id)

# Block: ordered segments, title, startsAt < endsAt. Play one clip twice,
# then cycle through a playlist; join mid-programme and align to :00/:30.
curl -s -X POST $CABLE/api/channels/$CH/blocks -H 'Content-Type: application/json' \
  -d '{"segments":[{"mediaId":"<clip id>","durationSeconds":45,"repeat":2},{"playlistId":"<playlist id>","repeat":"fill"}],"title":"Turf mix","startsAt":"2026-10-09T19:00:00Z","endsAt":"2026-10-09T20:20:00Z","seekPolicy":"live","padding":{"intervalMinutes":30}}'

# Change it later (If-Match from the block's ETag)
curl -s -X PATCH $CABLE/api/blocks/<block id> -H 'Content-Type: application/json' -H 'If-Match: "v1"' \
  -d '{"segments":[{"playlistId":"<playlist id>"}],"title":"Turf mix","startsAt":"2026-10-09T19:00:00Z","endsAt":"2026-10-09T20:00:00Z"}'

# What screens will show, and the guide URL
curl -s $CABLE/api/deployments/$DEP/presentation | jq '.occurrences[] | {title, startsAt, endsAt, media}'
curl -s $CABLE/api/deployments/$DEP | jq -r .guideUrl

# Put the guide in Cuelight as an app-access web item (needs media_write; otherwise 403 with
# the guideUrl to add by hand, e.g. with the cuelight CLI)
curl -s -X POST $CABLE/api/deployments/$DEP/cuelight-media | jq '{media: .media.id, guideUrl: .deployment.guideUrl}'
```

A deployment's `bumperPools` array takes objects with `id`, `name`, `order` (`ordered` or
`shuffle`), `items` (`{mediaId, durationSeconds}`) and optional `slateMediaId`. Choose a pool in
a block with `padding.poolId`; otherwise the first pool applies. Set `padding.breakSeconds`
for breaks between items. Use `audioBed: {tracks: [{mediaId, durationSeconds}], level, policy}`
on a channel or block, with level between 0 and 1 and policy `mix` or `replace`. A block can set
`audioBed: null` to turn off its channel's bed.

Existing SQLite blocks migrate to single segments on startup. Older create/update requests
with a top-level `mediaId` or `playlistId` still work when they omit `segments`.

Lists: `GET /api/deployments`, `/api/deployments/{id}/channels`, `/api/channels/{id}/blocks`;
single items at `/api/deployments/{id}`, `/api/channels/{id}`, `/api/blocks/{id}` (`GET`,
`PATCH`, `DELETE`). Deleting a deployment or channel deletes what it contains.

`GET /api/channels/{id}/lineup` returns the repeating items and channel ETag.
Use that `If-Match` for `POST` with `{mediaId, title?}`, `PUT` with `{order}`
(all item IDs), or `DELETE /api/channels/{id}/lineup/{itemId}`. A URL import
needs an attributed MCP caller. `GET` and `PUT /api/deployments/{id}/screens/{nodeId}`
read or replace one screen’s settings; use the returned ETag with `If-Match`
on `PUT`. The guide’s own `/screen` route still requires its Cuelight app token.

## Importing pre-split Cable data

The control plane's old Cable tables, exported as `json_agg` rows (one JSON array per table),
import with their ids intact:

```sh
CABLE_DB_PATH=data/cable.db pnpm cable import /path/to/cable-export
```

Reads `cable_deployments.json` and `cable_channels.json` (required), `cable_blocks.json` and
`cable_program_entries.json` (optional), and `media.json` to map old asset ids to their file
media ids. Playlist ids are kept as Cuelight playlist references. Re-running updates rows in
place.

## Development

```sh
pnpm typecheck    # editor/guide (DOM) and server (Node) projects
pnpm test         # vitest: presentation builder, store, importer, HTTP API against a fake Cuelight, guide state/session
pnpm build
pnpm test:vhs     # built guide in Chromium (pnpm exec playwright install chromium)
pnpm test:tuning  # channel changes, item boundaries and gallery credits in Chromium
pnpm dev          # vite on :5173, proxying /api to PORT (run `pnpm start` alongside)
```

`src/server/testing/fakeCuelight.ts` is a tiny in-memory Cuelight (operator media/playlists,
web media creation, `/app/*`) used by the tests.

### Cable API contract

`pnpm --silent openapi` prints the same contract served by `/api/openapi.json`.
`x-mcp-tools` lists each operation’s tool schemas, roles, scopes, effects and hints.
`x-native-only` explains exclusions, including app-token relays, service health
and editor connection details. The published catalog describes capabilities;
actual discovery depends on the grant.

`pnpm check:cable-contract` compares Hono routes, OpenAPI, paginated SDK
discovery and [the coverage report](cable-coverage.tsv). After reviewing a
contract change, run `pnpm generate:cable-contract` and commit the updated report.

### Cuelight API contract

Types come from Cuelight's OpenAPI document, vendored at `vendor/cuelight-openapi.yaml` and
generated into `src/cuelight-api.d.ts` (`openapi-typescript` + `openapi-fetch`). Refresh both
from a Cuelight checkout or a running server:

```sh
pnpm sync:cuelight-api ../cable/api/openapi.yaml
pnpm sync:cuelight-api https://cuelight.example:8454/api/v1/openapi.yaml
pnpm sync:cuelight-api            # uses $CUELIGHT_URL/api/v1/openapi.yaml
```

### Layout

```
index.html, guide/index.html   Vite entries: editor (/) and guide (/guide/)
src/editor/                    editor UI (deployments → channels → blocks/programs)
src/guide/                     guide UI: presentation schema, runtime state, Cuelight app client, remote handling
src/server/                    Hono server: domain + validation, SQLite store, presentation builder, Cuelight client, importer, CLI
vendor/cuelight-openapi.yaml   pinned Cuelight contract
scripts/sync-cuelight-api.ts   contract refresh
```
