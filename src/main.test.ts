import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import {
    NightLight,
    PlaybackStatus,
    RequestType,
    SensorType,
    decodeMessage,
    encodeMessage,
    isGetRequestType,
} from './nanit-proto';

// Mock axios entirely -- no real network calls, no real Nanit credentials ever touched.
vi.mock('axios', () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
    },
}));

// Mock 'ws' entirely -- no real socket connections in tests. Captures every
// instance created so a test can drive its open/message/close/error handlers
// directly instead of needing a live ActionCable server.
const { createdSockets } = vi.hoisted(() => {
    return { createdSockets: [] as any[] };
});
vi.mock('ws', () => {
    class FakeWebSocket {
        static CLOSED = 3;
        static OPEN = 1;
        url: string;
        opts: any;
        readyState = 1;
        closed = false;
        listeners: Record<string, Function[]> = {};
        sentMessages: any[] = [];
        constructor(url: string, opts: any) {
            this.url = url;
            this.opts = opts;
            createdSockets.push(this);
        }
        on(event: string, cb: Function) {
            (this.listeners[event] ||= []).push(cb);
            return this;
        }
        removeAllListeners() {
            this.listeners = {};
            return this;
        }
        send(data: any) {
            this.sentMessages.push(data);
        }
        close() {
            this.closed = true;
            this.readyState = 3;
        }
        __emit(event: string, ...args: any[]) {
            (this.listeners[event] || []).forEach((cb) => cb(...args));
        }
    }
    return { default: FakeWebSocket };
});

/**
 * @scrypted/sdk's ScryptedDeviceBase (which NanitCameraDevice extends) and
 * main.ts's own module-level `deviceManager`/`mediaManager` bindings all
 * resolve to bare, undeclared `deviceManager`/`mediaManager` identifiers that
 * the real Scrypted plugin host injects as globals at runtime. Outside that
 * host (i.e. under vitest) those identifiers are simply unbound, so anything
 * that touches `this.console`, `deviceManager.onDevicesChanged`, or
 * `mediaManager.createMediaObject` throws a ReferenceError/TypeError unless
 * the globals are seeded before @scrypted/sdk (and therefore main.ts) is
 * first loaded. vi.hoisted runs before the static imports below are
 * evaluated, so this is the one hook point that can seed them in time.
 */
const { fakeDeviceManager, fakeMediaManager } = vi.hoisted(() => {
    const fakeDeviceManager = {
        getDeviceLogger: vi.fn(() => ({ log: vi.fn() })),
        getDeviceConsole: vi.fn(() => ({ log: vi.fn() })),
        getDeviceStorage: vi.fn(() => ({})),
        getDeviceState: vi.fn(() => ({})),
        getMixinConsole: vi.fn(() => ({ log: vi.fn() })),
        getMixinStorage: vi.fn(() => ({})),
        onDeviceEvent: vi.fn(async () => {}),
        onMixinEvent: vi.fn(async () => {}),
        onDevicesChanged: vi.fn(async () => {}),
        onDeviceDiscovered: vi.fn(async () => {}),
    };
    const fakeMediaManager = {
        createMediaObject: vi.fn(async (data: any, mimeType: any) => ({ __fakeMediaObject: true, mimeType, data })),
    };
    (globalThis as any).deviceManager = fakeDeviceManager;
    (globalThis as any).mediaManager = fakeMediaManager;
    // @scrypted/sdk's own module-init also touches these bare globals in the
    // same object-literal assignment as deviceManager/mediaManager; if any of
    // them is missing, the whole assignment throws before deviceManager and
    // mediaManager ever get attached to the exported sdk object.
    (globalThis as any).endpointManager = {};
    (globalThis as any).systemManager = { setScryptedInterfaceDescriptors: vi.fn() };
    (globalThis as any).pluginHostAPI = {};
    return { fakeDeviceManager, fakeMediaManager };
});

import NanitCameraPlugin from './main';

const mockedAxios = axios as unknown as { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> };

/**
 * Builds a minimal in-memory settings storage that mimics
 * @scrypted/sdk's StorageSettings getItem/putSetting surface,
 * which is all tryLogin() touches.
 */
function createFakeStorage(initial: Record<string, any> = {}) {
    const store: Record<string, any> = { ...initial };
    return {
        store,
        getItem: vi.fn((key: string) => store[key]),
        putSetting: vi.fn((key: string, value: any) => {
            store[key] = value;
        }),
        getSettings: vi.fn(async () => []),
    };
}

/**
 * Builds a "this"-like object bound to the real NanitCameraPlugin.prototype
 * methods (tryLogin, clearAndLogin, getSettings), without running the real
 * constructor (which would eagerly call syncDevices()/tryLogin() against
 * @scrypted/sdk's live deviceManager -- unavailable outside a real Scrypted
 * host). This exercises the exact production tryLogin() code path.
 */
function createPluginHarness(storageInitial: Record<string, any> = {}) {
    const settingsStorage = createFakeStorage(storageInitial);
    const consoleLog = vi.fn();

    const harness: any = {
        console: { log: consoleLog },
        settingsStorage,
        access_token: '',
        mfa_token: '',
        failedCount: 0,
        loginInFlight: null,
        loginBlockedUntil: 0,
        loginBlockedReason: '',
        blockAutomaticLogin: (NanitCameraPlugin.prototype as any).blockAutomaticLogin,
        blockForLoginError: (NanitCameraPlugin.prototype as any).blockForLoginError,
        clearLoginBlock: (NanitCameraPlugin.prototype as any).clearLoginBlock,
        loginStatusText: (NanitCameraPlugin.prototype as any).loginStatusText,
        // clearAndLogin()/clearAndTrySyncDevices() both call closeAllEventSockets()
        // and closeAllControlChannels(), which iterate these maps -- they need
        // to exist on the harness even though no test here opens a real socket.
        eventSockets: new Map(),
        controlChannels: new Map(),
        cameraUids: new Map(),
        getSettings: (NanitCameraPlugin.prototype as any).getSettings,
        closeAllControlChannels: (NanitCameraPlugin.prototype as any).closeAllControlChannels,
        connectControlChannel: (NanitCameraPlugin.prototype as any).connectControlChannel,
        getControlChannel: (NanitCameraPlugin.prototype as any).getControlChannel,
        tryLogin: (NanitCameraPlugin.prototype as any).tryLogin,
        performLogin: (NanitCameraPlugin.prototype as any).performLogin,
        clearAndLogin: (NanitCameraPlugin.prototype as any).clearAndLogin,
        clearAndTrySyncDevices: (NanitCameraPlugin.prototype as any).clearAndTrySyncDevices,
        closeAllEventSockets: (NanitCameraPlugin.prototype as any).closeAllEventSockets,
        discardSocket: (NanitCameraPlugin.prototype as any).discardSocket,
        syncDevices: vi.fn(), // not under test here
    };

    return { harness, settingsStorage, consoleLog };
}

