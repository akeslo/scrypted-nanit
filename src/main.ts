import { AudioSensor, BinarySensor, Brightness, Camera, Device, DeviceCreator, DeviceCreatorSettings, DeviceProvider, FFmpegInput, HumiditySensor, Intercom, MediaObject, MediaStreamOptions, MotionSensor, OnOff, PictureOptions, ResponseMediaStreamOptions, ScryptedDeviceBase, ScryptedDeviceType, ScryptedInterface, ScryptedMimeTypes, Setting, Settings, SettingValue, StartStop, TemperatureUnit, Thermometer, VideoCamera } from '@scrypted/sdk';
import sdk from '@scrypted/sdk';
import { StorageSettings } from "@scrypted/sdk/storage-settings"

import axios, { AxiosRequestConfig } from 'axios'
import WebSocket from 'ws';

import { ControlMessage, ControlRequest, ControlResponse, ControlState, PlaybackState, RequestType, SensorDatum, SensorType, SettingsState, Soundtrack, NightLight, PlaybackStatus, decodeMessage, encodeMessage, isGetRequestType } from './nanit-proto';

const { log, deviceManager, mediaManager } = sdk;

// The cloud control relay closes an idle socket at ~96s; every client keepalives
// with Message{type: 0} every 15-25s (verified 2026-12-20, docs/nanit-api-findings.md §3).
const CONTROL_KEEPALIVE_MS = 20000;
const CONTROL_RESPONSE_TIMEOUT_MS = 10000;
const PLAYBACK_POLL_MS = 30000;
// Waits before each GET_PLAYBACK that confirms a start or stop.
const PLAYBACK_CONFIRM_DELAYS_MS = [0, 1000, 2000, 4000];
// Reconnect backoff for the control channel, matching the event socket's.
const CONTROL_RECONNECT_MS = 30000;
// nativeId suffix of the per-camera Light-type night light device.
const NIGHTLIGHT_SUFFIX = '-nightlight';

// Every Nanit API call goes through axios with no default timeout, which means a
// connection that opens and then stalls never settles. tryLogin() is single-flighted,
// so one stalled request wedges *every* later getVideoStream()/takePicture()/
// syncDevices() on the same never-resolving promise -- the plugin looks dead until the
// Scrypted host is restarted. Bound every request instead.
const NANIT_REQUEST_TIMEOUT_MS = 15000;

// Automatic logins pause this long after Nanit answers 429 with no Retry-After.
const LOGIN_RATE_LIMIT_PAUSE_MS = 30 * 60 * 1000;
// ...and this long after any other failure that is not a credential refusal.
const LOGIN_ERROR_PAUSE_MS = 5 * 60 * 1000;
const MFA_PENDING = 'Nanit sent a two factor code. Enter it under Two Factor Code, or save the password to get a new one.';

export function retryAfterMs(header: any): number | undefined {
    if (header === undefined || header === null || header === '')
        return undefined;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0)
        return seconds * 1000;
    const at = Date.parse(String(header));
    return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}


class NanitCameraDevice extends ScryptedDeviceBase implements Intercom, Camera, VideoCamera, MotionSensor, BinarySensor, Thermometer, HumiditySensor, AudioSensor, OnOff, Brightness, StartStop {
    private motionTimeoutId: NodeJS.Timeout | null = null;
    private binaryStateTimeoutId: NodeJS.Timeout | null = null;
    private audioTimeoutId: NodeJS.Timeout | null = null;

    // Sensor and control state fed by the cloud control channel (see
    // NanitControlChannel). Undefined until the first push or read lands.
    temperature?: number;
    humidity?: number;
    audioDetected?: boolean;
    // The camera never sends the initial night light state (GET_CONTROL draws
    // no response; homebridge-nanit-next defaults it to off too), so default
    // to off and let the PUT_CONTROL echoes correct it.
    on = false;
    brightness?: number;
    volume?: number;
    micMuted?: boolean;
    running?: boolean;
    soundtracks: Soundtrack[] = [];
    lastTrack?: Soundtrack;
    temperatureUnit: TemperatureUnit = TemperatureUnit.C;

    constructor(public plugin: NanitCameraPlugin, nativeId: string) {
        super(nativeId);
    }

    // Thermometer: the unit the host should display. The temperature itself is
    // always Celsius (Nanit's SensorData value_milli), so storing the unit is
    // all this needs to do.
    async setTemperatureUnit(temperatureUnit: TemperatureUnit): Promise<void> {
        this.temperatureUnit = temperatureUnit;
    }

    async takePicture(options?: PictureOptions): Promise<MediaObject> {
        // Snapshot capture works by extracting a single frame from the RTMPS stream via
        // FFmpeg options. A "Failed Snapshot" screen was reported against an older
        // version of this path; that report predates the auth-refresh-before-capture fix
        // (12185bc), the FFmpeg config validation below (344d20a), and the test coverage
        // in main.test.ts (c38b625), and has not been re-verified since (see README
        // § Other Notes). Treat a failure here as worth reporting, not as a known issue.
        this.console.log("trying to take a photo")
        if (!this.nativeId) {
            throw new Error("missing nativeId");
        }
        // The access token is baked into the RTMPS URL, so a snapshot taken with a
        // stale token produces a stream that never opens. getVideoStream() already
        // refreshes auth first; this path did not, which meant snapshots failed on
        // their own schedule (tokens expire after 4h) even when live view worked.
        await this.plugin.tryLogin();
        if (!this.plugin.access_token) {
            throw new Error("missing access token");
        }
        let ffmpegInputVal: FFmpegInput;
        ffmpegInputVal = this.ffmpegInput(options);
        ffmpegInputVal.videoDecoderArguments = ['-vframes', '1', '-q:v', '2']

        // Validate FFmpeg input structure before returning
        if (!ffmpegInputVal.container) {
            throw new Error("Invalid snapshot configuration: missing container");
        }
        if (!Array.isArray(ffmpegInputVal.inputArguments) || ffmpegInputVal.inputArguments.length === 0) {
            throw new Error("Invalid snapshot configuration: missing inputArguments");
        }
        if (!Array.isArray(ffmpegInputVal.videoDecoderArguments) || ffmpegInputVal.videoDecoderArguments.length === 0) {
            throw new Error("Invalid snapshot configuration: missing videoDecoderArguments");
        }

        return mediaManager.createMediaObject(Buffer.from(JSON.stringify(ffmpegInputVal)), ScryptedMimeTypes.FFmpegInput);
    }

    async getPictureOptions(): Promise<PictureOptions[]> {
        // can optionally provide the different resolutions of images that are available.
        // used by homekit, if available.
        return [];
    }

    async getVideoStream(options?: MediaStreamOptions): Promise<MediaObject> {
        this.console.log("Attempting to confirm access token to retrieve video stream")
        await this.plugin.tryLogin();
        this.console.log("Login Succeeded. Returning video stream")
        let ffmpegInputVal: FFmpegInput;

        if (!this.nativeId) {
            throw new Error("missing nativeId");
        }
        if (!this.plugin.access_token) {
            throw new Error("missing access token");
        }
        ffmpegInputVal = this.ffmpegInput(options);

        // Validate FFmpeg input structure before returning
        if (!ffmpegInputVal.container) {
            throw new Error("Invalid stream configuration: missing container");
        }
        if (!Array.isArray(ffmpegInputVal.inputArguments) || ffmpegInputVal.inputArguments.length === 0) {
            throw new Error("Invalid stream configuration: missing inputArguments");
        }

        return mediaManager.createMediaObject(Buffer.from(JSON.stringify(ffmpegInputVal)), ScryptedMimeTypes.FFmpegInput);
    }

