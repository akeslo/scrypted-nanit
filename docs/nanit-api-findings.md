# Nanit cloud API: everything beyond video

Findings for the scrypted-nanit plugin (card t_73911b20), researched 2026-12-20.
Everything marked **verified** was probed live against api.nanit.com, the cameras
or the RTMPS stream from the Scrypted container on kesserver that day. What comes
from other clients' code or docs is marked with its source.

## TL;DR

| Question | Answer | Feasibility for Scrypted/HA |
|---|---|---|
| 1. Sound down (mic audio out) | The existing RTMPS stream already carries it: h264 1080p + **AAC mono 44.1 kHz** (verified with ffprobe). No new endpoint. | Done for free; confirm the Scrypted rebroadcast keeps the audio track. |
| 2. Sound up (intercom / talk) | No documented uplink channel. RTSP ANNOUNCE is rejected on this firmware; the iOS app routes talk through an undocumented cloud HTTPS channel. Candidates: `PUT_AUDIO_STREAMING` (proto exists, untested) or a WebRTC audio uplink. | **Uncertain.** Needs a field test. Intercom interface stays a no-op until one of the two proves out. |
| 3. Controls | A second WebSocket (`wss://api.nanit.com/focus/cameras/{camera_uid}/user_connect`) speaks protobuf: night light, volume, mic mute, sound machine (tracks + playback), sensor push, streaming, reboot, WebRTC. Full enum below. | Feasible. Reads verified (60 s sensor pushes). Write responses were not observed from this host; the other clients prove controls work in production. Field test needed. |
| 4. Anything else | Temperature/humidity/light/night sensors, sleep-state events, care logs, Wi-Fi status, firmware, local low-latency RTMP push, WebRTC, log dump. | Several are cheap wins: temperature + humidity sensors, sleep state, Wi-Fi sensors. |

## The two cameras on this account

From `GET https://api.nanit.com/babies` (verified 2026-12-20):

| | Olivia | Rory |
|---|---|---|
| baby_uid | `4a7abf44` | `c0899cf0` |
| camera_uid | `N301CKN2133CS2` | `N301CMN2506CJM` |
| LAN IP (mDNS `Nanit_<camera_uid>_0617S.local`) | 192.168.20.112 | 192.168.20.194 |
| firmware (mDNS TXT `osvers`) | 27.2.1 | 27.2.1 |
| Wi-Fi | KesSmart 5 GHz, -36 dBm | KesSmart 5 GHz, -58 dBm |

Neither baby has a Sound & Light speaker attached (`speaker: null`,
`GET /speakers` -> `{"speakers":[]}`). Permission flags on both:
`two_way_audio`, `sound_on_stream`, `control_nightlight`, `control_nature_sounds`,
`mic` controls via settings, `sting_monitoring`, `update_firmware` (full list in
the `/babies` payload, `permission.allowed`).

## 1. Sound down: the microphone audio is already in the stream

**Verified** with `ffprobe` (Scrypted container, 2026-12-20) on
`rtmps://media-secured.nanit.com/nanit/4a7abf44.<access_token>`:

```
stream 0: h264  1920x1080 @ 10/1 fps, ~3146 kbit/s
stream 1: aac   44100 Hz, 1 channel, ~25 kbit/s   <- the microphone
```

The plugin's `ffmpegInput()` (src/main.ts:110-128) makes no stream selection, so
ffmpeg already receives both tracks. The `sound_on_stream` permission is true on
both babies. What is left is a check, not a feature: confirm the Scrypted
rebroadcast (`camera.olivia`, `camera.rory` in HA) exposes the audio track; if
Scrypted drops it, the fix is in the stream options, not the API.

## 2. Sound up: two-way talk has no documented channel yet

Evidence, strongest first:

- **RTSP is read-only on this firmware.** `OPTIONS rtsp://192.168.20.112:554/`
  (verified) answers `Public: OPTIONS, DESCRIBE, SETUP, TEARDOWN, PLAY` with
  `Server: Rhio (NALI (r971 base) beta-0.0.1 rev: 1025)`. No ANNOUNCE, no
  RECORD. `ANNOUNCE rtsp://...:554/talk` answers **400**. homebridge-nanit-next
  reached the same conclusion independently: "Two-way talk is **not supported on
  Nanit Pro (Gen 2/3) firmware**... The Nanit iOS app routes talk-back through
  Nanit's cloud over an HTTPS channel that requires app-only credentials"
  (homebridge-nanit-next/README.md:24). Gen 1 cameras had an RTSP-ANNOUNCE
  talk path; these are not Gen 1.
