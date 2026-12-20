// Minimal proto2 wire-format codec for the Nanit camera control WebSocket.
//
// The plugin's control channel (see NanitControlChannel in main.ts) speaks the
// binary protobuf dialect Nanit's app uses (github.com/wealthystudent/ha-nanit
// packages/aionanit/proto/nanit.proto, cross-checked against
// ulm0/homebridge-nanit-next's nanit.proto for the AudioStreaming messages).
// Only the messages this plugin sends or reads are modelled; hand-rolled
// instead of protobufjs so the plugin bundle carries no code generator.
//
// Field numbers follow ha-nanit's proto: Request{audioStreaming=20} and
// Request{getAudioStreaming=21} come from homebridge-nanit-next, which is the
// only client that models them; ha-nanit omits the pair entirely.

export enum RequestType {
    PUT_STREAMING = 2,
    GET_STREAMING = 3,
    GET_SETTINGS = 4,
    PUT_SETTINGS = 5,
    GET_CONTROL = 6,
    PUT_CONTROL = 7,
    GET_STATUS = 8,
    PUT_STATUS = 9,
    PUT_SENSOR_DATA = 11,
    GET_SENSOR_DATA = 12,
    GET_PLAYBACK = 19,
    PUT_PLAYBACK = 20,
    GET_SOUNDTRACKS = 21,
    GET_AUDIO_STREAMING = 26,
    PUT_AUDIO_STREAMING = 27,
    PUT_REBOOT = 49,
    PUT_WEBRTC_SERVICE_MESSAGE = 50,
}

export enum SensorType {
    SOUND = 0,
    MOTION = 1,
    TEMPERATURE = 2,
    HUMIDITY = 3,
    LIGHT = 4,
    NIGHT = 5,
}

export enum NightLight {
    LIGHT_OFF = 0,
    LIGHT_ON = 1,
}

export enum PlaybackStatus {
    STARTED = 0,
    STOPPED = 1,
}

export interface Soundtrack {
    type?: number;
    filename?: string;
}

export interface SensorDatum {
    sensorType?: number;
    value?: number;
    isAlert?: boolean;
    valueMilli?: number;
}

export interface SensorDataTransfer {
    sound?: boolean;
    motion?: boolean;
    temperature?: boolean;
    humidity?: boolean;
    light?: boolean;
    night?: boolean;
}

export interface ControlState {
    nightLight?: number;
    sensorDataTransfer?: SensorDataTransfer;
    nightLightTimeout?: number;
}

export interface SettingsState {
    volume?: number;
    micMuteOn?: boolean;
    nightLightBrightness?: number;
}

export interface PlaybackState {
    status?: number;
    duration?: number;
    track?: Soundtrack;
    current?: Soundtrack;
}

/** One REQUEST envelope payload. Undefined fields are simply not encoded. */
export interface ControlRequest {
    id: number;
    type: RequestType;
    control?: ControlState;
    settings?: SettingsState;
    playback?: PlaybackState;
    sensorData?: SensorDatum[];
    getSettings?: boolean;
    getControl?: boolean;
    reboot?: { force?: boolean };
}

/** One RESPONSE envelope payload. */
export interface ControlResponse {
    requestId: number;
    requestType: RequestType;
    statusCode: number;
    statusMessage?: string;
    sensorData?: SensorDatum[];
    soundtracks?: Soundtrack[];
    control?: ControlState;
    playback?: PlaybackState;
    settings?: SettingsState;
}

/** The WebSocket frame: Message{type, request, response}. */
export interface ControlMessage {
    /** 0 keepalive, 1 request, 2 response. */
    type: number;
    request?: ControlRequest;
    response?: ControlResponse;
}

// ---------------------------------------------------------------- encoding

class Writer {
    private buf: number[] = [];

    /** The encoded bytes so far, for embedding into a parent message. */
    parts(): number[] {
        return this.buf;
    }