    ffmpegInput(options?: MediaStreamOptions): FFmpegInput {
        this.console.log("Creating stream with camera:" + this.nativeId)
        const file = "rtmps://media-secured.nanit.com/nanit/" + this.nativeId! + "." + this.plugin.access_token;

        return {
            url: undefined,
            container: 'flv',
            inputArguments: [
                '-analyzeduration', '1000000',
                '-probesize', '5000000',
                '-fflags', '+genpts+discardcorrupt',
                '-use_wallclock_as_timestamps', '1',
                '-max_delay', '500000',
                '-loglevel', 'error',
                '-err_detect', 'ignore_err',
                '-i', file,
            ]
        };
    }

    async getVideoStreamOptions(): Promise<ResponseMediaStreamOptions[]> {
        return [{
            id: this.nativeId + "-stream",
            allowBatteryPrebuffer: false,
            video: {
                codec: 'h264',
            },
            // The RTMPS stream carries the microphone as AAC mono 44.1 kHz
            // (ffprobe-verified 2026-12-20), and ffmpegInput() makes no stream
            // selection, so the audio track is already there. MediaStreamOptions
            // documents omitted audio as "no audio requested", so declaring it
            // is what keeps Scrypted's rebroadcast from dropping the room sound.
            audio: {
                codec: 'aac',
            },
        }];
    }


    async startIntercom(media: MediaObject): Promise<void> {
        // Two-way talk has no verified carrier yet: PUT_AUDIO_STREAMING never
        // answered and a WebRTC sendrecv audio offer only drew a bare 200
        // (field test 2026-12-20, docs/nanit-api-findings.md §2). What does
        // work is the camera's own lullaby library: when the media handed over
        // names a known soundtrack, play it through the camera speaker.
        const url = String((media as any)?.url ?? (media as any)?.name ?? '');
        const decoded = decodeURIComponent(url);
        const match = this.soundtracks.find(
            (track) => track.filename && decoded.toLowerCase().includes(track.filename.toLowerCase()),
        );
        if (match) {
            this.console.log('Intercom: playing Nanit soundtrack ' + match.filename);
            await this.requireControlChannel().startPlayback(match);
            return;
        }
        this.console.log('Intercom requested but not supported by this camera');
    }

    // Ends two-way talk, which this camera does not carry, so there is nothing to
    // stop. It must NOT stop the sound machine: Scrypted's WebRTC plugin calls
    // stopIntercom() on every Intercom device whenever a live view ends, so
    // opening or closing a dashboard would silence the white noise. The sound
    // machine is stopped with StartStop.stop().
    async stopIntercom(): Promise<void> {
    }

    // The Intercom interface's own library getter, so hosts can list and play
    // the presets by name. An RPC result beats relying on the `soundtracks`
    // property sync, which HA's device proxy does not carry for array
    // properties (field probe 2026-12-20: the property reads None on the HA
    // side while startIntercom matches against the same list on this side).
    async getSoundtracks(): Promise<MediaObject[]> {
        return this.soundtracks.map((track) => ({
            name: track.filename,
            mimeType: "audio/wav",
        }));
    }

    // ---- state fed by the cloud control channel ----

    onSensorData(sensor: SensorDatum) {
        if (sensor.sensorType === SensorType.TEMPERATURE) {
            if (sensor.valueMilli !== undefined)
                // value_milli is the value x 1000; keep the whole milli degree.
                this.temperature = Math.round(sensor.valueMilli) / 1000;
        } else if (sensor.sensorType === SensorType.HUMIDITY) {
            if (sensor.valueMilli !== undefined)
                this.humidity = Math.round(sensor.valueMilli / 1000);
        } else if (sensor.sensorType === SensorType.MOTION) {
            this.triggerMotion();
        } else if (sensor.sensorType === SensorType.SOUND) {
            this.triggerAudio();
        }
    }

    // Keeps the Light-type night light companion device's mirrored fields in
    // step with this device's night light state.
    private syncNightLightCompanion() {
        (this.plugin.devices.get(this.nativeId! + NIGHTLIGHT_SUFFIX) as NanitNightLightDevice | undefined)?.refreshState();
    }

    onControlState(control: ControlState) {
        if (control.nightLight !== undefined) {
            this.on = control.nightLight === NightLight.LIGHT_ON;
            this.syncNightLightCompanion();
        }
    }

    onSettingsState(settings: SettingsState) {
        if (settings.volume !== undefined)
            this.volume = settings.volume;
        if (settings.nightLightBrightness !== undefined) {
            this.brightness = settings.nightLightBrightness;
            this.syncNightLightCompanion();
        }
        if (settings.micMuteOn !== undefined)
            this.micMuted = settings.micMuteOn;
    }

    onPlaybackState(playback: PlaybackState) {
        if (playback.status !== undefined)
            this.running = playback.status === PlaybackStatus.STARTED;
        if (playback.current?.filename)
            this.lastTrack = playback.current;
        // `lastTrack` is not a descriptor property, so HA gets the current
        // track in the info metadata.
        this.plugin.publishMetadata(this.nativeId!, { nowPlaying: playback.current?.filename ?? null });
    }

    // Same windowing as motion/binary: Nanit raises a sound event without ever
    // lowering it, so reset it on a timer.
    triggerAudio() {
        this.audioDetected = true;
        if (this.audioTimeoutId)
            clearTimeout(this.audioTimeoutId);
        const timeoutMs = this.plugin.getMotionTimeoutMs();
        this.audioTimeoutId = setTimeout(() => {
            this.audioDetected = false;
            this.audioTimeoutId = null;
        }, timeoutMs);
    }

    // ---- night light (OnOff + Brightness over PUT_CONTROL/PUT_SETTINGS) ----

    async turnOn(): Promise<void> {
        this.on = true;
        await this.plugin.getControlChannel(this.nativeId)?.setNightLight(true);
        this.syncNightLightCompanion();
    }

    async turnOff(): Promise<void> {
        this.on = false;
        await this.plugin.getControlChannel(this.nativeId)?.setNightLight(false);
        this.syncNightLightCompanion();
    }

    async setBrightness(brightness: number): Promise<void> {
        const clamped = Math.max(0, Math.min(100, Math.round(brightness)));
        this.brightness = clamped;
        await this.plugin.getControlChannel(this.nativeId)?.setNightLightBrightness(clamped);
        this.syncNightLightCompanion();
    }

    // Speaker volume and mic mute have no Scrypted interface in SDK 0.2.87, so
    // they ride as device methods (drivable from scripts and the host console).
    async setVolume(volume: number): Promise<void> {
        const clamped = Math.max(0, Math.min(100, Math.round(volume)));
        this.volume = clamped;
        await this.plugin.getControlChannel(this.nativeId)?.setVolume(clamped);
    }

    async setMicMute(micMuteOn: boolean): Promise<void> {
        this.micMuted = micMuteOn;
        await this.plugin.getControlChannel(this.nativeId)?.setMicMute(micMuteOn);
    }

    // ---- lullaby / sound machine (StartStop over PUT_PLAYBACK) ----

    pickTrack(track?: Soundtrack): Soundtrack {
        if (track?.filename)
            return track;
        if (this.lastTrack?.filename)
            return this.lastTrack;
        if (this.soundtracks.length)
            return this.soundtracks[0];
        return { type: 0, filename: 'White Noise.wav' };
    }

