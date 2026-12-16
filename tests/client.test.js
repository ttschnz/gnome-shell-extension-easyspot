// SPDX-License-Identifier: GPL-3.0-or-later
//
// Integration tests of the BlueZ client and the CLI against tests/mock-bluez.js
// on the session bus. Run inside a private bus:
//
//   dbus-run-session -- gjs -m tests/client.test.js

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {HotspotController, State, networkLabel, parseNetworkValue} from '../src/lib/easyspot.js';

const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const MOCK = GLib.build_filenamev([HERE, 'mock-bluez.js']);
const CLI = GLib.build_filenamev([HERE, '..', 'cli', 'easyspot.js']);
const IDENTITY_ADDRESS = 'AA:BB:CC:DD:EE:01';

Gio._promisify(Gio.DBusConnection.prototype, 'call');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const bus = Gio.DBus.session;

function assert(condition, message) {
    if (!condition)
        throw new Error(`assertion failed: ${message}`);
}

function assertEqual(actual, expected, what) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e)
        throw new Error(`${what}: expected ${e}, got ${a}`);
}

async function assertRejects(promise, message) {
    try {
        await promise;
    } catch (e) {
        assertEqual(e.message, message, 'error message');
        return;
    }
    throw new Error(`expected failure "${message}"`);
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function waitUntil(predicate, what, timeoutMs = 3000) {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!predicate()) {
        if (GLib.get_monotonic_time() > deadline)
            throw new Error(`timed out waiting for ${what}`);
        await sleep(20);
    }
}

function waitForName(present) {
    return new Promise(resolve => {
        const id = Gio.bus_watch_name_on_connection(bus, 'org.bluez',
            Gio.BusNameWatcherFlags.NONE,
            () => present && done(),
            () => !present && done());
        function done() {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                Gio.bus_unwatch_name(id);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        }
    });
}

async function mockCall(method, params = null, replyType = null) {
    const reply = await bus.call('org.bluez', '/org/easyspot/Mock', 'org.easyspot.Mock1',
        method, params, replyType ? new GLib.VariantType(replyType) : null,
        Gio.DBusCallFlags.NONE, -1, null);
    return reply.deepUnpack();
}

const mockCalls = async () => (await mockCall('Calls', null, '(as)'))[0];
const mockStatus = async () => JSON.parse((await mockCall('Status', null, '(s)'))[0]);

async function waitForPhone(predicate, what, timeoutMs = 3000) {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    // eslint-disable-next-line no-await-in-loop
    while (!predicate(await mockStatus())) {
        if (GLib.get_monotonic_time() > deadline)
            throw new Error(`timed out waiting for ${what}`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(50);
    }
}

async function withMock(env, test) {
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_SILENCE});
    launcher.setenv('EASYSPOT_MOCK_BUS', 'session', true);
    for (const [name, value] of Object.entries(env))
        launcher.setenv(`EASYSPOT_MOCK_${name}`, value, true);
    const appeared = waitForName(true);
    const mock = launcher.spawnv(['gjs', '-m', MOCK]);
    await appeared;
    const controllers = [];
    const controller = (props = {}) => {
        const c = new HotspotController({connection: bus, linger: 30, ...props});
        c._discoveryTimeout = 1500;
        c._pairingHintDelay = 300;
        controllers.push(c);
        return c;
    };
    try {
        await test(controller);
    } finally {
        controllers.forEach(c => c.destroy());
        const vanished = waitForName(false);
        mock.force_exit();
        await mock.wait_async(null);
        await vanished;
    }
}

async function cli(...args) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    });
    launcher.setenv('EASYSPOT_BUS', 'session', true);
    const proc = launcher.spawnv(['gjs', '-m', CLI, ...args]);
    const [stdout, stderr] = await proc.communicate_utf8_async(null, null);
    return {status: proc.get_exit_status(), stdout: stdout.trim(), stderr: stderr.trim()};
}