- **The app's talk button** ("live tab, tap the microphone icon",
  support.nanit.com/en_us/two-way-audio-S1ATznRYgg) therefore rides that
  undocumented cloud HTTPS channel. It is not in the protobuf API below.
- **The proto has an audio-session pair**: `GET_AUDIO_STREAMING = 26` /
  `PUT_AUDIO_STREAMING = 27`, with `AudioStreaming {id, status, rtmp_url}` and
  `AudioStreamingInfo {url, port, format, codec, sample_rate, channels}`
  (homebridge-nanit-next/src/nanit/protobuf/nanit.proto:239-283). This looks
  like an audio-only streaming session and is the most likely carrier, but no
  client in the wild documents it working, and this account never got an answer
  to `GET_AUDIO_STREAMING` (see §3).
- **WebRTC signaling exists** (`PUT_WEBRTC_SERVICE_MESSAGE = 50`): recent
  firmware answers offers and streams "H.264 and Opus straight to the browser
  over the LAN", holding one of the camera's two app slots, with ~15 s to
  complete ICE (ha-nanit custom_components/nanit/webrtc.py:1-13, verified
  against firmware 6.61.617 there). Whether the camera accepts an *uplink*
  audio track is untested; ha-nanit uses it video-only.

Scrypted side: the `Intercom` interface is `startIntercom(media: MediaObject)` /
`stopIntercom()` ("Intercom devices can playback audio", @scrypted/sdk
dist/types/gen/index.d.ts:986-989). The host hands the device an audio
MediaObject (Opus); a working Reolink intercom in this same Scrypted instance
transcodes AAC to Opus and pushes it over a socket
(@apocaliss92/scrypted-reolink-native). So the interface is not the problem;
the missing piece is a Nanit uplink channel.

**Verdict:** intercom is the one item that can stay a no-op. Field-test in this
order: (1) `PUT_AUDIO_STREAMING` STARTED with an audio URL, watch for an answer
or a state echo; (2) WebRTC offer with a sendrecv audio track. If neither
answers, keep the no-op and say so in the plugin.

## 3. Controls: the second WebSocket and its protobuf vocabulary

### Transports

- **Cloud relay:** `wss://api.nanit.com/focus/cameras/{camera_uid}/user_connect`,
  header `Authorization: Bearer {access_token}`
  (ha-nanit packages/aionanit/aionanit/ws/transport.py:95-103;
  gregory-m/nanit pkg/client/websocket.go:101). A sibling `/connect` endpoint
  is camera-side only: it refused this client with a non-101 (verified).
- **Local:** `wss://{camera_ip}:442`, header `Authorization: token {uc_token}`,
  self-signed cert (transport.py:105-125). The uc_token comes from
  `GET /focus/cameras/{camera_uid}/uc_token` -> `{token, expiration}` (verified;
  gregory-m/nanit docs/developer-notes.md documents the endpoint and a 2-connection
  limit).
- Wire format is proto2 protobuf in a `Message {type: KEEPALIVE=0 | REQUEST=1 |
  RESPONSE=2, request, response}` envelope; every REQUEST gets a RESPONSE with
  `status_code`, and every REQUEST the *camera* pushes must be acked by the
  client (ha-nanit packages/aionanit/proto/nanit.proto;
  homebridge-nanit-next/src/nanit/websocket.ts:445-460 acks with 404 for GETs,
  200 otherwise; verified in the field: acking is what keeps the camera from
  hanging up mid-burst).

### What each transport actually does (verified 2026-12-20, Olivia)

**Local WS is a one-shot state dump.** On connect the camera pushes
`PUT_SETTINGS`, `PUT_STATUS`, `PUT_CONTROL`, `PUT_PLAYBACK` and a
`GET_STREAMING` request, then closes (1006) within ~0.5-3 s, no matter what the
client does (5 runs, both cameras behave the same). The burst carries the full
current state: sensor thresholds (temperature 18-24, humidity 35-55), stream
bitrates, `connection_to_server: CONNECTED`, firmware versions,
`night_light: OFF`, `sensor_data_transfer` all-off, playback STOPPED.
homebridge-nanit-next made the same observation and calls local a "passive
observer": "the camera blasts a full state burst on connect, then drops the
channel ~1s later (firmware behavior; cloud is the master control channel)"
(homebridge-nanit-next/src/nanit/websocket.ts:622-625).