    // StartStop.start() takes no arguments; the optional track lets scripts
    // and the intercom path name one explicitly.
    // `running` is never set here: only the camera's own playback state sets it
    // (onPlaybackState), and both calls reject when the camera does not confirm.
    async start(track?: Soundtrack): Promise<void> {
        await this.requireControlChannel().startPlayback(this.pickTrack(track));
    }

    async stop(): Promise<void> {
        await this.requireControlChannel().stopPlayback();
    }

    private requireControlChannel(): NanitControlChannel {
        const channel = this.plugin.getControlChannel(this.nativeId!);
        if (!channel)
            throw new Error('Nanit control channel is not connected');
        return channel;
    }

    // ---- reboot (the app's Settings > Advanced > Reboot camera) ----

    async reboot(): Promise<void> {
        await this.plugin.getControlChannel(this.nativeId)?.reboot();
    }

    // Called when the plugin drops this device. Pending motion/binary timers hold a
    // reference to the device and would still fire (mutating state on a device the
    // host has already released), so clear them explicitly.
    release() {
        if (this.motionTimeoutId) {
            clearTimeout(this.motionTimeoutId);
            this.motionTimeoutId = null;
        }
        if (this.binaryStateTimeoutId) {
            clearTimeout(this.binaryStateTimeoutId);
            this.binaryStateTimeoutId = null;
        }
        if (this.audioTimeoutId) {
            clearTimeout(this.audioTimeoutId);
            this.audioTimeoutId = null;
        }
    }

    // most cameras have have motion and doorbell press events, but dont notify when the event ends.
    // so set a timeout ourselves to reset the state.
    triggerBinaryState() {
        this.binaryState = true;
        // Clear existing timeout before setting a new one to prevent stacking
        if (this.binaryStateTimeoutId) {
            clearTimeout(this.binaryStateTimeoutId);
        }
        const timeoutMs = this.plugin.getMotionTimeoutMs();
        this.binaryStateTimeoutId = setTimeout(() => {
            this.binaryState = false;
            this.binaryStateTimeoutId = null;
        }, timeoutMs);
    }

    // most cameras have have motion and doorbell press events, but dont notify when the event ends.
    // so set a timeout ourselves to reset the state.
    triggerMotion() {
        this.motionDetected = true;
        // Clear existing timeout before setting a new one to prevent stacking
        if (this.motionTimeoutId) {
            clearTimeout(this.motionTimeoutId);
        }
        const timeoutMs = this.plugin.getMotionTimeoutMs();
        this.motionTimeoutId = setTimeout(() => {
            this.motionDetected = false;
            this.motionTimeoutId = null;
        }, timeoutMs);
    }
}

// A Light-type device per camera, so Home Assistant's scrypted integration can
// expose the night light: its light and switch platforms are keyed by device
// type, and OnOff/Brightness on a Camera-type device produce no entity there.
// Every command delegates to the camera device that owns the control channel,
// so there is a single source of truth for the night light state.
class NanitNightLightDevice extends ScryptedDeviceBase implements OnOff, Brightness {
    constructor(public plugin: NanitCameraPlugin, nativeId: string) {
        super(nativeId);
        this.refreshState();
    }

    private get babyUid(): string {
        return this.nativeId!.slice(0, -NIGHTLIGHT_SUFFIX.length);
    }

    private get camera(): NanitCameraDevice | undefined {
        return this.plugin.devices.get(this.babyUid) as NanitCameraDevice | undefined;
    }

    // on/brightness are inherited properties on ScryptedDeviceBase, so they are
    // mirrored fields rather than accessors; the camera device refreshes them
    // whenever its own night light state changes.
    refreshState() {
        this.on = this.camera?.on;
        this.brightness = this.camera?.brightness;
    }

    async turnOn(): Promise<void> {
        await this.camera?.turnOn();
        this.refreshState();
    }

    async turnOff(): Promise<void> {
        await this.camera?.turnOff();
        this.refreshState();
    }

    async setBrightness(brightness: number): Promise<void> {
        await this.camera?.setBrightness(brightness);
        this.refreshState();
    }

    release() {
        // No timers and no socket of its own; the camera device owns both.
    }
}

// The second Nanit websocket (docs/nanit-api-findings.md §3): a protobuf
// control channel on wss://api.nanit.com/focus/cameras/{camera_uid}/user_connect.
// Sensor pushes (temperature/humidity every ~60s once sensor_data_transfer is
// enabled), the night light / volume / lullaby commands, the soundtrack list and
// the camera's own REQUEST pushes (which must be acked) all ride here. Verified
// live 2026-12-20: PUT_CONTROL and PUT_SETTINGS answer 200 and echo back,
// GET_SETTINGS/GET_PLAYBACK/GET_SOUNDTRACKS answer with state, PUT_AUDIO_STREAMING
// stays silent and a WebRTC offer answers only a bare 200 -- hence the intercom
// no-op. Reconnects with the same fixed backoff as the event socket, and every
// failure path only logs: a dead control channel must never take down login,
// streaming or snapshots.
class NanitControlChannel {
    private socket: WebSocket | null = null;
    private nextRequestId = 100;
    private keepaliveId: NodeJS.Timeout | null = null;
    private reconnectId: NodeJS.Timeout | null = null;
    private discarded = false;
    private playbackPollId: NodeJS.Timeout | null = null;
    // Bumped by every start/stop, so a newer command ends an older one's readback.
    private playbackCommand = 0;
    private pending = new Map<number, {
        resolve: (response: ControlResponse) => void;
        reject: (err: Error) => void;
        timeout: NodeJS.Timeout;
    }>();

    constructor(private plugin: NanitCameraPlugin, public babyUid: string, public cameraUid: string) {
    }

    isLive(): boolean {
        return !!this.socket && this.socket.readyState !== WebSocket.CLOSED;
    }

    connect() {
        if (this.discarded || !this.plugin.access_token) {
            return;
        }
        let ws: WebSocket;
        try {
            ws = new WebSocket('wss://api.nanit.com/focus/cameras/' + this.cameraUid + '/user_connect', {
                headers: { Authorization: 'Bearer ' + this.plugin.access_token },
            });
        } catch (err: any) {
            this.plugin.console.log('Nanit control socket for ' + this.babyUid + ' failed to open: ' + (err?.message || err));
            return;
        }
        this.socket = ws;

        ws.on('open', () => {
            this.keepaliveId = setInterval(() => {
                this.rawSend(encodeMessage({ type: 0 }));
            }, CONTROL_KEEPALIVE_MS);
            // Enable the 60s sensor pushes and seed the readable state, the
            // same way ha-nanit's camera layer does on connect.
            this.send({
                id: this.nextRequestId++,
                type: RequestType.PUT_CONTROL,
                control: {
                    sensorDataTransfer: {
                        sound: true, motion: true, temperature: true,
                        humidity: true, light: true, night: true,
                    },
                },
            });
            this.send({ id: this.nextRequestId++, type: RequestType.GET_SETTINGS, getSettings: true });
            // Without getControl {all} the camera answers nothing, and the
            // night light entity stays unknown until someone toggles it.
            this.send({ id: this.nextRequestId++, type: RequestType.GET_CONTROL, getControl: true });
            this.send({ id: this.nextRequestId++, type: RequestType.GET_SOUNDTRACKS });
            // The camera does not push playback changes (made in the Nanit app,
            // or a track running out), so read them now and then poll, the way
            // ha-nanit does.
            this.requestPlayback();
            this.playbackPollId = setInterval(() => {
                this.requestPlayback();
                this.ensureSoundtracks();
            }, PLAYBACK_POLL_MS);
        });

        ws.on('message', (raw) => this.handleFrame(raw));
        ws.on('close', () => this.handleClose());
        ws.on('error', (err: any) => {
            this.plugin.console.log('Nanit control socket for ' + this.babyUid + ' error: ' + (err?.message || err));
        });
    }