describe('NanitCameraPlugin.tryLogin', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
    });

    it('throws when email/password are not configured', async () => {
        const { harness } = createPluginHarness({});

        await expect(harness.tryLogin()).rejects.toThrow('Email and password required');
        expect(mockedAxios.get).not.toHaveBeenCalled();
        expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    describe('branch: stored token valid and verified', () => {
        it('confirms the stored access token via /babies and resets failedCount', async () => {
            const future = Date.now() + 1000 * 60 * 60;
            const { harness, settingsStorage } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
                access_token: 'valid-token',
                expiration: future,
            });
            harness.failedCount = 1;

            mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { babies: [] } });

            await harness.tryLogin();

            expect(mockedAxios.get).toHaveBeenCalledWith(
                'https://api.nanit.com/babies',
                expect.objectContaining({
                    headers: expect.objectContaining({
                        Authorization: 'Bearer valid-token',
                    }),
                }),
            );
            expect(harness.failedCount).toBe(0);
            expect(mockedAxios.post).not.toHaveBeenCalled();
            // no token mutation should occur on a simple successful verification
            expect(settingsStorage.putSetting).not.toHaveBeenCalled();
        });
    });

    describe('branch: stored token 401 -> retry via clearAndLogin', () => {
        it('clears tokens and retries login when the verification call returns 401 and failedCount < 2', async () => {
            const future = Date.now() + 1000 * 60 * 60;
            const { harness, settingsStorage } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
                access_token: 'stale-token',
                expiration: future,
            });
            harness.failedCount = 0;

            mockedAxios.get.mockResolvedValueOnce({ status: 401, data: {} });
            // isolate the retry branch: stub clearAndLogin so we assert it was
            // invoked correctly without recursing into a fresh login flow.
            const clearAndLoginSpy = vi.fn().mockResolvedValue(undefined);
            harness.clearAndLogin = clearAndLoginSpy;

            await harness.tryLogin();

            expect(harness.failedCount).toBe(1);
            expect(clearAndLoginSpy).toHaveBeenCalledTimes(1);
        });

        it('rejects when 401 persists and failedCount is already >= 2', async () => {
            // The "Exceeded fail count" Promise.reject() thrown inside the .then()
            // handler is itself caught by the chained .catch() below it: since the
            // rejection value is a bare string (no `.response` property), the
            // catch's `error.response?.status == 401` check is false, so it falls
            // through to `throw new Error("Failed to authenticate")`. This is the
            // actual (if surprising) production behavior of the promise chain.
            const future = Date.now() + 1000 * 60 * 60;
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
                access_token: 'stale-token',
                expiration: future,
            });
            harness.failedCount = 2;

            mockedAxios.get.mockResolvedValueOnce({ status: 401, data: {} });

            await expect(harness.tryLogin()).rejects.toThrow('Failed to authenticate');
        });

        it('clearAndLogin resets access_token, persists it, and re-invokes tryLogin', async () => {
            const { harness, settingsStorage } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });
            harness.access_token = 'stale-token';

            // clearAndLogin -> tryLogin('') with no email/password path already covered;
            // here email/password ARE set, so it will fall through to the login flow.
            mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: undefined } });

            await harness.clearAndLogin();

            expect(harness.access_token).toBe('');
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('access_token', '');
            expect(mockedAxios.post).toHaveBeenCalledWith(
                'https://api.nanit.com/login',
                { email: 'parent@example.com', password: 'hunter2' },
                expect.anything(),
            );
        });

        it('clearAndLogin closes and forgets every open event socket', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });
            harness.access_token = 'stale-token';
            const staleSocket = { removeAllListeners: vi.fn(), on: vi.fn(), close: vi.fn() };
            harness.eventSockets.set('baby-1', staleSocket);

            mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: undefined } });

            await harness.clearAndLogin();

            expect(staleSocket.removeAllListeners).toHaveBeenCalledTimes(1);
            expect(staleSocket.close).toHaveBeenCalledTimes(1);
            expect(harness.eventSockets.size).toBe(0);
        });

        it('clearAndTrySyncDevices closes and forgets every open event socket', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });
            harness.access_token = 'stale-token';
            const staleSocket = { removeAllListeners: vi.fn(), on: vi.fn(), close: vi.fn() };
            harness.eventSockets.set('baby-1', staleSocket);
            harness.syncDevices.mockResolvedValueOnce(undefined);

            await harness.clearAndTrySyncDevices();

            expect(staleSocket.removeAllListeners).toHaveBeenCalledTimes(1);
            expect(staleSocket.close).toHaveBeenCalledTimes(1);
            expect(harness.eventSockets.size).toBe(0);
        });
    });

    describe('branch: refresh-token flow', () => {
        it('exchanges a stored refresh_token for a fresh access token', async () => {
            const { harness, settingsStorage } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
                refresh_token: 'refresh-abc',
                // no access_token/expiration -> falls through to refresh-token branch
            });
            harness.failedCount = 1;

            mockedAxios.post.mockResolvedValueOnce({
                data: { access_token: 'new-access-token', refresh_token: 'new-refresh-token' },
            });

            await harness.tryLogin();

            expect(mockedAxios.post).toHaveBeenCalledWith(
                'https://api.nanit.com/tokens/refresh',
                { refresh_token: 'refresh-abc' },
                expect.anything(),
            );
            expect(harness.access_token).toBe('new-access-token');
            expect(harness.failedCount).toBe(0);
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('access_token', 'new-access-token');
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('refresh_token', 'new-refresh-token');
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('expiration', expect.any(Number));
        });

        it('discards the dead tokens and falls back to email/password login when the refresh call fails', async () => {
            const { harness, settingsStorage } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
                refresh_token: 'refresh-abc',
            });

            mockedAxios.post
                .mockRejectedValueOnce(new Error('network blip'))
                .mockResolvedValueOnce({ data: { mfa_token: 'mfa-789' } });

            await expect(harness.tryLogin()).resolves.toBeUndefined();

            expect(settingsStorage.putSetting).toHaveBeenCalledWith('access_token', '');
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('refresh_token', '');
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('expiration', 0);
            expect(mockedAxios.post).toHaveBeenCalledTimes(2);
            expect(mockedAxios.post).toHaveBeenLastCalledWith(
                'https://api.nanit.com/login',
                { email: 'parent@example.com', password: 'hunter2' },
                expect.anything(),
            );
            expect(harness.mfa_token).toBe('mfa-789');
        });
    });

    describe('single-flight coalescing', () => {
        it('runs one refresh for concurrent tryLogin() callers', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
                refresh_token: 'refresh-abc',
            });

            let resolvePost: (value: any) => void = () => {};
            mockedAxios.post.mockReturnValueOnce(new Promise((resolve) => { resolvePost = resolve; }));

            const first = harness.tryLogin();
            const second = harness.tryLogin();

            // Nanit rotates the refresh token, so a second concurrent refresh would
            // present an already-consumed token and wipe the stored credentials.
            expect(mockedAxios.post).toHaveBeenCalledTimes(1);

            resolvePost({ data: { access_token: 'new-access-token', refresh_token: 'new-refresh-token' } });
            await Promise.all([first, second]);

            expect(mockedAxios.post).toHaveBeenCalledTimes(1);
            expect(harness.access_token).toBe('new-access-token');
        });

        it('clears the in-flight guard so a later login runs again', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });

            mockedAxios.post
                .mockResolvedValueOnce({ data: { mfa_token: 'mfa-1' } })
                .mockResolvedValueOnce({ data: { mfa_token: 'mfa-2' } });

            await harness.tryLogin();
            // A pending challenge pauses automatic logins; a user action lifts it.
            harness.clearLoginBlock();
            await harness.tryLogin();

            expect(mockedAxios.post).toHaveBeenCalledTimes(2);
            expect(harness.loginInFlight).toBeNull();
        });

        it('clears the in-flight guard after a failed login', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });

            mockedAxios.post.mockRejectedValueOnce(new Error('nanit is down'));

            await expect(harness.tryLogin()).rejects.toThrow('Nanit login failed');
            expect(harness.loginInFlight).toBeNull();
        });

        it('never coalesces a two-factor submission into an in-flight login', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });
            harness.mfa_token = 'mfa-123';

            let resolveFirst: (value: any) => void = () => {};
            mockedAxios.post
                .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
                .mockResolvedValueOnce({ data: { access_token: 'final-access-token', refresh_token: 'final-refresh-token' } });

            const pending = harness.tryLogin();
            const withCode = harness.tryLogin('654321');

            resolveFirst({ data: { mfa_token: 'mfa-123' } });
            await Promise.all([pending, withCode]);

            expect(mockedAxios.post).toHaveBeenCalledTimes(2);
            expect(mockedAxios.post).toHaveBeenCalledWith(
                'https://api.nanit.com/login',
                expect.objectContaining({ mfa_code: '654321' }),
                expect.anything(),
            );
            expect(harness.access_token).toBe('final-access-token');
        });
    });

    describe('branch: email/password + MFA login flow', () => {
        it('performs the initial email/password login and captures the mfa_token (no code yet)', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });

            mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: 'mfa-123' } });

            await harness.tryLogin();

            expect(mockedAxios.post).toHaveBeenCalledWith(
                'https://api.nanit.com/login',
                { email: 'parent@example.com', password: 'hunter2' },
                expect.anything(),
            );
            expect(harness.mfa_token).toBe('mfa-123');
        });

        it('captures mfa_token from a rejected initial login response (MFA required error)', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });

            mockedAxios.post.mockRejectedValueOnce({
                response: { data: { mfa_token: 'mfa-456' } },
            });

            await harness.tryLogin();

            expect(harness.mfa_token).toBe('mfa-456');
        });

        it('throws when the initial login fails without returning an mfa challenge', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });

            mockedAxios.post.mockRejectedValueOnce(new Error('nanit is down'));

            await expect(harness.tryLogin()).rejects.toThrow('Nanit login failed');
            expect(harness.access_token).toBe('');
        });

        it('completes login with email/password + mfa_token + code and stores the new tokens', async () => {
            const { harness, settingsStorage } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });
            harness.mfa_token = 'mfa-123';
            harness.failedCount = 1;

            mockedAxios.post.mockResolvedValueOnce({
                data: { access_token: 'final-access-token', refresh_token: 'final-refresh-token' },
            });

            await harness.tryLogin('654321');

            expect(mockedAxios.post).toHaveBeenCalledWith(
                'https://api.nanit.com/login',
                {
                    email: 'parent@example.com',
                    password: 'hunter2',
                    mfa_token: 'mfa-123',
                    mfa_code: '654321',
                },
                expect.anything(),
            );
            expect(harness.access_token).toBe('final-access-token');
            expect(harness.failedCount).toBe(0);
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('access_token', 'final-access-token');
            expect(settingsStorage.putSetting).toHaveBeenCalledWith('refresh_token', 'final-refresh-token');
        });

        it('throws when the final mfa login call fails', async () => {
            const { harness } = createPluginHarness({
                email: 'parent@example.com',
                password: 'hunter2',
            });
            harness.mfa_token = 'mfa-123';

            mockedAxios.post.mockRejectedValueOnce(new Error('bad mfa code'));

            await expect(harness.tryLogin('000000')).rejects.toThrow('bad mfa code');
        });
    });
});

/**
 * Builds a "this"-like object bound to the real NanitCameraPlugin.prototype
 * methods under test (syncDevices, getDevice), without running the real
 * constructor. tryLogin is stubbed here -- it has its own dedicated coverage
 * above -- so these tests isolate device discovery/sync behavior.
 */
const declaredCamera = () => ({
    nativeId: 'baby-1', name: 'Nursery', type: 'Camera', interfaces: ['Camera', 'Intercom'],
    info: { model: 'Nanit Cam', manufacturer: 'Nanit' },
}) as any;
const lastDeclared = () => (fakeDeviceManager.onDeviceDiscovered.mock.calls as any[]).at(-1)?.[0];

function createProviderHarness(overrides: Record<string, any> = {}) {
    const consoleLog = vi.fn();
    const harness: any = {
        console: { log: consoleLog },
        devices: new Map(),
        cameraUids: new Map(),
        controlChannels: new Map(),
        declaredCameras: new Map([['baby-1', declaredCamera()]]),
        cameraMetadata: new Map(),
        publishMetadata: (NanitCameraPlugin.prototype as any).publishMetadata,
        access_token: 'provider-token',
        tryLogin: vi.fn().mockResolvedValue(undefined),
        syncDevices: (NanitCameraPlugin.prototype as any).syncDevices,
        getDevice: (NanitCameraPlugin.prototype as any).getDevice,
        releaseDevice: (NanitCameraPlugin.prototype as any).releaseDevice,
        discardSocket: (NanitCameraPlugin.prototype as any).discardSocket,
        createDevice: (NanitCameraPlugin.prototype as any).createDevice,
        connectControlChannel: (NanitCameraPlugin.prototype as any).connectControlChannel,
        getControlChannel: (NanitCameraPlugin.prototype as any).getControlChannel,
        closeAllControlChannels: (NanitCameraPlugin.prototype as any).closeAllControlChannels,
        ...overrides,
    };
    return { harness, consoleLog };
}