**Cloud WS is the persistent channel, and it pushes sensors every 60 s.** With
keepalives (`Message{type:0}` every 15-25 s; the relay closes an idle socket at
~96 s without them, verified) the socket stayed open for minutes while the
camera pushed `PUT_SENSOR_DATA` pairs on a strict 60 s cycle:

```
SensorData{sensor_type: TEMPERATURE(2), value: 21, value_milli: 20896}
SensorData{sensor_type: HUMIDITY(3),    value: 42, value_milli: 42208}
```

(temperature ~20.9-21.0 C, humidity ~42.0-42.2 %; `value_milli` is the value x
1000. gregory-m/nanit publishes the same feed over MQTT as
`nanit/babies/{uid}/temperature` and `.../humidity`, docs/sensors.md.)

**But no client request ever got a RESPONSE** in six runs (~8 minutes
cumulative): `GET_SETTINGS`, `GET_STATUS`, `GET_CONTROL` (both field-number
variants), `GET_PLAYBACK`, `GET_SOUNDTRACKS`, `GET_AUDIO_STREAMING`, `GET_UOM`,
`PUT_CONTROL night_light ON`, `PUT_STREAMING STARTED`. One 12-byte
`RESPONSE{request_type: PUT_STREAMING, status_code: 200}` appeared once, with a
request id that was not ours, which matches ha-nanit's note that "the relay
copies other apps' acks here" (camera.py:813-816). A night-light write followed
by a fresh local burst still read `night_light: OFF` (inconclusive: the burst
may be cached state).

The other clients prove the control path works in production: ha-nanit drives
night light, volume, mic mute and the sound machine over this socket
(packages/aionanit/aionanit/camera.py:405-560), and gregory-m/nanit awaits
`PUT_STREAMING` responses including the camera's "Number of Mobile App
connections above limit" refusal (pkg/app/websocket_handlers.go). So the
mechanism is right; whether responses reach a third-party socket in this
account's setup is the one thing the field test must confirm. Plan for it:
send the command, then re-read state (local burst or the next push), and treat
the absence of a RESPONSE as "maybe landed", not "failed".

### The full request vocabulary

`RequestType` enum (ha-nanit packages/aionanit/proto/nanit.proto:4-52):

| Type | Name | What it carries |
|---|---|---|
| 2/3 | PUT/GET_STREAMING | start/stop the camera's RTMP push to a URL (`Streaming{id: DVR\|ANALYTICS\|MOBILE, status, rtmp_url}`) |
| 4/5 | GET/PUT_SETTINGS | `Settings{night_vision, volume(0-100), mic_mute_on, night_light_brightness(0-100), status_light_on, sleep_mode, mounting_mode, anti_flicker, wifi_band, sensor thresholds, stream bitrates}` |
| 6/7 | GET/PUT_CONTROL | `Control{night_light: LIGHT_OFF\|LIGHT_ON, sensor_data_transfer{sound,motion,temperature,humidity,light,night}, night_light_timeout, force_connect_to_server}` |
| 8/9 | GET/PUT_STATUS | firmware versions, `connection_to_server`, mounting mode, hardware version |
| 11/12 | PUT/GET_SENSOR_DATA | `SensorData{sensor_type: SOUND\|MOTION\|TEMPERATURE\|HUMIDITY\|LIGHT\|NIGHT, value, is_alert, value_milli}` |
| 13/14 | GET/PUT_UCTOKENS | local device tokens |
| 15/16 | PUT_SETUP_NETWORK / PUT_SETUP_SERVER | Wi-Fi setup |
| 17/18 | GET/PUT_FIRMWARE | update control |
| 19/20 | GET/PUT_PLAYBACK | sound machine: `Playback{status: STARTED\|STOPPED, duration, track{type,filename}, current}` |
| 21 | GET_SOUNDTRACKS | the lullaby/white-noise track list (Response.soundtracks) |
| 22-25 | GET_STATUS_NETWORK / GET_LIST_NETWORKS / GET_LOGS / GET_BANDWIDTH | network status, scan, log dump (tar.gz PUT to a URL, can take minutes), bandwidth |
| 26/27 | GET/PUT_AUDIO_STREAMING | audio-only session (`AudioStreaming{id, status, rtmp_url}`) |
| 28/29 | GET/PUT_WIFI_SETUP | Wi-Fi setup flow |
| 30-37 | PUT/GET_STING_* | sting (cry?) monitoring |
| 38 | PUT_RTSP_STREAMING | RTSP streaming control |
| 39-43 | GET_UOM_URI / GET_UOM / PUT_UOM / GET_AUTH_KEY / PUT_AUTH_KEY | unit-of-measure, auth key |
| 44/45 | PUT_HEALTH / PUT_TCP_REQUEST | health, misc |
| 49 | PUT_REBOOT | `Reboot{force: true}` restarts the camera (app: Settings > Advanced > Reboot camera) |
| 50 | PUT_WEBRTC_SERVICE_MESSAGE | WebRTC offer/answer/ICE/close signaling |