    private rawSend(buf: Buffer) {
        try {
            this.socket?.send(buf);
        } catch (err: any) {
            this.plugin.console.log('Nanit control send failed: ' + (err?.message || err));
        }
    }

    send(request: ControlRequest) {
        this.rawSend(encodeMessage({ type: 1, request }));
    }

    // ---- commands from the device ----

    setNightLight(on: boolean) {
        this.send({
            id: this.nextRequestId++, type: RequestType.PUT_CONTROL,
            control: { nightLight: on ? NightLight.LIGHT_ON : NightLight.LIGHT_OFF },
        });
    }

    setNightLightBrightness(brightness: number) {
        this.send({ id: this.nextRequestId++, type: RequestType.PUT_SETTINGS, settings: { nightLightBrightness: brightness } });
    }

    setVolume(volume: number) {
        this.send({ id: this.nextRequestId++, type: RequestType.PUT_SETTINGS, settings: { volume } });
    }

    setMicMute(micMuteOn: boolean) {
        this.send({ id: this.nextRequestId++, type: RequestType.PUT_SETTINGS, settings: { micMuteOn } });
    }

    // Sends a request and waits for the camera's answer. Rejects on a non-200
    // status, on silence and when the socket is not open or goes away.
    private request(request: Omit<ControlRequest, 'id'>): Promise<ControlResponse> {
        const name = RequestType[request.type];
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN)
            return Promise.reject(new Error('Nanit ' + name + ' failed: control channel is not connected'));
        const id = this.nextRequestId++;
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('Nanit ' + name + ' failed: no answer from the camera'));
            }, CONTROL_RESPONSE_TIMEOUT_MS);
            this.pending.set(id, { resolve, reject, timeout });
            this.send({ ...request, id });
        });
    }

    private rejectPending(reason: string) {
        for (const { reject, timeout } of this.pending.values()) {
            clearTimeout(timeout);
            reject(new Error(reason));
        }
        this.pending.clear();
    }

    // Resolve only once GET_PLAYBACK reports the wanted state: a 200 to
    // PUT_PLAYBACK carries no playback state, so it does not prove sound.
    async startPlayback(track: Soundtrack, duration = 86400): Promise<void> {
        await this.setPlayback({ status: PlaybackStatus.STARTED, duration, track });
    }

    async stopPlayback(): Promise<void> {
        await this.setPlayback({ status: PlaybackStatus.STOPPED });
    }

    private async setPlayback(playback: PlaybackState): Promise<void> {
        const command = ++this.playbackCommand;
        await this.request({ type: RequestType.PUT_PLAYBACK, playback });
        // The camera can take a moment to act, so early reads may be stale.
        for (const delay of PLAYBACK_CONFIRM_DELAYS_MS) {
            if (delay)
                await new Promise((resolve) => setTimeout(resolve, delay));
            if (command !== this.playbackCommand)
                return;
            const response = await this.request({ type: RequestType.GET_PLAYBACK });
            if (command !== this.playbackCommand || response.playback?.status === playback.status)
                return;
        }
        throw new Error('Nanit camera accepted ' + PlaybackStatus[playback.status!] + ' but does not report it');
    }

    requestPlayback() {
        this.send({ id: this.nextRequestId++, type: RequestType.GET_PLAYBACK });
    }

    reboot() {
        this.send({ id: this.nextRequestId++, type: RequestType.PUT_REBOOT, reboot: { force: true } });
    }

    requestSoundtracks() {
        this.send({ id: this.nextRequestId++, type: RequestType.GET_SOUNDTRACKS });
    }

    // The list read on connect is lost when it lands before Scrypted has created
    // the device (a plugin reload). Without it no sound can be offered or
    // played, so read it again whenever it is missing.
    ensureSoundtracks() {
        if (this.socket?.readyState !== WebSocket.OPEN)
            return; // connect() asks as soon as it opens
        const device = this.plugin.devices.get(this.babyUid) as NanitCameraDevice | undefined;
        if (device && !device.soundtracks.length)
            this.requestSoundtracks();
    }

    // ---- inbound frames ----

    private handleFrame(raw: any) {
        let msg: ControlMessage;
        try {
            msg = decodeMessage(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as any));
        } catch (err: any) {
            // A frame this codec cannot read is never worth surfacing.
            return;
        }
        if (msg.type === 0) {
            return;
        }
        if (msg.type === 1 && msg.request) {
            const request = msg.request;
            const device = this.plugin.devices.get(this.babyUid) as NanitCameraDevice | undefined;
            if (request.type === RequestType.PUT_SENSOR_DATA) {
                for (const sensor of request.sensorData || []) {
                    device?.onSensorData(sensor);
                }
            } else if (request.type === RequestType.PUT_CONTROL && request.control) {
                device?.onControlState(request.control);
            } else if (request.type === RequestType.PUT_SETTINGS && request.settings) {
                device?.onSettingsState(request.settings);
            } else if (request.type === RequestType.PUT_PLAYBACK && request.playback) {
                device?.onPlaybackState(request.playback);
            }
            // Every REQUEST the camera pushes must be acked, or it hangs up
            // mid-burst: 404 for the GETs, 200 otherwise (every client does
            // this; verified in the field).
            this.rawSend(encodeMessage({
                type: 2,
                response: {
                    requestId: request.id,
                    requestType: request.type,
                    statusCode: isGetRequestType(request.type) ? 404 : 200,
                },
            }));
        } else if (msg.type === 2 && msg.response) {
            this.handleResponse(msg.response);
        }
    }

    private handleResponse(response: ControlResponse) {
        const device = this.plugin.devices.get(this.babyUid) as NanitCameraDevice | undefined;
        const pending = this.pending.get(response.requestId);
        if (pending) {
            this.pending.delete(response.requestId);
            clearTimeout(pending.timeout);
            if (response.statusCode === 200)
                pending.resolve(response);
            else
                pending.reject(new Error('Nanit ' + RequestType[response.requestType] + ' failed: '
                    + response.statusCode + (response.statusMessage ? ' ' + response.statusMessage : '')));
        }
        if (response.statusCode !== 200) {
            this.plugin.console.log('Nanit control response ' + RequestType[response.requestType]
                + ' -> ' + response.statusCode
                + (response.statusMessage ? ' ' + response.statusMessage : ''));
            return;
        }
        if (response.soundtracks && device) {
            device.soundtracks = response.soundtracks;
            // HA's device proxy only carries the descriptor properties, and
            // `soundtracks` is not one, so it gets the list in the info metadata.
            this.plugin.publishMetadata(this.babyUid, {
                soundtracks: response.soundtracks.map((t) => t.filename),
            });
            this.plugin.console.log('Nanit soundtrack list: ' + response.soundtracks.map((t) => t.filename).join(', '));
        }
        if (response.settings) {
            device?.onSettingsState(response.settings);
        }
        if (response.playback) {
            device?.onPlaybackState(response.playback);
        }
        if (response.control) {
            device?.onControlState(response.control);
        }
    }

    private handleClose() {
        this.clearTimers();
        this.rejectPending('Nanit control channel closed');
        if (this.discarded) {
            return;
        }
        this.plugin.controlChannels.delete(this.babyUid);
        this.reconnectId = setTimeout(() => {
            this.reconnectId = null;
            if (this.plugin.access_token) {
                this.plugin.connectControlChannel(this.babyUid);
            }
        }, CONTROL_RECONNECT_MS);
    }

    private clearTimers() {
        if (this.playbackPollId) {
            clearInterval(this.playbackPollId);
            this.playbackPollId = null;
        }
        if (this.keepaliveId) {
            clearInterval(this.keepaliveId);
            this.keepaliveId = null;
        }
        if (this.reconnectId) {
            clearTimeout(this.reconnectId);
            this.reconnectId = null;
        }
    }

    // Closes the socket and stops the reconnect logic. Mirrors discardSocket():
    // a still-CONNECTING ws emits 'error' synchronously on close, so leave a
    // no-op error listener behind.
    discard() {
        this.discarded = true;
        this.clearTimers();
        this.rejectPending('Nanit control channel closed');
        const ws = this.socket;
        this.socket = null;
        if (!ws) {
            return;
        }
        ws.removeAllListeners();
        ws.on('error', () => { });
        ws.close();
    }
}