    varint(n: number): this {
        // proto2 int32 negatives travel as 10-byte two's complement; BigInt
        // masking gives that for free.
        let value = n < 0 ? BigInt.asUintN(64, BigInt(n)) : BigInt(n);
        for (;;) {
            const byte = Number(value & 127n);
            value >>= 7n;
            if (value === 0n) {
                this.buf.push(byte);
                return this;
            }
            this.buf.push(byte | 128);
        }
    }

    key(field: number, wire: number): this {
        return this.varint((field << 3) | wire);
    }

    int(field: number, value: number | undefined | null): this {
        if (value === undefined || value === null) return this;
        return this.key(field, 0).varint(value);
    }

    bool(field: number, value: boolean | undefined): this {
        if (value === undefined || value === null) return this;
        return this.key(field, 0).varint(value ? 1 : 0);
    }

    str(field: number, value: string | undefined): this {
        if (value === undefined || value === null) return this;
        const bytes = Buffer.from(value, 'utf8');
        this.key(field, 2).varint(bytes.length);
        for (const b of bytes) this.buf.push(b);
        return this;
    }

    bytes(field: number, payload: number[]): this {
        this.key(field, 2).varint(payload.length);
        for (const b of payload) this.buf.push(b);
        return this;
    }

    toBuffer(): Buffer {
        return Buffer.from(this.buf);
    }
}

function encodeSensorData(s: SensorDatum): number[] {
    const w = new Writer();
    w.int(1, s.sensorType).int(3, s.value).bool(4, s.isAlert).int(6, s.valueMilli);
    return w.parts();
}

function encodeSoundtrack(t: Soundtrack): number[] {
    const w = new Writer();
    w.int(1, t.type).str(2, t.filename);
    return w.parts();
}

function encodeControl(c: ControlState): number[] {
    const w = new Writer();
    w.int(3, c.nightLight);
    if (c.sensorDataTransfer) {
        const s = new Writer();
        s.bool(1, c.sensorDataTransfer.sound)
            .bool(2, c.sensorDataTransfer.motion)
            .bool(3, c.sensorDataTransfer.temperature)
            .bool(4, c.sensorDataTransfer.humidity)
            .bool(5, c.sensorDataTransfer.light)
            .bool(6, c.sensorDataTransfer.night);
        w.bytes(4, s.parts());
    }
    w.int(6, c.nightLightTimeout);
    return w.parts();
}

function encodeSettings(s: SettingsState): number[] {
    const w = new Writer();
    w.int(9, s.volume).bool(20, s.micMuteOn).int(24, s.nightLightBrightness);
    return w.parts();
}

function encodePlayback(p: PlaybackState): number[] {
    const w = new Writer();
    w.int(1, p.status).int(2, p.duration);
    if (p.track) w.bytes(3, encodeSoundtrack(p.track));
    if (p.current) w.bytes(4, encodeSoundtrack(p.current));
    return w.parts();
}

// ---------------------------------------------------------------- decoding

interface RawField {
    field: number;
    wire: number;
    value: number | Buffer;
}

function readVarint(buf: Buffer, start: number): [number, number] {
    // BigInt accumulation: a 32-bit `<<` would wrap past shift 31, and proto2
    // negative int32s arrive as ten-byte two's complement varints.
    let result = 0n;
    let shift = 0n;
    let i = start;
    for (;;) {
        const b = buf[i];
        if (b === undefined) break;
        i++;
        result |= BigInt(b & 127) << shift;
        if (!(b & 128)) break;
        shift += 7n;
        if (shift >= 64n) break; // malformed: stop rather than loop forever
    }
    if (result >= 1n << 32n) {
        return [Number(BigInt.asIntN(64, result)), i];
    }
    return [Number(result), i];
}