const tests = {
    async 'finds the phone, pairs and turns the hotspot on'() {
        await withMock({REQUIRE_PAIRING: '1'}, async controller => {
            const c = controller();
            await c.start();
            assert(c.available, 'adapter available');
            assertEqual(c.state, State.UNKNOWN, 'initial state');

            const statuses = [];
            c.connect('notify::status', () => statuses.push(c.status));
            await c.setHotspot(true);

            assertEqual(c.state, State.ON, 'state');
            assertEqual(c.phone, 'Pixel 6a', 'phone name');
            assertEqual(c.status, '', 'status');
            assert(!c.busy, 'not busy');
            // The paired phone's identity address is remembered, not the random one.
            assertEqual(c.address, IDENTITY_ADDRESS, 'remembered address');
            assert(statuses.includes('Accept the pairing request on your phone'),
                `pairing prompt shown (${statuses})`);
            assertEqual(await mockCalls(), [
                'SetDiscoveryFilter:Transport,UUIDs',
                'StartDiscovery',
                'PhoneFound',
                'StopDiscovery',
                'SetDiscoveryFilter:',
                'SetDiscoveryFilter:Transport,UUIDs',
                'StartDiscovery',
                'Device1.Connect',
                'StopDiscovery',
                'SetDiscoveryFilter:',
                'WriteValue:1',
                'Device1.Pair',
                'Trusted:true',
                'WriteValue:1',
                'StartNotify',
            ], 'BlueZ calls');
            const phone = await mockStatus();
            assert(phone.hotspot && phone.paired && phone.trusted, 'phone side state');
        });
    },

    async 'follows changes made on the phone'() {
        await withMock({PAIRED: '1', HOTSPOT: '1'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS});
            await c.start();
            await c.refresh();
            assertEqual(c.state, State.ON, 'state after refresh');
            await mockCall('SetHotspot', new GLib.Variant('(b)', [false]));
            await waitUntil(() => c.state === State.OFF, 'notification');
        });
    },

    async 'connects to a paired phone over the LE bearer while discovering'() {
        // Some controllers only connect to a bonded phone with private
        // addresses while a discovery runs.
        await withMock({PAIRED: '1', LE_BEARER: '1', PASSIVE_CONNECT_FAILS: '1'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS});
            await c.start();
            await c.refresh();
            assertEqual(c.state, State.OFF, 'state');
            await c.release();
            const calls = await mockCalls();
            assertEqual(calls, [
                'SetDiscoveryFilter:Transport,UUIDs',
                'StartDiscovery',
                'LE1.Connect',
                'StopDiscovery',
                'SetDiscoveryFilter:',
                'ReadValue',
                'StartNotify',
                'StopNotify',
                'LE1.Disconnect',
            ], 'BlueZ calls');
        });
    },

    async 'uses LE when the phone is also connected over classic Bluetooth'() {
        await withMock({
            CLASSIC: '1', LE_BEARER: '1', REQUIRE_PAIRING: '1', PASSIVE_CONNECT_FAILS: '1',
        }, async controller => {
            // As on a laptop the phone connects to for audio: its classic entry
            // is paired and connected, lists the service (SDP), and is the
            // remembered phone, while BlueZ has no LE keys for it.
            const c = controller({address: IDENTITY_ADDRESS});
            await c.start();
            assertEqual(c.phones, [], 'the classic-only entry is not offered');

            await c.setHotspot(true);
            assertEqual(c.state, State.ON, 'state');
            assertEqual(c.address, IDENTITY_ADDRESS, 'remembered address');
            assertEqual(await mockCalls(), [
                'SetDiscoveryFilter:Transport,UUIDs',
                'StartDiscovery',
                'PhoneFound',
                'StopDiscovery',
                'SetDiscoveryFilter:',
                'SetDiscoveryFilter:Transport,UUIDs',
                'StartDiscovery',
                'LE1.Connect',
                'StopDiscovery',
                'SetDiscoveryFilter:',
                'WriteValue:1',
                'Device1.Pair',
                'ClassicGetsLE1',
                'Trusted:true',
                'WriteValue:1',
                'StartNotify',
            ], 'BlueZ calls');
            let phone = await mockStatus();
            assert(phone.hotspot && phone.paired && phone.classic && phone.classicObject,
                `paired over LE, classic entry left as is (${JSON.stringify(phone)})`);
            // Both entries now have the identity address and an LE bearer.
            assertEqual(c.phones.map(p => [p.path, p.paired]), [[phone.path, true]],
                'listed once, as the paired LE entry');

            // Only the LE link drops; Device1.Connected stays true for the
            // classic one, so the next operation has to reconnect over LE.
            await c.release();
            phone = await mockStatus();
            assert(!phone.connected && phone.classic, 'classic link left');
            await c.refresh();
            assertEqual(c.state, State.ON, 'state after refresh');
            assertEqual((await mockCalls()).slice(-9), [
                'StopNotify',
                'LE1.Disconnect',
                'SetDiscoveryFilter:Transport,UUIDs',
                'StartDiscovery',
                'LE1.Connect',
                'StopDiscovery',
                'SetDiscoveryFilter:',
                'ReadValue',
                'StartNotify',
            ], 'reconnected over LE, not the classic entry');
        });
    },

    async 'asks to accept the pairing BlueZ starts inside a write'() {
        await withMock({IMPLICIT_PAIRING: '1'}, async controller => {
            const c = controller();
            await c.start();
            const statuses = [];
            c.connect('notify::status', () => statuses.push(c.status));
            await c.setHotspot(true);
            assertEqual(c.state, State.ON, 'state');
            assert(statuses.includes('Accept the pairing request on your phone'),
                `pairing prompt shown (${statuses})`);
            assertEqual(c.status, '', 'status cleared');
            const calls = await mockCalls();
            assert(calls.includes('ImplicitPairing') && !calls.includes('Device1.Pair'),
                `BlueZ paired by itself (${calls})`);
            await waitUntil(() => c.address === IDENTITY_ADDRESS, 'remembered address');
        });
    },

    async 'reports a pairing request nobody accepts'() {
        await withMock({IMPLICIT_PAIRING: '1', PAIRING_IGNORED: '1'}, async controller => {
            const c = controller();
            c._ioTimeout = 1500;
            await c.start();
            await assertRejects(c.refresh(),
                'No answer from the phone. Accept its pairing request and try again');
            assert(!c.busy, 'not busy');
        });
    },

    async 'disconnects after the linger time'() {
        await withMock({PAIRED: '1'}, async controller => {
            const c = controller({linger: 1});
            await c.start();
            await c.setHotspot(true);
            assert((await mockStatus()).connected, 'connected after the write');
            const deadline = GLib.get_monotonic_time() + 3000 * 1000;
            while ((await mockStatus()).connected && GLib.get_monotonic_time() < deadline)
                await sleep(100);
            const phone = await mockStatus();
            assert(!phone.connected, 'disconnected after linger');
            assert(phone.hotspot, 'hotspot stays on');
            assertEqual(c.state, State.ON, 'last known state kept');
            assert((await mockCalls()).includes('Device1.Disconnect'), 'Device1.Disconnect');
            // An app without the network characteristic: nothing to show.
            assertEqual([c.signalLevel, c.networkType], [-1, ''], 'no network');
        });
    },

    async 'shows the phone\'s network while the hotspot is on'() {
        await withMock({PAIRED: '1', NETWORK: '1'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS, linger: 1});
            await c.start();
            await c.refresh();
            assertEqual([c.state, c.signalLevel, c.networkType], [State.OFF, -1, ''],
                'nothing while the hotspot is off');
            assert(!(await mockCalls()).includes('Network.ReadValue'), 'network not read');

            await c.setHotspot(true);
            assertEqual([c.signalLevel, c.networkType], [3, '5G'], 'network');
            // Already subscribed to the hotspot state by the refresh
            assertEqual((await mockCalls()).slice(-3), [
                'WriteValue:1', 'Network.ReadValue', 'Network.StartNotify',
            ], 'BlueZ calls');
            // The link outlives the linger time to follow the network.
            await sleep(2000);
            assert((await mockStatus()).networkNotifying, 'link kept');

            await mockCall('SetNetwork', new GLib.Variant('(yyy)', [2, 13, 1]));
            await waitUntil(() => c.signalLevel === 2 && c.networkType === 'LTE+',
                'change of network');

            await c.setHotspot(false);
            assertEqual([c.signalLevel, c.networkType], [-1, ''], 'cleared when off');
            await waitForPhone(phone => !phone.connected && !phone.networkNotifying,
                'released after the linger time');
        });
    },

    async 'follows the network when the hotspot is switched on the phone'() {
        await withMock({PAIRED: '1', NETWORK: '1'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS});
            await c.start();
            await c.refresh();
            await mockCall('SetHotspot', new GLib.Variant('(b)', [true]));
            await waitUntil(() => c.state === State.ON && c.networkType === '5G', 'network shown');
            await mockCall('SetHotspot', new GLib.Variant('(b)', [false]));
            await waitUntil(() => c.state === State.OFF && c.signalLevel === -1, 'network hidden');
            await waitForPhone(phone => !phone.networkNotifying, 'unsubscribed');
            assertEqual(c.status, '', 'no status');
        });
    },

    async 'connects again to show the network after the link dropped'() {
        await withMock({PAIRED: '1', NETWORK: '1'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS, linger: 1});
            c._reconnectDelays = [200, 200];
            await c.start();
            await c.setHotspot(true);
            assertEqual(c.networkType, '5G', 'network');
            const statuses = [];
            c.connect('notify::status', () => statuses.push(c.status));
            await mockCall('DropLink');
            await waitUntil(() => c.signalLevel === -1, 'network hidden while the link is down');
            await waitUntil(() => c.signalLevel === 3, 'network back', 5000);
            const phone = await mockStatus();
            assert(phone.connected && phone.networkNotifying, `following again (${JSON.stringify(phone)})`);
            assertEqual([c.status, c.busy], ['', false], 'in the background');
        });
    },

    async 'gives up reconnecting quietly'() {
        await withMock({PAIRED: '1', NETWORK: '1'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS, linger: 1});
            c._reconnectDelays = [100, 100];
            await c.start();
            await c.setHotspot(true);
            await mockCall('SetOption', new GLib.Variant('(sb)', ['reachable', false]));
            await mockCall('DropLink');
            await sleep(2500);
            const calls = await mockCalls();
            const tries = calls.slice(calls.indexOf('Mock.DropLink'))
                .filter(call => call === 'ConnectTimeout').length;
            assertEqual(tries, 2, 'connection attempts');
            assertEqual([c.status, c.state, c.signalLevel], ['', State.ON, -1],
                'no error shown, last known state kept');
        });
    },

    'network labels as on an Android phone'() {
        const labels = [[13, 3], [20, 0], [20, 5], [13, 0], [13, 1], [15, 0], [2, 0], [3, 0],
            [18, 0], [0, 3]].map(([type, override]) => networkLabel(type, override));
        assertEqual(labels, ['5G', '5G', '5G+', 'LTE', 'LTE+', 'H+', 'E', '3G', '', ''], 'labels');
        assertEqual(parseNetworkValue([1, 3, 13, 3]), {level: 3, type: 13, override: 3}, 'v1');
        assertEqual(parseNetworkValue([2, 9, 20, 0, 7]), {level: 4, type: 20, override: 0},
            'later version: known fields, level clamped');
        assertEqual([parseNetworkValue([1, 3]), parseNetworkValue([0, 1, 1, 1])], [null, null],
            'not a network value');
    },

    async 'works without pairing when the app does not require it'() {
        await withMock({REQUIRE_PAIRING: '0'}, async controller => {
            const c = controller();
            await c.start();
            await c.setHotspot(true);
            assertEqual(c.state, State.ON, 'state');
            assert(!(await mockCalls()).includes('Device1.Pair'), 'no pairing');
            // An unpaired phone rotates its address: nothing to remember.
            assertEqual(c.address, '', 'no remembered address');
        });
    },

    async 'reports a phone that is out of reach'() {
        await withMock({PAIRED: '1', REACHABLE: '0'}, async controller => {
            const c = controller({address: IDENTITY_ADDRESS});
            await c.start();
            await assertRejects(c.refresh(), 'Phone not reachable');
            assertEqual(c.status, 'Phone not reachable', 'status');
            assertEqual(c.state, State.UNKNOWN, 'state');
            assert(!c.busy, 'not busy');
        });
    },

    async 'reports when no phone runs EasySpot'() {
        await withMock({REACHABLE: '0'}, async controller => {
            const c = controller();
            await c.start();
            await assertRejects(c.setHotspot(true), 'No phone with EasySpot found');
        });
    },

    async 'reports a failed pairing'() {
        await withMock({PAIR_FAILS: '1'}, async controller => {
            const c = controller();
            await c.start();
            await assertRejects(c.setHotspot(true), 'Pairing failed');
            assert(!(await mockStatus()).hotspot, 'hotspot unchanged');
        });
    },

    async 'follows the adapter power state'() {
        await withMock({POWERED: '0'}, async controller => {
            const c = controller();
            await c.start();
            assert(c.present && !c.available, 'adapter present but off');
            await assertRejects(c.setHotspot(true), 'Bluetooth is off');
            await mockCall('SetOption', new GLib.Variant('(sb)', ['powered', true]));
            await waitUntil(() => c.available, 'adapter powered');
        });
    },

    async 'handles BlueZ not running'() {
        const c = new HotspotController({connection: bus});
        try {
            await c.start();
            assert(!c.present && !c.available, 'nothing available');
            await assertRejects(c.setHotspot(true), 'Bluetooth unavailable');
        } finally {
            c.destroy();
        }
    },

    async 'command line: on, status, off'() {
        await withMock({REQUIRE_PAIRING: '1'}, async () => {
            let result = await cli('on');
            assertEqual(result.status, 0, `exit status (${result.stderr})`);
            assertEqual(result.stdout, 'Hotspot of Pixel 6a is on', 'output');
            assert(result.stderr.includes('Accept the pairing request on your phone'),
                'pairing prompt on stderr');

            result = await cli('status');
            assertEqual([result.status, result.stdout], [0, 'on'], 'status output');

            result = await cli('--quiet', 'off');
            assertEqual([result.status, result.stderr], [0, ''], 'quiet off');
            assert(!(await mockStatus()).hotspot, 'hotspot off');
            assert(!(await mockStatus()).connected, 'link released on exit');
        });
    },

    async 'command line: network'() {
        await withMock({PAIRED: '1', NETWORK: '1'}, async () => {
            const result = await cli('--device', IDENTITY_ADDRESS, '--quiet', 'network');
            assertEqual([result.status, result.stdout, result.stderr], [0, '5G 3/4', ''], 'output');
            assert(!(await mockStatus()).connected, 'link released on exit');
        });
        await withMock({PAIRED: '1'}, async () => {
            const result = await cli('--device', IDENTITY_ADDRESS, '--quiet', 'network');
            assertEqual([result.status, result.stderr], [1,
                'easyspot: The phone does not report its network: update EasySpot on it'],
            'older app');
        });
    },

    async 'command line: errors and usage'() {
        let result = await cli('status');
        assertEqual([result.status, result.stderr], [1, 'easyspot: Bluetooth unavailable'],
            'without BlueZ');
        result = await cli('bogus');
        assertEqual(result.status, 2, 'usage exit status');
        assert(result.stderr.startsWith('Usage: easyspot'), 'usage text');
    },
};

const only = GLib.getenv('EASYSPOT_TEST');
let failures = 0;
let index = 0;
for (const [name, test] of Object.entries(tests)) {
    if (only && !name.includes(only))
        continue;
    index++;
    try {
        // eslint-disable-next-line no-await-in-loop
        await test();
        print(`ok ${index} - ${name}`);
    } catch (e) {
        failures++;
        print(`not ok ${index} - ${name}\n  ${e.message}`);
        if (GLib.getenv('EASYSPOT_TEST_VERBOSE'))
            printerr(e.stack);
    }
}
print(`1..${index}`);
System.exit(failures ? 1 : 0);