class NanitCameraPlugin extends ScryptedDeviceBase implements DeviceProvider, Settings, DeviceCreator {
    devices = new Map<string, NanitCameraDevice | NanitNightLightDevice>();
    // baby_uid -> camera_uid, from the /babies payload. The control channel's
    // websocket is keyed by camera_uid; the devices and event sockets by baby_uid.
    cameraUids = new Map<string, string>();
    // Control channels (docs/nanit-api-findings.md §3), keyed by baby_uid so
    // repeated syncDevices() calls don't open a second socket per camera.
    controlChannels = new Map<string, NanitControlChannel>();
    // The camera descriptors last declared to Scrypted, and the info metadata
    // (sound list, current track) that goes with them. See publishMetadata().
    declaredCameras = new Map<string, Device>();
    cameraMetadata = new Map<string, Record<string, any>>();
    access_token = '';
    mfa_token = '';
    failedCount = 0;
    // Single-flight guard for tryLogin(). Nanit rotates the refresh token on every
    // /tokens/refresh call, so two overlapping logins (e.g. syncDevices() at startup
    // racing a getVideoStream()/takePicture()) both present the same refresh token
    // and the loser gets rejected -- which discards the stored credentials and drops
    // the user back to a full email/password + MFA login for no reason.
    private loginInFlight: Promise<void> | null = null;
    // Automatic logins (snapshots, streams, startup sync) must not hammer Nanit's
    // /login. Every HA snapshot used to call it again after a failure, which kept
    // Nanit answering 429 for good and, mid two-factor, minted a fresh code (and a
    // fresh mfa_token) per snapshot so the code the user typed was always stale.
    // Until this time (ms epoch; Infinity = until the user acts) automatic callers
    // get loginBlockedReason instead of a request. Only a user action clears it:
    // saving the email or password, or entering a two factor code.
    loginBlockedUntil = 0;
    loginBlockedReason = '';
    // Event-stream subscription (motion/cry via ActionCable), keyed by baby_uid, so
    // repeated syncDevices() calls don't open a second socket per baby. Best-effort:
    // this is wired against Nanit's undocumented "cable" websocket, has not been
    // verified against a live device by this change, and every failure path only
    // logs and retries -- it must never take down login, streaming, or snapshots.
    private eventSockets = new Map<string, WebSocket>();

    // Strips a socket's handlers and closes it. close() on a still-CONNECTING ws
    // synchronously emits 'error'; with every listener removed that throws and takes
    // the plugin down, so leave a no-op error listener behind.
    private discardSocket(socket: WebSocket) {
        socket.removeAllListeners();
        socket.on('error', () => { });
        socket.close();
    }

    // Closes every open event socket without letting its reconnect-on-close logic
    // fire again. Mirrors the cleanup releaseDevice() already does for a single
    // socket (see its comment) -- credential changes need the same treatment:
    // without this, a socket opened under the old email/password kept running
    // and reconnecting under stale credentials indefinitely after the user
    // switched accounts or fixed a typo, since neither clearAndTrySyncDevices()
    // nor clearAndLogin() ever touched eventSockets.
    private closeAllEventSockets() {
        for (const socket of this.eventSockets.values()) {
            this.discardSocket(socket);
        }
        this.eventSockets.clear();
    }

    // Merges into a camera's info metadata and tells connected clients. Setting
    // `device.info` only stores it: the Scrypted server sends no event for
    // ScryptedDevice properties, so a connected HA would never see the change.
    // Declaring the camera again does send its whole descriptor.
    publishMetadata(nativeId: string, patch: Record<string, any>) {
        const current = this.cameraMetadata.get(nativeId);
        const metadata = { ...current, ...patch };
        if (JSON.stringify(metadata) === JSON.stringify(current))
            return;
        this.cameraMetadata.set(nativeId, metadata);
        const declared = this.declaredCameras.get(nativeId);
        if (!declared)
            return; // syncDevices() declares it with this metadata
        declared.info = { ...declared.info, metadata };
        deviceManager.onDeviceDiscovered(declared).catch((err: any) => {
            this.console.log('Nanit metadata update for ' + nativeId + ' failed: ' + (err?.message || err));
        });
    }

    getControlChannel(babyUid: string): NanitControlChannel | undefined {
        return this.controlChannels.get(babyUid);
    }

    // Opens (or confirms) the protobuf control channel for one camera. Same
    // contract as subscribeToEvents(): best-effort, never fails syncDevices().
    connectControlChannel(babyUid: string) {
        const existing = this.controlChannels.get(babyUid);
        if (existing && existing.isLive()) {
            return;
        }
        if (existing) {
            // A channel whose socket died but whose reconnect timer has not
            // fired yet: drop it so its close handler cannot delete the new
            // channel's map entry out from under it.
            existing.discard();
        }
        const cameraUid = this.cameraUids.get(babyUid);
        if (!cameraUid) {
            this.console.log('No camera_uid known for ' + babyUid + '; control channel waits for the next sync');
            return;
        }
        if (!this.access_token) {
            return;
        }
        const channel = new NanitControlChannel(this, babyUid, cameraUid);
        this.controlChannels.set(babyUid, channel);
        channel.connect();
    }

    private closeAllControlChannels() {
        for (const channel of this.controlChannels.values()) {
            channel.discard();
        }
        this.controlChannels.clear();
    }