function decodeFields(buf: Buffer): RawField[] {
    const out: RawField[] = [];
    let i = 0;
    while (i < buf.length) {
        const [tag, next] = readVarint(buf, i);
        i = next;
        const field = tag >>> 3;
        const wire = tag & 7;
        if (wire === 0) {
            const [value, after] = readVarint(buf, i);
            i = after;
            out.push({ field, wire, value });
        } else if (wire === 2) {
            const [len, after] = readVarint(buf, i);
            i = after;
            out.push({ field, wire, value: buf.subarray(i, i + len) });
            i += len;
        } else if (wire === 5) {
            out.push({ field, wire, value: buf.readUInt32LE(i) });
            i += 4;
        } else if (wire === 1) {
            out.push({ field, wire, value: buf.readBigUInt64LE(i) as unknown as number });
            i += 8;
        } else {
            break; // groups and the rest: nothing in this proto uses them
        }
    }
    return out;
}

function decodeSensorData(buf: Buffer): SensorDatum {
    const s: SensorDatum = {};
    for (const f of decodeFields(buf)) {
        if (f.field === 1) s.sensorType = f.value as number;
        if (f.field === 3) s.value = f.value as number;
        if (f.field === 4) s.isAlert = (f.value as number) === 1;
        if (f.field === 6) s.valueMilli = f.value as number;
    }
    return s;
}

function decodeSoundtrack(buf: Buffer): Soundtrack {
    const t: Soundtrack = {};
    for (const f of decodeFields(buf)) {
        if (f.field === 1) t.type = f.value as number;
        if (f.field === 2) t.filename = (f.value as Buffer).toString('utf8');
    }
    return t;
}

function decodeControl(buf: Buffer): ControlState {
    const c: ControlState = {};
    for (const f of decodeFields(buf)) {
        if (f.field === 3) c.nightLight = f.value as number;
        if (f.field === 4) {
            const t: SensorDataTransfer = {};
            for (const g of decodeFields(f.value as Buffer)) {
                if (g.field === 1) t.sound = g.value === 1;
                if (g.field === 2) t.motion = g.value === 1;
                if (g.field === 3) t.temperature = g.value === 1;
                if (g.field === 4) t.humidity = g.value === 1;
                if (g.field === 5) t.light = g.value === 1;
                if (g.field === 6) t.night = g.value === 1;
            }
            c.sensorDataTransfer = t;
        }
        if (f.field === 6) c.nightLightTimeout = f.value as number;
    }
    return c;
}

function decodeSettings(buf: Buffer): SettingsState {
    const s: SettingsState = {};
    for (const f of decodeFields(buf)) {
        if (f.field === 9) s.volume = f.value as number;
        if (f.field === 20) s.micMuteOn = f.value === 1;
        if (f.field === 24) s.nightLightBrightness = f.value as number;
    }
    return s;
}

function decodePlayback(buf: Buffer): PlaybackState {
    const p: PlaybackState = {};
    for (const f of decodeFields(buf)) {
        if (f.field === 1) p.status = f.value as number;
        if (f.field === 2) p.duration = f.value as number;
        if (f.field === 3) p.track = decodeSoundtrack(f.value as Buffer);
        if (f.field === 4) p.current = decodeSoundtrack(f.value as Buffer);
    }
    return p;
}

function decodeRequest(buf: Buffer): ControlRequest {
    const r = { id: 0, type: RequestType.PUT_STREAMING } as ControlRequest;
    for (const f of decodeFields(buf)) {
        if (f.field === 1) r.id = f.value as number;
        if (f.field === 2) r.type = f.value as number;
        if (f.field === 13) (r.sensorData ||= []).push(decodeSensorData(f.value as Buffer));
        if (f.field === 15) r.control = decodeControl(f.value as Buffer);
        if (f.field === 5) r.settings = decodeSettings(f.value as Buffer);
        if (f.field === 16) r.playback = decodePlayback(f.value as Buffer);
        if (f.field === 6) r.getSettings = decodeFields(f.value as Buffer).some((g) => g.field === 1 && g.value === 1);
        if (f.field === 19) r.getControl = decodeFields(f.value as Buffer).some((g) => g.field === 1 && g.value === 1);
        if (f.field === 35) r.reboot = decodeFields(f.value as Buffer).some((g) => g.field === 1 && g.value === 1) ? { force: true } : {};
    }
    return r;
}