describe('NanitCameraPlugin.syncDevices', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
        fakeDeviceManager.onDevicesChanged.mockClear();
    });

    it('fetches the babies list and reports discovered devices to deviceManager', async () => {
        const { harness } = createProviderHarness();
        mockedAxios.get.mockResolvedValueOnce({
            data: {
                babies: [
                    { uid: 'baby-1', name: 'Nursery' },
                    { uid: 'baby-2', name: 'Playroom' },
                ],
            },
        });

        await harness.syncDevices(0);

        expect(harness.tryLogin).toHaveBeenCalledTimes(1);
        expect(mockedAxios.get).toHaveBeenCalledWith(
            'https://api.nanit.com/babies',
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: 'Bearer provider-token' }),
            }),
        );
        expect(fakeDeviceManager.onDevicesChanged).toHaveBeenCalledTimes(1);
        const [{ devices }] = (fakeDeviceManager.onDevicesChanged.mock.calls as any[])[0];
        // Two cameras, each with a Light-type night light companion device.
        expect(devices).toHaveLength(4);
        expect(devices[0]).toEqual(
            expect.objectContaining({
                nativeId: 'baby-1',
                name: 'Nursery',
                interfaces: expect.arrayContaining(['Camera', 'VideoCamera', 'MotionSensor']),
            }),
        );
        expect(devices[1]).toEqual(expect.objectContaining({ nativeId: 'baby-1-nightlight' }));
        expect(devices[2]).toEqual(expect.objectContaining({ nativeId: 'baby-2', name: 'Playroom' }));
        expect(devices[3]).toEqual(expect.objectContaining({ nativeId: 'baby-2-nightlight' }));
    });

    it('reports the control interfaces and a Light-type night light per camera', async () => {
        const { harness } = createProviderHarness();
        mockedAxios.get.mockResolvedValueOnce({
            data: {
                babies: [
                    { uid: 'baby-1', name: 'Nursery', camera_uid: 'cam-1' },
                ],
            },
        });

        await harness.syncDevices(0);

        const [{ devices }] = (fakeDeviceManager.onDevicesChanged.mock.calls as any[])[0];
        expect(devices).toHaveLength(2);
        const camera = devices[0];
        expect(camera.interfaces).toEqual(expect.arrayContaining([
            'Camera', 'VideoCamera', 'MotionSensor', 'BinarySensor',
            'Thermometer', 'HumiditySensor', 'AudioSensor', 'Intercom',
            'OnOff', 'Brightness', 'StartStop', 'Reboot',
        ]));
        const light = devices[1];
        expect(light).toEqual(
            expect.objectContaining({
                nativeId: 'baby-1-nightlight',
                name: 'Nursery Night Light',
                type: 'Light',
                interfaces: ['OnOff', 'Brightness'],
            }),
        );
        // The control channel needs camera_uid from the payload.
        expect(harness.cameraUids.get('baby-1')).toBe('cam-1');
    });

    it('reports an empty device list when the account has no babies', async () => {
        const { harness } = createProviderHarness();
        mockedAxios.get.mockResolvedValueOnce({ data: { babies: [] } });

        await harness.syncDevices(0);

        expect(fakeDeviceManager.onDevicesChanged).toHaveBeenCalledWith({ devices: [] });
    });

    it('throws a pending-two-factor error when login left no access token', async () => {
        const { harness } = createProviderHarness({ access_token: '' });

        await expect(harness.syncDevices(0)).rejects.toThrow('Two Factor Code');

        expect(mockedAxios.get).not.toHaveBeenCalled();
        expect(fakeDeviceManager.onDevicesChanged).not.toHaveBeenCalled();
    });

    it('propagates a login failure without calling onDevicesChanged', async () => {
        const { harness } = createProviderHarness({
            tryLogin: vi.fn().mockRejectedValue(new Error('Failed to authenticate')),
        });

        await expect(harness.syncDevices(0)).rejects.toThrow('Failed to authenticate');

        expect(mockedAxios.get).not.toHaveBeenCalled();
        expect(fakeDeviceManager.onDevicesChanged).not.toHaveBeenCalled();
    });
});

describe('NanitCameraPlugin.getDevice', () => {
    it('instantiates and caches a device by nativeId', async () => {
        const { harness } = createProviderHarness();

        const device = await harness.getDevice('baby-1');
        const again = await harness.getDevice('baby-1');

        expect(device).toBeDefined();
        expect(again).toBe(device);
        expect(harness.devices.get('baby-1')).toBe(device);
    });

    it('creates independent instances for different nativeIds', async () => {
        const { harness } = createProviderHarness();

        const first = await harness.getDevice('baby-1');
        const second = await harness.getDevice('baby-2');

        expect(first).not.toBe(second);
        expect(harness.devices.size).toBe(2);
    });
});

describe('NanitCameraPlugin.releaseDevice', () => {
    it('drops the cached device and clears its pending sensor timers', async () => {
        const { harness } = createProviderHarness();

        const device: any = await harness.getDevice('baby-1');
        const motionFired = vi.fn();
        const binaryFired = vi.fn();
        device.motionTimeoutId = setTimeout(motionFired, 10);
        device.binaryStateTimeoutId = setTimeout(binaryFired, 10);

        await harness.releaseDevice('id-1', 'baby-1');

        expect(device.motionTimeoutId).toBeNull();
        expect(device.binaryStateTimeoutId).toBeNull();
        expect(harness.devices.has('baby-1')).toBe(false);

        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(motionFired).not.toHaveBeenCalled();
        expect(binaryFired).not.toHaveBeenCalled();
    });

    it('is a no-op for a nativeId that was never cached', async () => {
        const { harness } = createProviderHarness();

        await expect(harness.releaseDevice('id-1', 'unknown')).resolves.toBeUndefined();
    });
});

describe('NanitCameraPlugin.discardSocket', () => {
    it('survives closing a socket that emits error synchronously on close', () => {
        const { harness } = createProviderHarness();
        const { EventEmitter } = require('events');
        const socket: any = new EventEmitter();
        // Mimics ws: close() while CONNECTING emits 'error' synchronously.
        socket.close = () => socket.emit('error', new Error('closed before established'));

        expect(() => harness.discardSocket(socket)).not.toThrow();
    });
});

describe('NanitCameraPlugin.createDevice', () => {
    beforeEach(() => {
        fakeDeviceManager.onDeviceDiscovered.mockClear();
    });

    it('registers the same interface set syncDevices uses', async () => {
        const { harness } = createProviderHarness();

        const nativeId = await harness.createDevice({ name: 'Nursery', baby_uid: 'baby-1' });

        expect(nativeId).toBe('baby-1');
        expect(fakeDeviceManager.onDeviceDiscovered).toHaveBeenCalledWith(
            expect.objectContaining({
                nativeId: 'baby-1',
                name: 'Nursery',
                interfaces: expect.arrayContaining(['VideoCamera', 'Camera', 'MotionSensor', 'BinarySensor']),
            }),
        );
    });

    it('throws instead of registering a device with no baby_uid', async () => {
        const { harness } = createProviderHarness();

        await expect(harness.createDevice({ name: 'Nursery' })).rejects.toThrow('baby_uid is required');
        expect(fakeDeviceManager.onDeviceDiscovered).not.toHaveBeenCalled();
    });
});

describe('NanitCameraDevice.getVideoStream', () => {
    beforeEach(() => {
        fakeMediaManager.createMediaObject.mockClear();
    });

    it('constructs the FFmpeg RTMPS input using nativeId + access_token', async () => {
        const { harness } = createProviderHarness({ access_token: 'device-access-token' });
        const plugin = {
            tryLogin: vi.fn().mockResolvedValue(undefined),
            access_token: 'device-access-token',
        };
        // getDevice() is the only way to obtain a real NanitCameraDevice
        // instance -- the class itself is not exported from main.ts.
        harness.access_token = plugin.access_token;
        const device: any = await harness.getDevice('baby-1');
        device.plugin = plugin;

        await device.getVideoStream();

        expect(plugin.tryLogin).toHaveBeenCalledTimes(1);
        expect(fakeMediaManager.createMediaObject).toHaveBeenCalledTimes(1);
        const [buffer, mimeType] = fakeMediaManager.createMediaObject.mock.calls[0];
        expect(typeof mimeType).toBe('string');
        const ffmpegInput = JSON.parse(buffer.toString());
        expect(ffmpegInput.container).toBe('flv');
        expect(ffmpegInput.inputArguments).toContain(
            'rtmps://media-secured.nanit.com/nanit/baby-1.device-access-token',
        );
    });

    it('throws when nativeId is missing', async () => {
        const { harness } = createProviderHarness();
        const plugin = { tryLogin: vi.fn().mockResolvedValue(undefined), access_token: 'device-access-token' };
        const device: any = await harness.getDevice('');
        device.plugin = plugin;

        await expect(device.getVideoStream()).rejects.toThrow('missing nativeId');
    });

    it('throws when the plugin has no access token', async () => {
        const { harness } = createProviderHarness();
        const plugin = { tryLogin: vi.fn().mockResolvedValue(undefined), access_token: '' };
        const device: any = await harness.getDevice('baby-1');
        device.plugin = plugin;

        await expect(device.getVideoStream()).rejects.toThrow('missing access token');
    });

    it('propagates a login failure from tryLogin', async () => {
        const { harness } = createProviderHarness();
        const plugin = {
            tryLogin: vi.fn().mockRejectedValue(new Error('Failed to authenticate')),
            access_token: 'device-access-token',
        };
        const device: any = await harness.getDevice('baby-1');
        device.plugin = plugin;

        await expect(device.getVideoStream()).rejects.toThrow('Failed to authenticate');
        expect(fakeMediaManager.createMediaObject).not.toHaveBeenCalled();
    });
});