    // Subscribes to Nanit's ActionCable event socket for one baby and forwards
    // motion/sound (cry) events to the matching device's triggerMotion()/
    // triggerBinaryState(). Reconnects on close/error with a fixed backoff so a single
    // dropped connection doesn't require a plugin restart.
    private subscribeToEvents(babyUid: string) {
        const existing = this.eventSockets.get(babyUid);
        if (existing && existing.readyState !== WebSocket.CLOSED) {
            return;
        }
        if (!this.access_token) {
            return;
        }
        let ws: WebSocket;
        try {
            ws = new WebSocket('wss://api.nanit.com/focus/cable', {
                headers: { Authorization: 'Bearer ' + this.access_token },
            });
        } catch (err: any) {
            this.console.log('Nanit event socket for ' + babyUid + ' failed to open: ' + (err?.message || err));
            return;
        }
        this.eventSockets.set(babyUid, ws);

        const reconnect = () => {
            this.eventSockets.delete(babyUid);
            setTimeout(() => {
                if (this.access_token) {
                    this.subscribeToEvents(babyUid);
                }
            }, 30000);
        };

        ws.on('open', () => {
            try {
                ws.send(JSON.stringify({
                    command: 'subscribe',
                    identifier: JSON.stringify({ channel: 'EventsChannel', baby_uid: babyUid }),
                }));
            } catch (err: any) {
                this.console.log('Nanit event socket subscribe for ' + babyUid + ' failed: ' + (err?.message || err));
            }
        });

        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw.toString());
                const eventType = msg?.message?.event?.type || msg?.message?.type;
                if (!eventType) {
                    return;
                }
                const device = this.devices.get(babyUid) as NanitCameraDevice | undefined;
                if (!device) {
                    return;
                }
                if (eventType === 'motion') {
                    device.triggerMotion();
                } else if (eventType === 'sound' || eventType === 'cry' || eventType === 'night_light') {
                    device.triggerBinaryState();
                    // The AudioSensor interface is the one HA names "Sound";
                    // cry and night_light stay on the generic binary sensor.
                    if (eventType === 'sound') {
                        device.triggerAudio();
                    }
                }
            } catch (err: any) {
                // Malformed/unrecognized frame (e.g. ActionCable ping) -- never worth
                // surfacing as an error, this stream is otherwise silent.
            }
        });

        ws.on('close', reconnect);
        ws.on('error', (err: any) => {
            this.console.log('Nanit event socket for ' + babyUid + ' error: ' + (err?.message || err));
        });
    }


    settingsStorage = new StorageSettings(this, {
        email: {
            title: 'Email',
            onPut: async () => this.clearAndTrySyncDevices(),
        },
        password: {
            title: 'Password',
            type: 'password',
            onPut: async () => this.clearAndTrySyncDevices(),
        },
        twoFactorCode: {
            title: 'Two Factor Code',
            description: 'Optional: If 2 factor is enabled on your account, enter the code sent to your email or phone number.',
            type: "string",
            onPut: async (oldValue, newValue) => {
                await this.tryLogin(newValue);
                await this.syncDevices(0);
            },
            noStore: true,
        },
        refresh_token: {
            title: 'refresh_token'
        },
        access_token: {
            title: 'access_token'
        },
        expiration: {
            title: 'expiration',
            onPut: async () => this.syncDevices(0),
        },
        loginStatus: {
            title: 'Login Status',
            description: 'Why the plugin is or is not signed in to Nanit. Saving the email or password retries at once.',
            readonly: true,
            noStore: true,
            mapGet: () => this.loginStatusText(),
        },
        motionTimeoutMs: {
            title: 'Motion Sensor Timeout (ms)',
            description: 'How long (in milliseconds) to keep motion/binary sensor states active after an event before resetting them. Default: 10000 (10 seconds).',
            type: 'number',
            defaultValue: 10000,
        },
    });

    constructor() {
        super();
        this.console.log("calling syncDevices from constructor")
        this.syncDevices(0).catch((err) => {
            this.console.log("syncDevices failed during startup: " + (err?.message || err));
        });
    }

    getMotionTimeoutMs(): number {
        const stored = this.settingsStorage.getItem("motionTimeoutMs");
        if (stored !== undefined && stored !== null && stored !== '') {
            const parsed = parseInt(String(stored), 10);
            return !isNaN(parsed) && parsed > 0 ? parsed : 10000;
        }
        return 10000;
    }

    async getCreateDeviceSettings(): Promise<Setting[]> {
        return [
            {
                key: 'name',
                title: 'Name',
            },
            {
                key: 'baby_uid',
                title: 'baby_uid',
            }
        ];
    }

    async createDevice(settings: DeviceCreatorSettings): Promise<string> {
        const nativeId = settings.baby_uid?.toString();
        // Without a baby_uid there is no stream URL to build, and returning
        // undefined from a Promise<string> left the host holding a device it
        // could never resolve.
        if (!nativeId)
            throw new Error("baby_uid is required to create a Nanit camera");

        await deviceManager.onDeviceDiscovered({
            nativeId,
            type: ScryptedDeviceType.Camera,
            // Keep this in step with syncDevices() -- a manually created camera
            // that omits the sensor interfaces silently loses motion/binary
            // events, and one that omits the control interfaces silently loses
            // the night light, sound machine, sensors and reboot. The Light-type
            // night light companion device is syncDevices()-only: a manual
            // camera gets it on the next sync.
            interfaces: [
                ScryptedInterface.VideoCamera,
                ScryptedInterface.Camera,
                ScryptedInterface.MotionSensor,
                ScryptedInterface.BinarySensor,
                ScryptedInterface.Thermometer,
                ScryptedInterface.HumiditySensor,
                ScryptedInterface.AudioSensor,
                ScryptedInterface.Intercom,
                ScryptedInterface.OnOff,
                ScryptedInterface.Brightness,
                ScryptedInterface.StartStop,
                'Reboot',
            ],
            name: settings.name?.toString(),
        });
        return nativeId;
    }

    onDeviceEvent(eventInterface: string, eventData: any): Promise<void> {
        this.console.log("Device Event occured " + eventInterface)
        return Promise.resolve();
    }

    loginStatusText(): string {
        if (this.access_token)
            return 'Signed in';
        if (this.loginBlockedUntil > Date.now())
            return this.loginBlockedReason;
        return 'Not signed in';
    }

    blockAutomaticLogin(ms: number, reason: string) {
        this.loginBlockedUntil = Date.now() + ms;
        this.loginBlockedReason = reason;
        this.console.log("automatic logins paused: " + reason);
    }

    clearLoginBlock() {
        this.loginBlockedUntil = 0;
        this.loginBlockedReason = '';
    }

    // How long to leave Nanit alone after a /login that failed without an mfa
    // challenge. A wrong email/password or an account lock stays until the user
    // fixes the settings: retrying the same credentials only extends the lock.
    blockForLoginError(error: any) {
        const status = error?.response?.status;
        if (status === 429) {
            const ms = retryAfterMs(error.response.headers?.['retry-after']) ?? LOGIN_RATE_LIMIT_PAUSE_MS;
            this.blockAutomaticLogin(ms, 'Nanit is rate limiting sign-ins (429). Paused until '
                + new Date(Date.now() + ms).toLocaleTimeString() + ', or save the password to try now.');
        } else if (status === 401 || status === 403 || status === 422) {
            this.blockAutomaticLogin(Infinity, 'Nanit refused the email or password (' + status + '). Save them again to retry.');
        } else {
            this.blockAutomaticLogin(LOGIN_ERROR_PAUSE_MS, 'Nanit login failed (' + (status ?? (error?.message || 'no response'))
                + '). Retrying automatically after ' + new Date(Date.now() + LOGIN_ERROR_PAUSE_MS).toLocaleTimeString() + '.');
        }
    }

    async clearAndTrySyncDevices() {
        // Clear stored tokens and re-sync devices when user credentials change.
        // A user action: lift any pause on automatic logins and drop a pending
        // challenge, so this attempt mints a fresh one.
        this.console.log("clearAndTrySyncDevices called");
        this.clearLoginBlock();
        this.mfa_token = '';
        this.access_token = '';
        await this.settingsStorage.putSetting("access_token", '');
        this.closeAllEventSockets();
        this.closeAllControlChannels();
        return this.syncDevices(0).catch((err) => {
            this.console.log("syncDevices failed after credential change: " + (err?.message || err));
        });
    }

    async clearAndLogin() {
        this.console.log("clearAndLogin called");
        this.access_token = '';
        await this.settingsStorage.putSetting("access_token", '');
        this.closeAllEventSockets();
        this.closeAllControlChannels();
        // Call performLogin() directly, not tryLogin(): clearAndLogin() is itself
        // invoked from inside an in-flight performLogin(), and routing back through
        // the single-flight guard would return that same pending promise and deadlock.
        return this.performLogin('');
    }

    async tryLogin(twoFactorCode?: string): Promise<void> {
        // A two-factor submission is a distinct, user-initiated login -- never coalesce
        // it into an in-flight tokenless attempt, which would silently discard the code.
        if (twoFactorCode)
            return this.performLogin(twoFactorCode);

        if (this.loginInFlight)
            return this.loginInFlight;

        const inFlight = this.performLogin().finally(() => {
            if (this.loginInFlight === inFlight)
                this.loginInFlight = null;
        });
        this.loginInFlight = inFlight;
        return inFlight;
    }

    async performLogin(twoFactorCode?: string): Promise<void> {
        this.console.log("trying login...");

        const email: String = this.settingsStorage.getItem("email");
        const password: String = this.settingsStorage.getItem("password");
        let saved_access_token = this.settingsStorage.getItem("access_token")
        const expirationRaw = this.settingsStorage.getItem("expiration")
        const expiration = typeof expirationRaw === 'number' ? expirationRaw : Number(expirationRaw) || 0;
        const refresh_token = this.settingsStorage.getItem("refresh_token")

        if (saved_access_token) {
            this.access_token = saved_access_token;
        }

        if (!email || !password) {
            this.console.log("Email and password required");
            throw new Error("Email and password required");
        }
        if (this.access_token && expiration > Date.now()) {
            //we already have a good access token that isn't expired
            this.console.log("Access Token Already Exists and is not expired. Going to call babies api to ensure we are logged in")
            //verify we are actually logged in
            const authenticatedConfig: AxiosRequestConfig = {
                timeout: NANIT_REQUEST_TIMEOUT_MS,
                headers: {
                    "nanit-api-version": 1,
                    "Authorization": "Bearer " + this.access_token
                },
                validateStatus: function (status) {
                    return (status >= 200 && status < 300) || status == 401; // default
                }
            };



            return axios.get("https://api.nanit.com/babies", authenticatedConfig).then((response) => {
                //we are authenticated nothing to do

                if (response.status == 401 && this.failedCount < 2) {
                    this.console.log('failed to auth but received 401 so will clear tokens and try again')
                    this.failedCount++;
                    return this.clearAndLogin()
                } else if (response.status == 401) {
                    return Promise.reject("Exceeded fail count");
                } else {
                    this.failedCount = 0;
                    this.console.log("Confirmed we are authenticated. Stream should Work")
                }
            }).catch((error) => {
                throw new Error("Failed to authenticate: " + (error.message || error.toString()))
            })
        }

        const config = {
            timeout: NANIT_REQUEST_TIMEOUT_MS,
            headers: {
                "nanit-api-version": 1
            }
        };
        if (refresh_token) {
            this.console.log("we have a refresh token...calling the token refresh api");
            try {
                const response = await axios.post("https://api.nanit.com/tokens/refresh", { "refresh_token": refresh_token }, config);
                this.console.log("Received new access token");
                this.failedCount = 0;
                this.access_token = response.data.access_token;
                // putSetting() is async. Dropping the promise meant a rejected storage
                // write surfaced as an unhandled rejection, and the next getItem() could
                // still read the previous value.
                await this.settingsStorage.putSetting("access_token", response.data.access_token)
                await this.settingsStorage.putSetting("refresh_token", response.data.refresh_token)
                await this.settingsStorage.putSetting("expiration", Date.now() + (1000 * 60 * 60 * 4))
                return;
            } catch (error: any) {
                // A failed refresh used to resolve successfully, which left callers
                // (getVideoStream/syncDevices) running with a stale or empty access
                // token and produced an opaque downstream failure. Discard the dead
                // credentials and fall through to the email/password login below --
                // the same recovery the README's Troubleshooting section describes
                // doing by hand.
                this.console.log("Failed to refresh token, discarding stored tokens and falling back to login: " + (error?.message || error));
                this.access_token = '';
                await this.settingsStorage.putSetting("access_token", '')
                await this.settingsStorage.putSetting("refresh_token", '')
                await this.settingsStorage.putSetting("expiration", 0)
            }
        }

        if (!twoFactorCode || !this.mfa_token) {
            if (!twoFactorCode && this.loginBlockedUntil > Date.now()) {
                this.console.log("not calling the login api: " + this.loginBlockedReason);
                throw new Error(this.loginBlockedReason);
            }
            this.console.log("calling the login api without mfa. will need to call again to get access/refresh token");
            try {
                const response = await axios.post("https://api.nanit.com/login", { "email": email, "password": password }, config);
                // An account with two-factor disabled gets its tokens back from this
                // very call and never receives an mfa_token. The old code stored only
                // response.data.mfa_token (undefined), then returned -- silently
                // throwing away a completed login and leaving every caller with an
                // empty access token, so the plugin was unusable without 2FA.
                if (response.data?.access_token) {
                    this.console.log("Login successful without an mfa challenge. Storing tokens.")
                    this.failedCount = 0;
                    this.clearLoginBlock();
                    this.mfa_token = '';
                    this.access_token = response.data.access_token;
                    await this.settingsStorage.putSetting("access_token", response.data.access_token)
                    await this.settingsStorage.putSetting("refresh_token", response.data.refresh_token)
                    await this.settingsStorage.putSetting("expiration", Date.now() + (1000 * 60 * 60 * 4))
                    return;
                }
                this.console.log("Login successful. setting mfa token and will recall login")
                this.mfa_token = response.data.mfa_token;
                if (this.mfa_token)
                    this.blockAutomaticLogin(Infinity, MFA_PENDING);
                // If the user supplied a code, we only came here to (re)acquire the
                // mfa_token -- fall through and spend the code now. Returning here
                // discarded it, and the caller then reported "enter the Two Factor
                // Code" to a user who had just entered it. mfa_token is empty on any
                // fresh plugin start, so this hit every restart mid-login.
                if (!twoFactorCode || !this.mfa_token)
                    return;
            } catch (error: any) {
                if (error.response?.data?.mfa_token) {
                    this.mfa_token = error.response.data.mfa_token;
                    this.blockAutomaticLogin(Infinity, MFA_PENDING);
                    this.console.log("received an mfa challenge from the email/pass login; awaiting two factor code")
                    if (!twoFactorCode)
                        return;
                    this.console.log("two factor code was supplied alongside the challenge; continuing to the mfa login")
                } else {
                    // Neither an access token nor an MFA challenge came back, so there is
                    // nothing for the caller to proceed with -- surface it instead of
                    // resolving and letting the next API call fail with a bare 401.
                    this.console.log("Failed to talk to nanit: " + (error?.message || error));
                    this.blockForLoginError(error);
                    throw new Error("Nanit login failed: " + (error?.message || error));
                }
            }
        }

        this.console.log("calling the login api with mfa to get access and refresh token");

        return axios.post("https://api.nanit.com/login", { "email": email, "password": password, "mfa_token": this.mfa_token, "mfa_code": twoFactorCode }, config).then(async (response) => {
            this.failedCount = 0;
            this.clearLoginBlock();
            this.console.log("response from email/pass/mfa login. Received new access token and refresh token")
            // An mfa_token is single-use. Keeping the spent one meant the guard above
            // ("!twoFactorCode || !this.mfa_token") saw a truthy mfa_token on the next
            // login, skipped the email/password step that mints a fresh challenge, and
            // posted the dead token -- so every re-login after the first failed until
            // the Scrypted host was restarted.
            this.mfa_token = '';
            this.access_token = response.data.access_token;
            await this.settingsStorage.putSetting("access_token", response.data.access_token)
            await this.settingsStorage.putSetting("refresh_token", response.data.refresh_token)
            await this.settingsStorage.putSetting("expiration", Date.now() + (1000 * 60 * 60 * 4))
        }).catch((error) => {
            this.console.log("Failed to login with MFA: " + (error.message || error.toString()));
            throw new Error("MFA login failed: " + (error.message || error.toString()))
        });

    }

    getSettings(): Promise<Setting[]> {
        return this.settingsStorage.getSettings();
    }

    putSetting(key: string, value: SettingValue): Promise<void> {
        return this.settingsStorage.putSetting(key, value);
    }

    async syncDevices(duration: number) {
        this.console.log("Sync Devices")
        await this.tryLogin();
        // tryLogin() resolves without an access token whenever it only got as far as
        // an MFA challenge (the two-factor code has not been entered yet). Continuing
        // from there sends "Bearer " with no token and surfaces as an opaque 401 from
        // /babies, which reads like a broken plugin rather than a pending login step.
        if (!this.access_token) {
            this.console.log("No access token after login; two factor code is likely still required");
            throw new Error("Not authenticated with Nanit yet - enter the Two Factor Code to finish logging in");
        }
        const config = {
            timeout: NANIT_REQUEST_TIMEOUT_MS,
            headers: {
                "nanit-api-version": 1,
                "Authorization": "Bearer " + this.access_token
            }
        };

        const response = await axios.get("https://api.nanit.com/babies", config);
        if (!response.data || !Array.isArray(response.data.babies)) {
            this.console.log("Invalid response structure from Nanit API: expected {babies: array}");
            throw new Error("Invalid babies response from Nanit API");
        }
        const babies: any[] = response.data.babies;
        const devices: Device[] = [];
        for (const camera of babies) {
            const nativeId = camera.uid;
            if (camera.camera_uid) {
                this.cameraUids.set(camera.uid, camera.camera_uid);
            }
            const interfaces = [
                ScryptedInterface.Camera,
                ScryptedInterface.VideoCamera,
                ScryptedInterface.MotionSensor,
                ScryptedInterface.BinarySensor,
                // Sound + controls (card t_52ce7743): sensors fed by the cloud
                // control channel, the speaker via Intercom, night light via
                // OnOff/Brightness, lullaby via StartStop, reboot via the
                // "Reboot" interface string HA's scrypted integration binds to
                // its (disabled-by-default) Restart button. Keep this in step
                // with createDevice().
                ScryptedInterface.Thermometer,
                ScryptedInterface.HumiditySensor,
                ScryptedInterface.AudioSensor,
                ScryptedInterface.Intercom,
                ScryptedInterface.OnOff,
                ScryptedInterface.Brightness,
                ScryptedInterface.StartStop,
                'Reboot',
            ];

            const device: Device = {
                info: {
                    model: 'Nanit Cam',
                    manufacturer: 'Nanit',
                    metadata: this.cameraMetadata.get(nativeId),
                },
                nativeId,
                name: camera.name,

                type: ScryptedDeviceType.Camera,
                interfaces,
            };
            devices.push(device);

            // The night light rides a Light-type device: HA's scrypted
            // integration exposes OnOff/Brightness only on Light-type devices
            // (its light platform is keyed by type), so a camera device's own
            // OnOff would never become an entity there.
            devices.push({
                info: {
                    model: 'Nanit Night Light',
                    manufacturer: 'Nanit',
                },
                nativeId: nativeId + NIGHTLIGHT_SUFFIX,
                name: camera.name ? camera.name + ' Night Light' : 'Night Light',

                type: ScryptedDeviceType.Light,
                interfaces: [
                    ScryptedInterface.OnOff,
                    ScryptedInterface.Brightness,
                ],
            });
        }

        this.declaredCameras = new Map(devices
            .filter((device) => device.type === ScryptedDeviceType.Camera)
            .map((device) => [device.nativeId!, device]));
        await deviceManager.onDevicesChanged({
            devices,
        });
        this.console.log('discovered devices');

        // Best-effort: open (or confirm) the event-stream socket for every known baby
        // so motion/cry sensors start reflecting real state. Never let a subscribe
        // failure fail syncDevices() itself -- device discovery must still succeed.
        for (const camera of babies) {
            try {
                this.subscribeToEvents(camera.uid);
            } catch (err: any) {
                this.console.log('Nanit event subscribe for ' + camera.uid + ' failed: ' + (err?.message || err));
            }
            try {
                this.connectControlChannel(camera.uid);
            } catch (err: any) {
                this.console.log('Nanit control channel for ' + camera.uid + ' failed: ' + (err?.message || err));
            }
        }
    }

    async getDevice(nativeId: string) {
        this.console.log("get device with id " + nativeId)
        if (!this.devices.has(nativeId)) {
            const device = nativeId.endsWith(NIGHTLIGHT_SUFFIX)
                ? new NanitNightLightDevice(this, nativeId)
                : new NanitCameraDevice(this, nativeId);

            this.devices.set(nativeId, device);
            if (device instanceof NanitCameraDevice)
                this.controlChannels?.get(nativeId)?.ensureSoundtracks();
            // A night light created before its camera needs the camera's state
            // mirrored into it now, not on the next command.
            if (!nativeId.endsWith(NIGHTLIGHT_SUFFIX)) {
                (this.devices.get(nativeId + NIGHTLIGHT_SUFFIX) as NanitNightLightDevice | undefined)?.refreshState();
            }
        }
        return this.devices.get(nativeId);
    }

    async releaseDevice(id: string, nativeId: string): Promise<void> {
        const device = this.devices.get(nativeId);
        if (!device)
            return;
        device.release();
        this.devices.delete(nativeId);
        // Without this, a released device's event socket stayed open and its
        // 'close' handler kept calling subscribeToEvents() again every 30s forever
        // -- a permanent leaked connection to Nanit for a camera the plugin no
        // longer has a device object for. Strip the listeners before closing so
        // the reconnect-on-close logic in subscribeToEvents() never fires.
        const socket = this.eventSockets?.get(nativeId);
        if (socket) {
            this.discardSocket(socket);
            this.eventSockets.delete(nativeId);
        }
        // Same leak for the control channel: a released camera's channel would
        // otherwise keep reconnecting forever. Keyed by baby_uid, so releasing
        // the Light-type night light companion leaves the camera's channel live.
        const channel = this.controlChannels.get(nativeId);
        if (channel) {
            channel.discard();
            this.controlChannels.delete(nativeId);
        }
        this.console.log("released device with id " + nativeId);
    }
}

export default NanitCameraPlugin;