Enable sensor push first (ha-nanit camera.py:1409-1426): `PUT_CONTROL` with
`sensor_data_transfer{sound:true, motion:true, temperature:true, humidity:true,
light:true, night:true}`. Light values are *not* pushed; ha-nanit polls them
(camera.py:289-290).

### Control-by-control, for the plugin

| Control | How | Status |
|---|---|---|
| Night light on/off | `PUT_CONTROL{night_light}` (permission `control_nightlight`) | proto + ha-nanit production; this host: response unverified |
| Night light brightness | `PUT_SETTINGS{night_light_brightness 0-100}` | same |
| Speaker volume | `PUT_SETTINGS{volume 0-100}` | same |
| Mic mute (intercom mute) | `PUT_SETTINGS{mic_mute_on}` | same |
| Music / lullabies | `GET_SOUNDTRACKS` list, then `PUT_PLAYBACK{STARTED, duration, track}` / `{STOPPED}`; ha-nanit exposes it as an HA `media_player` (SPEAKER class, custom_components/nanit/media_player.py:45-53) | concept proven in HA; track list contents unknown until a response lands |
| Status light, sleep mode, mounting mode, anti-flicker, Wi-Fi band | `PUT_SETTINGS` fields | proto only |
| Sensor thresholds / push toggles | `PUT_SETTINGS{sensors[]}`, `PUT_CONTROL{sensor_data_transfer}` | ha-nanit production |
| Smart recording start/stop | no dedicated endpoint found. `PUT_STREAMING` controls the live push; `StreamIdentifier.DVR` exists for the recording stream but no client drives it; `rolling_video_history` limit is 0 on this account | **not found**; likely subscription-gated |
| Camera settings read | local burst gives all of it at once; `GET_SETTINGS` unverified over cloud | verified via burst |
| Reboot | `PUT_REBOOT{force:true}` | proto + ha-nanit (camera.py:561-627) |
| Sleep / awake events | not a camera event: derive from the activity timeline. `GET /babies/{uid}/feed?start=&end=` (or `/events`) rows with keys `FELL_ASLEEP`, `PUT_TO_SLEEP`, `VISIT_FELL_ASLEEP` -> asleep; `WOKE_UP`, `PUT_IN_BED`, `VISIT_WOKE_UP` -> awake; `REMOVED`, `REMOVED_ASLEEP` -> out of bed (ha-nanit sleep_state.py:44-53) | endpoint verified; rows for these keys not yet seen on this account (timeline empty at probe time) |

## 4. Everything else worth adding

- **Sensors beyond motion/sound:** `SensorType` includes LIGHT and NIGHT
  (night = camera in night mode; gregory-m publishes `is_night` over MQTT).
  Temperature and humidity arrive as 60 s pushes (verified). Scrypted has
  `TemperatureSensor`, `HumiditySensor` and `LightSensor` interfaces for these;
  night maps to a BinarySensor.
- **Motion/sound event sources, three of them:** (a) the existing ActionCable
  `EventsChannel` (motion, sound, cry, night_light; src/main.ts:287-307);
  (b) `GET /babies/{uid}/messages?limit=N` -> `{messages:[{type: "MOTION" |
  "SOUND", time, data{event{uid}, camera{uid}}}]}` (verified; ha-nanit polls it
  every 30 s and gregory-m polls it too); (c) the activity timeline
  `/feed` / `/events` (verified, incl. single event `/events/{uid}`). gregory-m's
  notes say the mobile app gets motion/sound via Intercom push notifications
  and only then fetches the event (docs/developer-notes.md), which is why
  (b)+(c) are the reliable polling pair.
- **Care logs:** `GET /babies/{uid}/calendar?start=&end=` (Unix seconds, both
  required, 422 otherwise) returns diaper/feed/pump/sleep-session rows with
  amounts and durations (ha-nanit rest.py:854-924). Empty on this account in a
  48 h window (verified).