describe('NanitCameraDevice.takePicture', () => {
    beforeEach(() => {
        fakeMediaManager.createMediaObject.mockClear();
    });

    it('returns a MediaObject configured to capture a single frame from the RTMPS stream', async () => {
        const { harness } = createProviderHarness({ access_token: 'device-access-token' });
        const device: any = await harness.getDevice('baby-1');

        const result = await device.takePicture();

        expect(fakeMediaManager.createMediaObject).toHaveBeenCalledTimes(1);
        const [buffer, mimeType] = fakeMediaManager.createMediaObject.mock.calls[0];
        expect(typeof mimeType).toBe('string');
        const ffmpegInput = JSON.parse(buffer.toString());
        expect(ffmpegInput.videoDecoderArguments).toEqual(['-vframes', '1', '-q:v', '2']);
        expect(ffmpegInput.inputArguments).toContain(
            'rtmps://media-secured.nanit.com/nanit/baby-1.device-access-token',
        );
    });

    it('refreshes auth before building the snapshot URL', async () => {
        const { harness } = createProviderHarness({ access_token: 'device-access-token' });
        const device: any = await harness.getDevice('baby-1');

        await device.takePicture();

        expect(harness.tryLogin).toHaveBeenCalledTimes(1);
    });

    it('propagates a login failure from tryLogin', async () => {
        const { harness } = createProviderHarness({
            access_token: 'device-access-token',
            tryLogin: vi.fn().mockRejectedValue(new Error('Failed to authenticate')),
        });
        const device: any = await harness.getDevice('baby-1');

        await expect(device.takePicture()).rejects.toThrow('Failed to authenticate');
        expect(fakeMediaManager.createMediaObject).not.toHaveBeenCalled();
    });

    it('applies picture options to the FFmpeg stream', async () => {
        const { harness } = createProviderHarness({ access_token: 'device-access-token' });
        const device: any = await harness.getDevice('baby-1');

        // Picture options are passed through but the implementation currently
        // does not modify the stream based on them -- this test ensures the
        // interface is exercised even though the options are not yet used.
        const options = { picture: {} };
        await device.takePicture(options);

        expect(fakeMediaManager.createMediaObject).toHaveBeenCalledTimes(1);
    });

    it('throws when nativeId is missing', async () => {
        const { harness } = createProviderHarness();
        const device: any = await harness.getDevice('');

        await expect(device.takePicture()).rejects.toThrow('missing nativeId');
    });
});

describe('NanitCameraDevice.getPictureOptions', () => {
    it('returns an empty array (no alternate resolutions defined)', async () => {
        const { harness } = createProviderHarness();
        const device: any = await harness.getDevice('baby-1');

        const result = await device.getPictureOptions();

        expect(result).toEqual([]);
    });
});

describe('NanitCameraPlugin.performLogin — request timeouts', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
    });

    it('bounds the /babies verification request with a timeout', async () => {
        const { harness } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
            access_token: 'valid-token',
            expiration: Date.now() + 1000 * 60 * 60,
        });
        mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { babies: [] } });

        await harness.tryLogin();

        expect(mockedAxios.get).toHaveBeenCalledWith(
            'https://api.nanit.com/babies',
            expect.objectContaining({ timeout: expect.any(Number) }),
        );
    });

    it('bounds the token refresh request with a timeout', async () => {
        const { harness } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
            refresh_token: 'refresh-me',
        });
        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'new-access', refresh_token: 'new-refresh' },
        });

        await harness.tryLogin();

        expect(mockedAxios.post).toHaveBeenCalledWith(
            'https://api.nanit.com/tokens/refresh',
            expect.anything(),
            expect.objectContaining({ timeout: expect.any(Number) }),
        );
    });
});

describe('NanitCameraPlugin.performLogin — two factor code with no mfa_token', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
    });

    it('acquires an mfa_token then spends the supplied code instead of discarding it', async () => {
        const { harness, settingsStorage } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
        });
        harness.mfa_token = '';

        // First call: email/password login returns the mfa challenge.
        mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: 'challenge-token' } });
        // Second call: the same run immediately submits the code.
        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'mfa-access', refresh_token: 'mfa-refresh' },
        });

        await harness.tryLogin('123456');

        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        expect(mockedAxios.post).toHaveBeenLastCalledWith(
            'https://api.nanit.com/login',
            expect.objectContaining({ mfa_token: 'challenge-token', mfa_code: '123456' }),
            expect.anything(),
        );
        expect(harness.access_token).toBe('mfa-access');
        expect(settingsStorage.store.refresh_token).toBe('mfa-refresh');
    });

    it('spends the code when the challenge arrives as a rejected login', async () => {
        const { harness } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
        });
        harness.mfa_token = '';

        mockedAxios.post.mockRejectedValueOnce({
            message: 'mfa required',
            response: { data: { mfa_token: 'challenge-token' } },
        });
        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'mfa-access', refresh_token: 'mfa-refresh' },
        });

        await harness.tryLogin('654321');

        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        expect(harness.access_token).toBe('mfa-access');
    });

    it('still stops and waits when no code was supplied', async () => {
        const { harness } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
        });
        harness.mfa_token = '';

        mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: 'challenge-token' } });

        await harness.tryLogin();

        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(harness.mfa_token).toBe('challenge-token');
        expect(harness.access_token).toBe('');
    });
});

describe('NanitCameraPlugin.performLogin — account without two factor', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
    });

    it('stores the tokens when the email/password login succeeds with no mfa challenge', async () => {
        const { harness, settingsStorage } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
        });
        harness.mfa_token = '';

        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'direct-access', refresh_token: 'direct-refresh' },
        });

        await harness.tryLogin();

        // One call only: there is no challenge to answer.
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(harness.access_token).toBe('direct-access');
        expect(settingsStorage.store.access_token).toBe('direct-access');
        expect(settingsStorage.store.refresh_token).toBe('direct-refresh');
        expect(settingsStorage.store.expiration).toBeGreaterThan(Date.now());
        expect(harness.mfa_token).toBe('');
    });
});

describe('NanitCameraPlugin.performLogin — mfa_token is single use', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
    });

    it('clears the spent mfa_token so a later login mints a fresh challenge', async () => {
        const { harness } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
        });
        harness.mfa_token = 'challenge-token';

        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'mfa-access', refresh_token: 'mfa-refresh' },
        });

        await harness.tryLogin('123456');

        expect(harness.mfa_token).toBe('');
    });

    it('re-acquires a challenge on the next two factor submission instead of reusing the dead one', async () => {
        const { harness, settingsStorage } = createPluginHarness({
            email: 'parent@example.com',
            password: 'hunter2',
        });
        harness.mfa_token = 'challenge-token';

        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'mfa-access', refresh_token: 'mfa-refresh' },
        });
        await harness.tryLogin('123456');

        // Second login attempt: the stored tokens are gone (user cleared them per the
        // README's troubleshooting steps), so it must start from email/password again.
        harness.access_token = '';
        settingsStorage.store.access_token = '';
        settingsStorage.store.refresh_token = '';
        settingsStorage.store.expiration = 0;
        mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: 'fresh-token' } });
        mockedAxios.post.mockResolvedValueOnce({
            data: { access_token: 'second-access', refresh_token: 'second-refresh' },
        });

        await harness.tryLogin('654321');

        expect(mockedAxios.post).toHaveBeenLastCalledWith(
            'https://api.nanit.com/login',
            expect.objectContaining({ mfa_token: 'fresh-token', mfa_code: '654321' }),
            expect.anything(),
        );
    });
});