function decodeResponse(buf: Buffer): ControlResponse {
    const r = { requestId: 0, requestType: RequestType.PUT_STREAMING, statusCode: 0 } as ControlResponse;
    for (const f of decodeFields(buf)) {
        if (f.field === 1) r.requestId = f.value as number;
        if (f.field === 2) r.requestType = f.value as number;
        if (f.field === 3) r.statusCode = f.value as number;
        if (f.field === 4) r.statusMessage = (f.value as Buffer).toString('utf8');
        if (f.field === 9) (r.sensorData ||= []).push(decodeSensorData(f.value as Buffer));
        if (f.field === 12) (r.soundtracks ||= []).push(decodeSoundtrack(f.value as Buffer));
        if (f.field === 13) r.control = decodeControl(f.value as Buffer);
        if (f.field === 11) r.playback = decodePlayback(f.value as Buffer);
        if (f.field === 6) r.settings = decodeSettings(f.value as Buffer);
    }
    return r;
}

// ---------------------------------------------------------------- public api

/** Encode one Message envelope. A keepalive is `encodeMessage({type: 0})`. */
export function encodeMessage(msg: ControlMessage): Buffer {
    const w = new Writer();
    w.int(1, msg.type);
    if (msg.request) {
        const r = new Writer();
        r.int(1, msg.request.id)
            .int(2, msg.request.type);
        if (msg.request.getSettings) r.bytes(6, new Writer().bool(1, true).parts());
        if (msg.request.getControl) r.bytes(19, new Writer().bool(1, true).parts());
        if (msg.request.control) r.bytes(15, encodeControl(msg.request.control));
        if (msg.request.settings) r.bytes(5, encodeSettings(msg.request.settings));
        if (msg.request.playback) r.bytes(16, encodePlayback(msg.request.playback));
        for (const s of msg.request.sensorData || []) r.bytes(13, encodeSensorData(s));
        if (msg.request.reboot) r.bytes(35, new Writer().bool(1, msg.request.reboot.force).parts());
        w.bytes(2, r.parts());
    }
    if (msg.response) {
        const r = new Writer();
        r.int(1, msg.response.requestId)
            .int(2, msg.response.requestType)
            .int(3, msg.response.statusCode)
            .str(4, msg.response.statusMessage);
        for (const s of msg.response.sensorData || []) r.bytes(9, encodeSensorData(s));
        for (const t of msg.response.soundtracks || []) r.bytes(12, encodeSoundtrack(t));
        if (msg.response.control) r.bytes(13, encodeControl(msg.response.control));
        if (msg.response.playback) r.bytes(11, encodePlayback(msg.response.playback));
        if (msg.response.settings) r.bytes(6, encodeSettings(msg.response.settings));
        w.bytes(3, r.parts());
    }
    return w.toBuffer();
}

/** Decode one Message envelope. Unknown/empty frames come back as {type}. */
export function decodeMessage(buf: Buffer): ControlMessage {
    const msg: ControlMessage = { type: 0 };
    for (const f of decodeFields(buf)) {
        if (f.field === 1 && f.wire === 0) msg.type = f.value as number;
        if (f.field === 2 && f.wire === 2) msg.request = decodeRequest(f.value as Buffer);
        if (f.field === 3 && f.wire === 2) msg.response = decodeResponse(f.value as Buffer);
    }
    return msg;
}

/** The REQUEST types a GET answers with 404 when acked, per every client. */
export function isGetRequestType(type: RequestType): boolean {
    return [
        RequestType.GET_STREAMING,
        RequestType.GET_SETTINGS,
        RequestType.GET_CONTROL,
        RequestType.GET_STATUS,
        RequestType.GET_SENSOR_DATA,
        RequestType.GET_PLAYBACK,
        RequestType.GET_SOUNDTRACKS,
        RequestType.GET_AUDIO_STREAMING,
    ].includes(type);
}