- **Wi-Fi health:** the `/babies` payload carries `camera.network{ssid, freq,
  level}` and `camera.connected`, `camera.last_seen` (verified); ha-nanit
  exposes ssid/signal/frequency sensors from it.
- **Local low-latency streaming:** `PUT_STREAMING{MOBILE, STARTED, rtmp_url}`
  with a LAN URL makes the camera *push* RTMP (with AAC audio tags) to the
  host (gregory-m/nanit restreams it; ha-nanit runs its own RTMP ingest server,
  packages/aionanit/aionanit/local_stream/). Same LAN, lower latency than the
  cloud pull. Optional mode.
- **WebRTC:** the camera's own H.264+Opus stream, signaled over the control
  socket, two app slots, ~15 s ICE deadline (ha-nanit webrtc.py). Relevant if
  the intercom answer turns out to be WebRTC.
- **Firmware:** `Status.current_version` in the burst; `GET_FIRMWARE`/
  `PUT_FIRMWARE` in the enum; mDNS TXT `osvers=27.2.1` (verified).
- **Log dump:** `GET_LOGS` with a URL; the camera PUTs a tar.gz there, can take
  minutes (gregory-m docs/developer-notes.md).
- **Sound & Light speakers:** `GET /speakers`, `GET /speakers/{uid}/udtokens`
  (verified: empty on this account). Separate protobuf family and NanitLite
  headers; only relevant if a speaker is ever paired.
- **Auth quirks (verified):** `api.nanit.com` root endpoints accept both
  `Authorization: {token}` and `Authorization: Bearer {token}`; `/focus/*`
  wants `Bearer`; the local WS wants `token {uc_token}`. Access JWTs live 3 h
  (exp = iat + 10800); refresh rotates both tokens, and the old refresh token
  kept working for minutes afterwards (tested), which is why the plugin's
  single-flight refresh matters more than it looks.

## Sources

- Live probes, 2026-12-20, from the scrypted container on kesserver: `/babies`,
  `/babies/{uid}`, `/messages`, `/calendar`, `/feed`, `/events`, `/events/{uid}`,
  `/speakers`, `/candidates/speakers`, `/permissions`, `/focus/cameras/{uid}/uc_token`,
  `/tokens/refresh`; ffprobe on the RTMPS stream; WS runs against
  `user_connect`, `/connect`, local `:442` (both cameras); RTSP `:554`
  OPTIONS/DESCRIBE/ANNOUNCE; mDNS discovery.
- `github.com/wealthystudent/ha-nanit` (cloned): `packages/aionanit/` REST
  client (rest.py), camera command layer (camera.py), WS transports
  (ws/transport.py), proto (proto/nanit.proto), sleep state (sleep_state.py),
  entities (media_player.py, sensor.py, switch.py, webrtc.py).
- `github.com/gregory-m/nanit` (cloned): Go client; `docs/developer-notes.md`
  (endpoints, auth, local WS limits, events via push), `docs/sensors.md`
  (MQTT sensor feed), `pkg/client/websocket.go`, `pkg/app/`.
- `github.com/ulm0/homebridge-nanit-next` (cloned): README (two-way talk),
  `src/nanit/websocket.ts` (local burst behavior, ack protocol, probe sweep),
  `src/nanit/protobuf/nanit.proto` (AudioStreaming messages).
- `github.com/michael5wong/homebridge-nanit`, `github.com/GhostOnyx/homebridge-nanit-pro`
  (cloned): streaming architecture cross-checks.
- support.nanit.com: Two Way Audio article; Nanit App Live Tab (Android).
- Scrypted SDK 0.2.87: `Intercom` interface (dist/types/gen/index.d.ts:986).

## What a field test should settle (for the coder card)

1. Open the cloud relay WS with the plugin's token, send `PUT_CONTROL
   {night_light: LIGHT_ON}`, keep the socket 90 s with keepalives, and watch
   for any RESPONSE or state echo; then read the local burst to confirm.
2. Same for `GET_SOUNDTRACKS` (does a track list ever arrive?) and
   `PUT_PLAYBACK{STARTED}` (does the camera speaker play?).
3. `PUT_AUDIO_STREAMING` STARTED + a WebRTC offer with a sendrecv audio track:
   whichever answers becomes the intercom carrier; neither means the no-op stays.
4. Confirm HA's `camera.olivia` / `camera.rory` expose the AAC audio track
   (sound down).