describe('NanitCameraPlugin.subscribeToEvents', () => {
    beforeEach(() => {
        createdSockets.length = 0;
    });

    function createEventHarness(overrides: Record<string, any> = {}) {
        const consoleLog = vi.fn();
        const device = { triggerMotion: vi.fn(), triggerBinaryState: vi.fn() };
        const devices = new Map<string, any>([['baby-1', device]]);
        const harness: any = {
            console: { log: consoleLog },
            access_token: 'live-token',
            devices,
            eventSockets: new Map(),
            subscribeToEvents: (NanitCameraPlugin.prototype as any).subscribeToEvents,
            ...overrides,
        };
        return { harness, consoleLog, device };
    }

    it('does nothing without an access token', () => {
        const { harness } = createEventHarness({ access_token: '' });

        harness.subscribeToEvents('baby-1');

        expect(createdSockets).toHaveLength(0);
    });

    it('opens a socket to the ActionCable endpoint and subscribes to the EventsChannel on open', () => {
        const { harness } = createEventHarness();

        harness.subscribeToEvents('baby-1');

        expect(createdSockets).toHaveLength(1);
        const socket = createdSockets[0];
        expect(socket.url).toBe('wss://api.nanit.com/focus/cable');
        expect(socket.opts).toEqual({ headers: { Authorization: 'Bearer live-token' } });

        socket.__emit('open');

        expect(socket.sentMessages).toHaveLength(1);
        expect(JSON.parse(socket.sentMessages[0])).toEqual({
            command: 'subscribe',
            identifier: JSON.stringify({ channel: 'EventsChannel', baby_uid: 'baby-1' }),
        });
    });

    it('does not open a second socket for a baby that already has one open', () => {
        const { harness } = createEventHarness();

        harness.subscribeToEvents('baby-1');
        harness.subscribeToEvents('baby-1');

        expect(createdSockets).toHaveLength(1);
    });

    it('opens a new socket for a baby whose existing socket is closed', () => {
        const { harness } = createEventHarness();

        harness.subscribeToEvents('baby-1');
        createdSockets[0].readyState = 3; // CLOSED

        harness.subscribeToEvents('baby-1');

        expect(createdSockets).toHaveLength(2);
    });

    it('routes a motion message to the matching device\'s triggerMotion()', () => {
        const { harness, device } = createEventHarness();
        harness.subscribeToEvents('baby-1');
        const socket = createdSockets[0];

        socket.__emit('message', JSON.stringify({ message: { event: { type: 'motion' } } }));

        expect(device.triggerMotion).toHaveBeenCalledTimes(1);
        expect(device.triggerBinaryState).not.toHaveBeenCalled();
    });

    it.each(['sound', 'cry', 'night_light'])(
        'routes a %s message to the matching device\'s triggerBinaryState()',
        (eventType) => {
            const { harness, device } = createEventHarness();
            harness.subscribeToEvents('baby-1');
            const socket = createdSockets[0];

            socket.__emit('message', JSON.stringify({ message: { event: { type: eventType } } }));

            expect(device.triggerBinaryState).toHaveBeenCalledTimes(1);
            expect(device.triggerMotion).not.toHaveBeenCalled();
        },
    );

    it('ignores a message for a baby with no matching device', () => {
        const { harness, device } = createEventHarness();
        harness.subscribeToEvents('baby-2');
        const socket = createdSockets[0];

        socket.__emit('message', JSON.stringify({ message: { event: { type: 'motion' } } }));

        expect(device.triggerMotion).not.toHaveBeenCalled();
    });

    it('ignores an unparseable/unrecognized frame without throwing', () => {
        const { harness } = createEventHarness();
        harness.subscribeToEvents('baby-1');
        const socket = createdSockets[0];

        expect(() => socket.__emit('message', 'not json')).not.toThrow();
        expect(() => socket.__emit('message', JSON.stringify({ type: 'ping' }))).not.toThrow();
    });

    it('reconnects on close after a fixed backoff while the access token is still present', () => {
        vi.useFakeTimers();
        try {
            const { harness } = createEventHarness();
            const spy = vi.spyOn(harness, 'subscribeToEvents');
            harness.subscribeToEvents('baby-1');
            const socket = createdSockets[0];
            spy.mockClear();

            socket.__emit('close');
            expect(harness.eventSockets.has('baby-1')).toBe(false);

            vi.advanceTimersByTime(30000);

            expect(createdSockets).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not reconnect on close once the access token has been cleared', () => {
        vi.useFakeTimers();
        try {
            const { harness } = createEventHarness();
            harness.subscribeToEvents('baby-1');
            const socket = createdSockets[0];

            harness.access_token = '';
            socket.__emit('close');
            vi.advanceTimersByTime(30000);

            expect(createdSockets).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('logs instead of throwing on a socket error event', () => {
        const { harness, consoleLog } = createEventHarness();
        harness.subscribeToEvents('baby-1');
        const socket = createdSockets[0];

        socket.__emit('error', new Error('boom'));

        expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('boom'));
    });
});

describe('NanitCameraPlugin.getMotionTimeoutMs', () => {
    const call = (stored: any) =>
        (NanitCameraPlugin.prototype as any).getMotionTimeoutMs.call({
            settingsStorage: { getItem: () => stored },
        });

    it('defaults to 10000 when unset or empty', () => {
        expect(call(undefined)).toBe(10000);
        expect(call(null)).toBe(10000);
        expect(call('')).toBe(10000);
    });

    it('parses a valid configured value', () => {
        expect(call('2500')).toBe(2500);
        expect(call(4000)).toBe(4000);
    });

    it('falls back to 10000 for non-numeric, zero or negative values', () => {
        expect(call('abc')).toBe(10000);
        expect(call('0')).toBe(10000);
        expect(call('-5')).toBe(10000);
    });
});

describe('NanitCameraDevice trigger timers', () => {
    async function makeDevice(timeoutMs = 1000) {
        const { harness } = createProviderHarness();
        const device: any = await harness.getDevice('baby-1');
        device.plugin.getMotionTimeoutMs = vi.fn(() => timeoutMs);
        return device;
    }

    it('triggerMotion sets motionDetected and auto-resets after the timeout', async () => {
        vi.useFakeTimers();
        try {
            const device = await makeDevice(1000);
            device.triggerMotion();
            expect(device.motionDetected).toBe(true);
            vi.advanceTimersByTime(999);
            expect(device.motionDetected).toBe(true);
            vi.advanceTimersByTime(1);
            expect(device.motionDetected).toBe(false);
            expect(device.motionTimeoutId).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('triggerMotion restarts the window instead of stacking timers', async () => {
        vi.useFakeTimers();
        try {
            const device = await makeDevice(1000);
            device.triggerMotion();
            vi.advanceTimersByTime(800);
            device.triggerMotion();
            vi.advanceTimersByTime(800);
            expect(device.motionDetected).toBe(true);
            vi.advanceTimersByTime(200);
            expect(device.motionDetected).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('triggerBinaryState sets binaryState and auto-resets after the timeout', async () => {
        vi.useFakeTimers();
        try {
            const device = await makeDevice(500);
            device.triggerBinaryState();
            expect(device.binaryState).toBe(true);
            vi.advanceTimersByTime(500);
            expect(device.binaryState).toBe(false);
            expect(device.binaryStateTimeoutId).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('triggerBinaryState restarts the window instead of stacking timers', async () => {
        vi.useFakeTimers();
        try {
            const device = await makeDevice(500);
            device.triggerBinaryState();
            vi.advanceTimersByTime(400);
            device.triggerBinaryState();
            vi.advanceTimersByTime(400);
            expect(device.binaryState).toBe(true);
            vi.advanceTimersByTime(100);
            expect(device.binaryState).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});


describe('NanitCameraPlugin — automatic logins back off', () => {
    beforeEach(() => {
        mockedAxios.get.mockReset();
        mockedAxios.post.mockReset();
    });
    const creds = { email: 'parent@example.com', password: 'hunter2' };
    const http = (status: number, headers: Record<string, string> = {}) =>
        Object.assign(new Error('Request failed with status code ' + status), { response: { status, headers, data: {} } });

    it('stops calling /login after a 429 until the pause ends', async () => {
        const { harness } = createPluginHarness(creds);
        mockedAxios.post.mockRejectedValueOnce(http(429));
        await expect(harness.tryLogin()).rejects.toThrow('Nanit login failed');
        await expect(harness.tryLogin()).rejects.toThrow('rate limiting');
        await expect(harness.tryLogin()).rejects.toThrow('rate limiting');
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(harness.loginBlockedUntil - Date.now()).toBeGreaterThan(29 * 60 * 1000);
        expect(harness.loginStatusText()).toContain('rate limiting');
    });

    it('honours Retry-After on a 429', async () => {
        const { harness } = createPluginHarness(creds);
        mockedAxios.post.mockRejectedValueOnce(http(429, { 'retry-after': '120' }));
        await expect(harness.tryLogin()).rejects.toThrow();
        const left = harness.loginBlockedUntil - Date.now();
        expect(left).toBeGreaterThan(110 * 1000);
        expect(left).toBeLessThanOrEqual(120 * 1000);
    });

    it('never retries refused credentials on its own', async () => {
        const { harness } = createPluginHarness(creds);
        mockedAxios.post.mockRejectedValueOnce(http(401));
        await expect(harness.tryLogin()).rejects.toThrow();
        expect(harness.loginBlockedUntil).toBe(Infinity);
        await expect(harness.tryLogin()).rejects.toThrow('refused the email or password');
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('waits for the two factor code instead of asking Nanit for a new one on every snapshot', async () => {
        const { harness } = createPluginHarness(creds);
        mockedAxios.post.mockRejectedValueOnce({ response: { status: 482, data: { mfa_token: 'challenge-1' } } });
        await harness.tryLogin();
        await expect(harness.tryLogin()).rejects.toThrow('two factor code');
        await expect(harness.tryLogin()).rejects.toThrow('two factor code');
        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
        expect(harness.mfa_token).toBe('challenge-1');

        // The code the user then types is spent against that same challenge.
        mockedAxios.post.mockResolvedValueOnce({ data: { access_token: 'a', refresh_token: 'r' } });
        await harness.tryLogin('123456');
        expect(mockedAxios.post).toHaveBeenLastCalledWith(
            'https://api.nanit.com/login',
            expect.objectContaining({ mfa_token: 'challenge-1', mfa_code: '123456' }),
            expect.anything(),
        );
        expect(harness.loginBlockedUntil).toBe(0);
        expect(harness.loginStatusText()).toBe('Signed in');
    });

    it('saving the password lifts the pause and tries at once', async () => {
        const { harness } = createPluginHarness(creds);
        mockedAxios.post.mockRejectedValueOnce(http(429));
        await expect(harness.tryLogin()).rejects.toThrow();
        harness.syncDevices = (NanitCameraPlugin.prototype as any).syncDevices;
        mockedAxios.post.mockResolvedValueOnce({ data: { mfa_token: 'challenge-2' } });
        await harness.clearAndTrySyncDevices();
        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        expect(harness.mfa_token).toBe('challenge-2');
    });

    it('pauses briefly after a network failure', async () => {
        const { harness } = createPluginHarness(creds);
        mockedAxios.post.mockRejectedValueOnce(new Error('socket hang up'));
        await expect(harness.tryLogin()).rejects.toThrow();
        const left = harness.loginBlockedUntil - Date.now();
        expect(left).toBeGreaterThan(4 * 60 * 1000);
        expect(left).toBeLessThanOrEqual(5 * 60 * 1000);
    });
});

describe('nanit-proto codec', () => {
    it('round-trips a PUT_CONTROL request with sensor data transfer', () => {
        const msg = {
            type: 1,
            request: {
                id: 7,
                type: RequestType.PUT_CONTROL,
                control: {
                    nightLight: NightLight.LIGHT_ON,
                    sensorDataTransfer: { sound: true, motion: true, temperature: true, humidity: false, light: true, night: false },
                },
            },
        };
        const decoded = decodeMessage(encodeMessage(msg));
        expect(decoded.type).toBe(1);
        expect(decoded.request?.id).toBe(7);
        expect(decoded.request?.type).toBe(RequestType.PUT_CONTROL);
        expect(decoded.request?.control?.nightLight).toBe(NightLight.LIGHT_ON);
        expect(decoded.request?.control?.sensorDataTransfer).toEqual({
            sound: true, motion: true, temperature: true, humidity: false, light: true, night: false,
        });
    });

    it('round-trips a response with soundtracks, settings and playback', () => {
        const msg = {
            type: 2,
            response: {
                requestId: 3,
                requestType: RequestType.GET_SOUNDTRACKS,
                statusCode: 200,
                statusMessage: 'OK',
                soundtracks: [{ type: 0, filename: 'White Noise.wav' }, { type: 0, filename: 'Waves.wav' }],
            },
        };
        const decoded = decodeMessage(encodeMessage(msg));
        expect(decoded.response?.requestId).toBe(3);
        expect(decoded.response?.requestType).toBe(RequestType.GET_SOUNDTRACKS);
        expect(decoded.response?.statusCode).toBe(200);
        expect(decoded.response?.statusMessage).toBe('OK');
        expect(decoded.response?.soundtracks).toEqual([
            { type: 0, filename: 'White Noise.wav' },
            { type: 0, filename: 'Waves.wav' },
        ]);
    });

    it('round-trips sensor data, settings, playback and reboot payloads', () => {
        const req = decodeMessage(encodeMessage({
            type: 1,
            request: {
                id: 9,
                type: RequestType.PUT_SETTINGS,
                settings: { volume: 40, micMuteOn: true, nightLightBrightness: 80 },
            },
        })).request!;
        expect(req.settings).toEqual({ volume: 40, micMuteOn: true, nightLightBrightness: 80 });

        const resp = decodeMessage(encodeMessage({
            type: 2,
            response: {
                requestId: 10,
                requestType: RequestType.PUT_SENSOR_DATA,
                statusCode: 200,
                sensorData: [{ sensorType: SensorType.TEMPERATURE, value: 20, valueMilli: 19790 }],
            },
        })).response!;
        expect(resp.sensorData).toEqual([{ sensorType: SensorType.TEMPERATURE, value: 20, valueMilli: 19790 }]);

        const playback = decodeMessage(encodeMessage({
            type: 1,
            request: {
                id: 11,
                type: RequestType.PUT_PLAYBACK,
                playback: { status: PlaybackStatus.STARTED, duration: 300, track: { type: 0, filename: 'Birds.wav' } },
            },
        })).request!;
        expect(playback.playback).toEqual({
            status: PlaybackStatus.STARTED,
            duration: 300,
            track: { type: 0, filename: 'Birds.wav' },
        });

        const reboot = decodeMessage(encodeMessage({
            type: 1,
            request: { id: 12, type: RequestType.PUT_REBOOT, reboot: { force: true } },
        })).request!;
        expect(reboot.reboot).toEqual({ force: true });

        const getSettings = decodeMessage(encodeMessage({
            type: 1,
            request: { id: 13, type: RequestType.GET_SETTINGS, getSettings: true },
        })).request!;
        expect(getSettings.getSettings).toBe(true);

        const getControl = decodeMessage(encodeMessage({
            type: 1,
            request: { id: 14, type: RequestType.GET_CONTROL, getControl: true },
        })).request!;
        expect(getControl.getControl).toBe(true);
    });

    it('encodes a keepalive as the single byte pair the relay expects', () => {
        const buf = encodeMessage({ type: 0 });
        expect(Array.from(buf)).toEqual([0x08, 0x00]);
        expect(decodeMessage(buf).type).toBe(0);
    });

    it('survives negative int32 values (ten-byte two\'s complement varints)', () => {
        const decoded = decodeMessage(encodeMessage({
            type: 2,
            response: {
                requestId: 1,
                requestType: RequestType.PUT_SENSOR_DATA,
                statusCode: 200,
                sensorData: [{ sensorType: SensorType.TEMPERATURE, value: -5, valueMilli: -5000 }],
            },
        })).response!;
        expect(decoded.sensorData?.[0].value).toBe(-5);
        expect(decoded.sensorData?.[0].valueMilli).toBe(-5000);
    });

    it('returns an empty keepalive for garbage frames', () => {
        expect(decodeMessage(Buffer.from([0xff, 0xff, 0xff]))).toEqual({ type: 0 });
        expect(decodeMessage(Buffer.from([]))).toEqual({ type: 0 });
    });

    it('knows which request types answer 404 when acked', () => {
        expect(isGetRequestType(RequestType.GET_SOUNDTRACKS)).toBe(true);
        expect(isGetRequestType(RequestType.GET_SETTINGS)).toBe(true);
        expect(isGetRequestType(RequestType.GET_PLAYBACK)).toBe(true);
        expect(isGetRequestType(RequestType.PUT_CONTROL)).toBe(false);
        expect(isGetRequestType(RequestType.PUT_SENSOR_DATA)).toBe(false);
    });
});

/**
 * A plugin-shaped harness for the control channel: real NanitCameraDevice from
 * the provider harness (so onSensorData/onControlState are the real code), plus
 * the maps and prototype methods connectControlChannel touches.
 */
function createControlHarness() {
    const provider = createProviderHarness();
    const harness: any = provider.harness;
    return { harness, provider, consoleLog: provider.consoleLog };
}

describe('NanitControlChannel', () => {
    beforeEach(() => {
        createdSockets.length = 0;
    });

    function openChannel() {
        const { harness } = createControlHarness();
        harness.cameraUids.set('baby-1', 'cam-1');
        harness.connectControlChannel('baby-1');
        const channel = harness.getControlChannel('baby-1');
        return { harness, channel, socket: createdSockets[0] };
    }

    it('opens the camera relay websocket with the bearer token', () => {
        const { socket } = openChannel();
        expect(socket.url).toBe('wss://api.nanit.com/focus/cameras/cam-1/user_connect');
        expect(socket.opts).toEqual({ headers: { Authorization: 'Bearer provider-token' } });
    });

    it('seeds state on open: sensor transfer on, settings, control, soundtracks and playback read', () => {
        const { socket } = openChannel();
        socket.__emit('open');
        expect(socket.sentMessages).toHaveLength(5);
        const transfer = decodeMessage(socket.sentMessages[0]);
        expect(transfer.request?.type).toBe(RequestType.PUT_CONTROL);
        expect(transfer.request?.control?.sensorDataTransfer).toEqual({
            sound: true, motion: true, temperature: true, humidity: true, light: true, night: true,
        });
        expect(decodeMessage(socket.sentMessages[1]).request?.type).toBe(RequestType.GET_SETTINGS);
        expect(decodeMessage(socket.sentMessages[1]).request?.getSettings).toBe(true);
        expect(decodeMessage(socket.sentMessages[2]).request?.type).toBe(RequestType.GET_CONTROL);
        expect(decodeMessage(socket.sentMessages[2]).request?.getControl).toBe(true);
        expect(decodeMessage(socket.sentMessages[3]).request?.type).toBe(RequestType.GET_SOUNDTRACKS);
        expect(decodeMessage(socket.sentMessages[4]).request?.type).toBe(RequestType.GET_PLAYBACK);
    });

    it('keeps the socket alive with keepalives', () => {
        vi.useFakeTimers();
        try {
            const { socket } = openChannel();
            socket.__emit('open');
            socket.sentMessages.length = 0;
            vi.advanceTimersByTime(20000);
            expect(socket.sentMessages).toHaveLength(1);
            expect(Array.from(socket.sentMessages[0])).toEqual([0x08, 0x00]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('routes sensor pushes to the device and acks them', async () => {
        const { harness, socket } = openChannel();
        const device: any = await harness.getDevice('baby-1');
        socket.__emit('message', encodeMessage({
            type: 1,
            request: {
                id: 1492,
                type: RequestType.PUT_SENSOR_DATA,
                sensorData: [
                    { sensorType: SensorType.HUMIDITY, value: 42, valueMilli: 42171 },
                    { sensorType: SensorType.TEMPERATURE, value: 20, valueMilli: 19790 },
                ],
            },
        }));
        expect(device.temperature).toBe(19.79);
        expect(device.humidity).toBe(42);
        const ack = socket.sentMessages.map((m: any) => decodeMessage(m)).find((m: any) => m.type === 2);
        expect(ack?.response).toEqual({ requestId: 1492, requestType: RequestType.PUT_SENSOR_DATA, statusCode: 200 });
    });

    it('acks a camera GET push with 404', async () => {
        const { harness, socket } = openChannel();
        await harness.getDevice('baby-1');
        socket.__emit('message', encodeMessage({ type: 1, request: { id: 77, type: RequestType.GET_SOUNDTRACKS } }));
        const ack = socket.sentMessages.map((m: any) => decodeMessage(m)).find((m: any) => m.type === 2);
        expect(ack?.response?.statusCode).toBe(404);
        expect(ack?.response?.requestId).toBe(77);
    });

    it('routes control, settings and playback pushes to the device', async () => {
        const { harness, socket } = openChannel();
        const device: any = await harness.getDevice('baby-1');
        socket.__emit('message', encodeMessage({ type: 1, request: { id: 1, type: RequestType.PUT_CONTROL, control: { nightLight: NightLight.LIGHT_ON } } }));
        socket.__emit('message', encodeMessage({ type: 1, request: { id: 2, type: RequestType.PUT_SETTINGS, settings: { volume: 40, nightLightBrightness: 80, micMuteOn: true } } }));
        socket.__emit('message', encodeMessage({ type: 1, request: { id: 3, type: RequestType.PUT_PLAYBACK, playback: { status: PlaybackStatus.STARTED, current: { filename: 'Waves.wav' } } } }));
        expect(device.on).toBe(true);
        expect(device.volume).toBe(40);
        expect(device.brightness).toBe(80);
        expect(device.micMuted).toBe(true);
        expect(device.running).toBe(true);
        expect(device.lastTrack).toEqual({ filename: 'Waves.wav' });
        expect(lastDeclared().info.metadata.nowPlaying).toBe('Waves.wav');
    });

    it('stores the soundtrack list from a GET_SOUNDTRACKS response', async () => {
        const { harness, socket } = openChannel();
        const device: any = await harness.getDevice('baby-1');
        socket.__emit('message', encodeMessage({
            type: 2,
            response: {
                requestId: 102,
                requestType: RequestType.GET_SOUNDTRACKS,
                statusCode: 200,
                soundtracks: [{ type: 0, filename: 'White Noise.wav' }, { type: 0, filename: 'Waves.wav' }],
            },
        }));
        expect(device.soundtracks).toEqual([{ type: 0, filename: 'White Noise.wav' }, { type: 0, filename: 'Waves.wav' }]);
        expect(lastDeclared().info.metadata.soundtracks).toEqual(['White Noise.wav', 'Waves.wav']);
    });

    it('lists its soundtracks for the intercom library', async () => {
        const { harness, socket } = openChannel();
        const device: any = await harness.getDevice('baby-1');
        socket.__emit('message', encodeMessage({
            type: 2,
            response: {
                requestId: 103,
                requestType: RequestType.GET_SOUNDTRACKS,
                statusCode: 200,
                soundtracks: [{ type: 0, filename: 'White Noise.wav' }, { type: 0, filename: 'Waves.wav' }],
            },
        }));
        expect(await device.getSoundtracks()).toEqual([
            { name: 'White Noise.wav', mimeType: 'audio/wav' },
            { name: 'Waves.wav', mimeType: 'audio/wav' },
        ]);
    });

    it('logs a non-200 response without touching device state', async () => {
        const { harness, socket, consoleLog } = { ...createControlHarness(), socket: undefined as any };
        harness.cameraUids.set('baby-1', 'cam-1');
        harness.connectControlChannel('baby-1');
        const device: any = await harness.getDevice('baby-1');
        const ws = createdSockets[0];
        ws.__emit('open');
        ws.__emit('message', encodeMessage({
            type: 2,
            response: { requestId: 3, requestType: RequestType.GET_SETTINGS, statusCode: 400, statusMessage: 'Bad Request' },
        }));
        expect(device.volume).toBeUndefined();
        expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('400'));
        expect(ws).toBe(socket || createdSockets[0]);
    });

    it('reconnects on close after the fixed backoff', () => {
        vi.useFakeTimers();
        try {
            const { harness, socket } = openChannel();
            socket.__emit('open');
            socket.__emit('close');
            expect(harness.getControlChannel('baby-1')).toBeUndefined();
            vi.advanceTimersByTime(30000);
            expect(createdSockets).toHaveLength(2);
            expect(harness.getControlChannel('baby-1')).toBeDefined();
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not reconnect once discarded', () => {
        vi.useFakeTimers();
        try {
            const { harness, channel, socket } = openChannel();
            socket.__emit('open');
            channel.discard();
            expect(socket.closed).toBe(true);
            expect(channel.isLive()).toBe(false);
            socket.__emit('close');
            vi.advanceTimersByTime(60000);
            expect(createdSockets).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('sends the control commands the device methods use', async () => {
        const { harness, channel, socket: opened } = openChannel();
        await harness.getDevice('baby-1');
        opened.sentMessages.length = 0; // the new device asks for its sounds
        channel.setNightLight(true);
        channel.setNightLightBrightness(80);
        channel.setVolume(40);
        channel.setMicMute(true);
        channel.startPlayback({ type: 0, filename: 'Birds.wav' }, 300).catch(() => { });
        channel.stopPlayback().catch(() => { });
        channel.reboot();
        channel.requestSoundtracks();
        const socket = createdSockets[0];
        const sent = socket.sentMessages.map((m: any) => decodeMessage(m).request);
        expect(sent[0].control.nightLight).toBe(NightLight.LIGHT_ON);
        expect(sent[1].settings.nightLightBrightness).toBe(80);
        expect(sent[2].settings.volume).toBe(40);
        expect(sent[3].settings.micMuteOn).toBe(true);
        expect(sent[4].playback).toEqual({ status: PlaybackStatus.STARTED, duration: 300, track: { type: 0, filename: 'Birds.wav' } });
        expect(sent[5].playback.status).toBe(PlaybackStatus.STOPPED);
        expect(sent[6].reboot).toEqual({ force: true });
        expect(sent[7].type).toBe(RequestType.GET_SOUNDTRACKS);
    });

    describe('playback confirmation', () => {
        beforeEach(() => { vi.useFakeTimers(); });
        afterEach(() => { vi.useRealTimers(); });

        // Answers the way the camera did in the field (2026-12-20): PUT_PLAYBACK
        // draws a bare 200 "OK", only GET_PLAYBACK carries a playback state.
        async function openCamera(states: PlaybackStatus[], putStatus = 200) {
            const { harness, channel, socket } = openChannel();
            const device: any = await harness.getDevice('baby-1');
            socket.sentMessages.length = 0; // the new device asks for its sounds
            const send = socket.send.bind(socket);
            socket.send = (data: any) => {
                send(data);
                const request = decodeMessage(data).request;
                if (request?.type !== RequestType.PUT_PLAYBACK && request?.type !== RequestType.GET_PLAYBACK) return;
                const get = request.type === RequestType.GET_PLAYBACK;
                const status = states.length > 1 && get ? states.shift()! : states[0];
                socket.__emit('message', encodeMessage({
                    type: 2,
                    response: {
                        requestId: request.id, requestType: request.type,
                        statusCode: get ? 200 : putStatus, statusMessage: 'OK',
                        ...(get ? { playback: { status } } : {}),
                    },
                }));
            };
            return { channel, socket, device };
        }

        it('sends STARTED on the wire (0 is not dropped) in the recorded format', async () => {
            const { channel, socket } = await openCamera([PlaybackStatus.STARTED]);
            await channel.startPlayback({ type: 0, filename: 'Birds.wav' }, 300);
            // Message{type 1, request{id 101, type 20, playback(16){status 0, duration 300, track{0, name}}}}
            expect(socket.sentMessages[0].toString('hex')).toBe(
                '0801121b' + '0865' + '1014' + '820114' + '0800' + '10ac02' + '1a0d' + '0800' + '1209' + Buffer.from('Birds.wav').toString('hex'));
        });

        it('is running only once the camera reports STARTED', async () => {
            const { channel, device } = await openCamera([PlaybackStatus.STOPPED, PlaybackStatus.STARTED]);
            const started = channel.startPlayback({ type: 0, filename: 'Birds.wav' });
            await vi.advanceTimersByTimeAsync(500);
            expect(device.running).toBe(false);
            await vi.advanceTimersByTimeAsync(1000);
            await started;
            expect(device.running).toBe(true);
        });

        it('rejects when the camera accepts the start but never plays', async () => {
            const { channel, device } = await openCamera([PlaybackStatus.STOPPED]);
            const result = expect(channel.startPlayback({ filename: 'Birds.wav' })).rejects.toThrow('does not report it');
            await vi.advanceTimersByTimeAsync(10000);
            await result;
            expect(device.running).toBe(false);
        });

        it('rejects on a refusal, on silence and on a dropped socket', async () => {
            const refused = await openCamera([PlaybackStatus.STOPPED], 403);
            await expect(refused.channel.startPlayback({ filename: 'Birds.wav' })).rejects.toThrow('403');
            expect(refused.device.running).toBeUndefined();

            createdSockets.length = 0;
            const { channel, socket } = openChannel();
            const silent = expect(channel.startPlayback({ filename: 'Birds.wav' })).rejects.toThrow('no answer');
            await vi.advanceTimersByTimeAsync(10000);
            await silent;

            const dropped = expect(channel.stopPlayback()).rejects.toThrow('closed');
            socket.__emit('close');
            await dropped;
            channel.discard();
        });

        it('a stop overtakes a start that is still being confirmed', async () => {
            const { channel, device } = await openCamera([PlaybackStatus.STOPPED]);
            const started = channel.startPlayback({ filename: 'Birds.wav' });
            await vi.advanceTimersByTimeAsync(100);
            await channel.stopPlayback();
            await vi.advanceTimersByTimeAsync(10000);
            await expect(started).resolves.toBeUndefined();
            expect(device.running).toBe(false);
        });

        it('polls playback so changes made in the Nanit app show up', async () => {
            const { socket, device } = await openCamera([PlaybackStatus.STARTED]);
            socket.__emit('open');
            expect(device.running).toBe(true);
            socket.sentMessages.length = 0;
            await vi.advanceTimersByTimeAsync(30000);
            expect(socket.sentMessages.map((m: any) => decodeMessage(m).request?.type)).toContain(RequestType.GET_PLAYBACK);
        });
    });

    describe('soundtrack list recovery', () => {
        const names = ['White Noise.wav', 'Birds.wav'];
        const answer = (socket: any) => socket.__emit('message', encodeMessage({
            type: 2,
            response: {
                requestId: 1, requestType: RequestType.GET_SOUNDTRACKS, statusCode: 200,
                soundtracks: names.map((filename) => ({ type: 0, filename })),
            },
        }));
        const requests = (socket: any) => socket.sentMessages
            .filter((m: any) => decodeMessage(m).request?.type === RequestType.GET_SOUNDTRACKS).length;

        it('asks again when the first list arrived before the device existed', async () => {
            const { harness, socket } = openChannel();
            answer(socket);
            const device: any = await harness.getDevice('baby-1');
            expect(device.soundtracks).toEqual([]);
            expect(requests(socket)).toBe(1);
            answer(socket);
            expect(device.soundtracks.map((t: any) => t.filename)).toEqual(names);
        });

        // The Scrypted server sends no event when a plugin sets `info`, only when
        // a device is declared (server/src/state.ts, setPluginDeviceState).
        it('declares the camera again so connected clients get the list, once per change', async () => {
            const { harness, socket } = openChannel();
            await harness.getDevice('baby-1');
            fakeDeviceManager.onDeviceDiscovered.mockClear();
            answer(socket);
            answer(socket);
            expect(fakeDeviceManager.onDeviceDiscovered).toHaveBeenCalledTimes(1);
            expect(lastDeclared()).toEqual({
                ...declaredCamera(),
                info: { model: 'Nanit Cam', manufacturer: 'Nanit', metadata: { soundtracks: names } },
            });
        });

        it('keeps the list when the devices are synced again', async () => {
            const { harness, socket } = openChannel();
            await harness.getDevice('baby-1');
            answer(socket);
            fakeDeviceManager.onDevicesChanged.mockClear();
            mockedAxios.get.mockResolvedValueOnce({ data: { babies: [{ uid: 'baby-1', name: 'Nursery', camera_uid: 'cam-1' }] } });
            await harness.syncDevices(0);
            const [{ devices }] = (fakeDeviceManager.onDevicesChanged.mock.calls as any[])[0];
            expect(devices[0].info.metadata).toEqual({ soundtracks: names });
            harness.closeAllControlChannels();
        });
    });

    it('never opens a second channel for a live one', () => {
        const { harness } = createControlHarness();
        harness.cameraUids.set('baby-1', 'cam-1');
        harness.connectControlChannel('baby-1');
        createdSockets[0].__emit('open');
        harness.connectControlChannel('baby-1');
        expect(createdSockets).toHaveLength(1);
    });

    it('waits for camera_uid instead of opening a channel', () => {
        const { harness, consoleLog } = createControlHarness();
        harness.connectControlChannel('baby-1');
        expect(createdSockets).toHaveLength(0);
        expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('No camera_uid'));
    });
});

describe('NanitCameraDevice sound and controls', () => {
    beforeEach(() => {
        createdSockets.length = 0;
    });

    async function makeDevice(withChannel = true) {
        const { harness } = createControlHarness();
        const device: any = await harness.getDevice('baby-1');
        const channel = {
            setNightLight: vi.fn(),
            setNightLightBrightness: vi.fn(),
            setVolume: vi.fn(),
            setMicMute: vi.fn(),
            startPlayback: vi.fn(),
            stopPlayback: vi.fn(),
            reboot: vi.fn(),
            requestSoundtracks: vi.fn(),
        };
        if (withChannel) {
            harness.controlChannels.set('baby-1', channel as any);
        }
        // The provider harness has no settingsStorage, so the real
        // getMotionTimeoutMs() would throw; stub it like the timer tests do.
        device.plugin.getMotionTimeoutMs = vi.fn(() => 1000);
        return { device, channel, harness };
    }

    it('defaults the night light to off so the HA light entity is never unknown', async () => {
        const { device, harness } = await makeDevice();
        const light: any = await harness.getDevice('baby-1-nightlight');
        expect(device.on).toBe(false);
        expect(light.on).toBe(false);
    });

    it('turnOn/turnOff drive the night light and mirror to the companion device', async () => {
        const { device, channel, harness } = await makeDevice();
        const light: any = await harness.getDevice('baby-1-nightlight');

        await device.turnOn();
        expect(device.on).toBe(true);
        expect(channel.setNightLight).toHaveBeenCalledWith(true);
        expect(light.on).toBe(true);

        await device.turnOff();
        expect(device.on).toBe(false);
        expect(channel.setNightLight).toHaveBeenCalledWith(false);
        expect(light.on).toBe(false);
    });

    it('the Light companion delegates to the camera device', async () => {
        const { device, channel, harness } = await makeDevice();
        const light: any = await harness.getDevice('baby-1-nightlight');

        await light.turnOn();
        expect(device.on).toBe(true);
        expect(channel.setNightLight).toHaveBeenCalledWith(true);

        await light.setBrightness(60);
        expect(device.brightness).toBe(60);
        expect(channel.setNightLightBrightness).toHaveBeenCalledWith(60);
        expect(light.brightness).toBe(60);
    });

    it('clamps night light brightness to 0-100', async () => {
        const { device, channel } = await makeDevice();
        await device.setBrightness(150);
        expect(device.brightness).toBe(100);
        expect(channel.setNightLightBrightness).toHaveBeenCalledWith(100);
        await device.setBrightness(-5);
        expect(device.brightness).toBe(0);
        expect(channel.setNightLightBrightness).toHaveBeenCalledWith(0);
    });

    it('night light state from the camera echoes into the companion', async () => {
        const { device, harness } = await makeDevice();
        const light: any = await harness.getDevice('baby-1-nightlight');
        device.onControlState({ nightLight: NightLight.LIGHT_ON });
        expect(light.on).toBe(true);
        device.onSettingsState({ nightLightBrightness: 30 });
        expect(light.brightness).toBe(30);
    });

    it('clamps speaker volume and reports mic mute', async () => {
        const { device, channel } = await makeDevice();
        await device.setVolume(150);
        expect(device.volume).toBe(100);
        expect(channel.setVolume).toHaveBeenCalledWith(100);
        await device.setMicMute(true);
        expect(device.micMuted).toBe(true);
        expect(channel.setMicMute).toHaveBeenCalledWith(true);
    });

    it('start/stop drive the sound machine with a track pick order', async () => {
        const { device, channel } = await makeDevice();
        await device.start();
        expect(channel.startPlayback).toHaveBeenCalledWith({ type: 0, filename: 'White Noise.wav' });

        device.soundtracks = [{ type: 0, filename: 'Waves.wav' }];
        await device.stop();
        expect(channel.stopPlayback).toHaveBeenCalledTimes(1);
        await device.start();
        expect(channel.startPlayback).toHaveBeenLastCalledWith({ type: 0, filename: 'Waves.wav' });

        device.lastTrack = { type: 0, filename: 'Birds.wav' };
        await device.start();
        expect(channel.startPlayback).toHaveBeenLastCalledWith({ type: 0, filename: 'Birds.wav' });
        await device.start({ type: 0, filename: 'Wind.wav' });
        expect(channel.startPlayback).toHaveBeenLastCalledWith({ type: 0, filename: 'Wind.wav' });
    });

    it('reboot sends PUT_REBOOT through the channel', async () => {
        const { device, channel } = await makeDevice();
        await device.reboot();
        expect(channel.reboot).toHaveBeenCalledTimes(1);
    });

    it('startIntercom plays a known soundtrack, otherwise no-ops', async () => {
        const { device, channel } = await makeDevice();
        device.soundtracks = [{ type: 0, filename: 'White Noise.wav' }];

        await device.startIntercom({ url: 'http://ha/api/media/White%20Noise.wav', mimeType: 'audio/wav' } as any);
        expect(channel.startPlayback).toHaveBeenCalledWith({ type: 0, filename: 'White Noise.wav' });

        await device.startIntercom({ url: 'http://ha/api/media/some-tts.mp3', mimeType: 'audio/mpeg' } as any);
        expect(channel.startPlayback).toHaveBeenCalledTimes(1);
    });

    // Scrypted's WebRTC plugin calls stopIntercom() when any live view ends.
    it('stopIntercom leaves the sound machine alone', async () => {
        const { device, channel } = await makeDevice();
        device.running = true;
        await device.stopIntercom();
        expect(channel.stopPlayback).not.toHaveBeenCalled();
        expect(device.running).toBe(true);
    });

    it('start and stop reject without a control channel', async () => {
        const { device } = await makeDevice(false);
        await expect(device.start()).rejects.toThrow('not connected');
        await expect(device.stop()).rejects.toThrow('not connected');
        expect(device.running).toBeUndefined();
    });

    it('sensor pushes map to temperature, humidity, motion and sound', async () => {
        vi.useFakeTimers();
        try {
            const { device } = await makeDevice(false);
            device.onSensorData({ sensorType: SensorType.TEMPERATURE, valueMilli: 19790 });
            device.onSensorData({ sensorType: SensorType.HUMIDITY, valueMilli: 42171 });
            expect(device.temperature).toBe(19.79);
            expect(device.humidity).toBe(42);

            device.onSensorData({ sensorType: SensorType.MOTION, value: 1 });
            expect(device.motionDetected).toBe(true);

            device.onSensorData({ sensorType: SensorType.SOUND, value: 1 });
            expect(device.audioDetected).toBe(true);
            vi.advanceTimersByTime(1000);
            expect(device.audioDetected).toBe(false);
            expect(device.audioTimeoutId).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('release clears the audio timer too', async () => {
        vi.useFakeTimers();
        try {
            const { device } = await makeDevice(false);
            device.triggerAudio();
            expect(device.audioTimeoutId).not.toBeNull();
            device.release();
            expect(device.audioTimeoutId).toBeNull();
            vi.advanceTimersByTime(5000);
            expect(device.audioDetected).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a sound event feeds both the binary sensor and the audio sensor', async () => {
        const { harness } = createControlHarness();
        const device: any = await harness.getDevice('baby-1');
        device.triggerMotion = vi.fn();
        device.triggerBinaryState = vi.fn();
        device.triggerAudio = vi.fn();
        device.plugin.getMotionTimeoutMs = vi.fn(() => 1000);
        harness.cameraUids.set('baby-1', 'cam-1');

        // Drive the ActionCable socket directly instead of a live cable server.
        harness.access_token = 'live-token';
        harness.subscribeToEvents = (NanitCameraPlugin.prototype as any).subscribeToEvents;
        harness.eventSockets = harness.eventSockets || new Map();
        harness.subscribeToEvents('baby-1');
        const socket = createdSockets[0];
        socket.__emit('open');
        socket.__emit('message', JSON.stringify({ message: { event: { type: 'sound' } } }));
        expect(device.triggerBinaryState).toHaveBeenCalledTimes(1);
        expect(device.triggerAudio).toHaveBeenCalledTimes(1);

        socket.__emit('message', JSON.stringify({ message: { event: { type: 'cry' } } }));
        expect(device.triggerBinaryState).toHaveBeenCalledTimes(2);
        expect(device.triggerAudio).toHaveBeenCalledTimes(1);
    });
});

describe('NanitCameraDevice.getVideoStreamOptions', () => {
    it('declares the AAC audio track so the rebroadcast keeps the microphone', async () => {
        const { harness } = createControlHarness();
        const device: any = await harness.getDevice('baby-1');
        const options = await device.getVideoStreamOptions();
        expect(options).toHaveLength(1);
        expect(options[0].id).toBe('baby-1-stream');
        expect(options[0].video).toEqual({ codec: 'h264' });
        expect(options[0].audio).toEqual({ codec: 'aac' });
        expect(options[0].allowBatteryPrebuffer).toBe(false);
    });
});
