// SPDX-License-Identifier: GPL-3.0-or-later
//
// A fake BlueZ for tests: one adapter and one phone running EasySpot, exported
// through an ObjectManager like bluetoothd does. Behaviour follows BlueZ 5.86:
// GATT objects appear when services are resolved, reads and writes fail with
// "org.bluez.Error.NotPermitted: Not paired" when the app requires an
// encrypted link, and pairing replaces the phone's random address by its
// identity address.
//
// With EASYSPOT_MOCK_CLASSIC=1 the phone is also paired and connected over
// classic Bluetooth (BR/EDR), as for phone audio, and BlueZ has no LE keys for
// it: a second device object with the identity address lists the EasySpot
// service (Android publishes it in SDP) but never gets GATT objects, and the
// LE advertisements come from the random address. Pairing over LE gives the
// LE device the identity address but, as BlueZ 5.87 does, does not merge the
// two: the classic object stays with its link and gets an LE bearer of its
// own that is neither paired nor connected.
//
// With EASYSPOT_MOCK_PASSIVE_CONNECT_FAILS=1, connecting to the paired phone
// only works while a discovery runs, as with a MediaTek MT7922 controller on
// Linux 6.18: the passive scan never resolves the phone's private address.
//
// With EASYSPOT_MOCK_NETWORK=1 the app is a version that reports the phone's
// mobile network in a second characteristic (5G, 3 of 4 bars, at first); it
// follows the network only while a client subscribes, as the app does. Without
// it, the app is an older version that only has the hotspot characteristic.
//
// With EASYSPOT_MOCK_IMPLICIT_PAIRING=1, a read or write that needs pairing
// does not fail with "Not paired": BlueZ pairs on its own and the call waits,
// as with BlueZ 5.87 and Android, until the user accepts on the phone (after
// a second) or, with EASYSPOT_MOCK_PAIRING_IGNORED=1, never.
//
//   gjs -m tests/mock-bluez.js
//
// Environment (1/0): EASYSPOT_MOCK_BUS=session|system, EASYSPOT_MOCK_PAIRED,
// EASYSPOT_MOCK_REQUIRE_PAIRING, EASYSPOT_MOCK_LE_BEARER (bearer interfaces,
// BlueZ Experimental), EASYSPOT_MOCK_REACHABLE, EASYSPOT_MOCK_PAIR_FAILS,
// EASYSPOT_MOCK_POWERED, EASYSPOT_MOCK_HOTSPOT, EASYSPOT_MOCK_CLASSIC,
// EASYSPOT_MOCK_IMPLICIT_PAIRING, EASYSPOT_MOCK_PAIRING_IGNORED,
// EASYSPOT_MOCK_PASSIVE_CONNECT_FAILS, EASYSPOT_MOCK_NETWORK.
//
// Test control on /org/easyspot/Mock (org.easyspot.Mock1): SetHotspot(b) changes
// the state on the "phone" side, SetNetwork(yyy) its signal level, network type
// and override network type, DropLink() ends the LE link from the phone side,
// SetOption(s, b) changes an option, Calls() lists the BlueZ calls received,
// Status() returns the phone state as JSON.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SERVICE_UUID = '7baad717-1551-45e1-b852-78d20c7211ec';
const CHARACTERISTIC_UUID = '47436878-5308-40f9-9c29-82c2cb87f595';
const NETWORK_CHARACTERISTIC_UUID = 'd14b185a-14ad-4470-a3b9-76b2ac5a9822';
const ADAPTER_PATH = '/org/bluez/hci0';
const RANDOM_ADDRESS = '5A:11:22:33:44:55';
const IDENTITY_ADDRESS = 'AA:BB:CC:DD:EE:01';
const PHONE_NAME = 'Pixel 6a';
// What a phone lists over SDP: EasySpot, A2DP source, HFP audio gateway
const CLASSIC_UUIDS = [SERVICE_UUID, '0000110a-0000-1000-8000-00805f9b34fb',
    '0000111f-0000-1000-8000-00805f9b34fb'];

const flag = (name, fallback) => {
    const value = GLib.getenv(`EASYSPOT_MOCK_${name}`);
    return value === null ? fallback : value === '1';
};

const options = {
    paired: flag('PAIRED', false),
    requirePairing: flag('REQUIRE_PAIRING', true),
    leBearer: flag('LE_BEARER', false),
    reachable: flag('REACHABLE', true),
    pairFails: flag('PAIR_FAILS', false),
    powered: flag('POWERED', true),
    classic: flag('CLASSIC', false),
    implicitPairing: flag('IMPLICIT_PAIRING', false),
    pairingIgnored: flag('PAIRING_IGNORED', false),
    passiveConnectFails: flag('PASSIVE_CONNECT_FAILS', false),
    network: flag('NETWORK', false),
};

const phone = {
    exported: false,
    path: null,
    address: options.paired ? IDENTITY_ADDRESS : RANDOM_ADDRESS,
    paired: options.paired,
    trusted: options.paired,
    connected: false,
    resolved: false,
    named: options.paired,
    hotspot: flag('HOTSPOT', false),
    object: null,
    // D-Bus clients subscribed to notifications (BlueZ tracks them per client)
    subscribers: new Set(),
    get notifying() {
        return this.subscribers.size > 0;
    },
    // Mobile network: signal level, Android network type (13 LTE) and
    // override network type (3: 5G on top of LTE)
    network: [3, 13, 3],
    networkSubscribers: new Set(),
};

// The phone's classic-only device object (EASYSPOT_MOCK_CLASSIC)
const classic = {
    exported: false,
    path: `${ADAPTER_PATH}/dev_${IDENTITY_ADDRESS.replaceAll(':', '_')}`,
    connected: true,
    object: null,
};

const calls = [];
let discovering = false;

function log(call) {
    calls.push(call);
    print(`mock-bluez: ${call}`);
}

function later(ms, callback) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        callback();
        return GLib.SOURCE_REMOVE;
    });
}

function changed(impl, name, signature, value) {
    impl.skeleton?.emit_property_changed(name, new GLib.Variant(signature, value));
}

const iface = (name, body) => `<node><interface name="${name}">${body}</interface></node>`;
const prop = (name, type, access = 'read') =>
    `<property name="${name}" type="${type}" access="${access}"/>`;

const ADAPTER_XML = iface('org.bluez.Adapter1', `
    <method name="StartDiscovery"/>
    <method name="StopDiscovery"/>
    <method name="SetDiscoveryFilter"><arg name="filter" type="a{sv}" direction="in"/></method>
    <method name="RemoveDevice"><arg name="device" type="o" direction="in"/></method>
    ${prop('Address', 's')}${prop('AddressType', 's')}${prop('Name', 's')}
    ${prop('Alias', 's', 'readwrite')}${prop('Powered', 'b', 'readwrite')}
    ${prop('Discoverable', 'b', 'readwrite')}${prop('Pairable', 'b', 'readwrite')}
    ${prop('Discovering', 'b')}${prop('UUIDs', 'as')}`);

const deviceXml = withRssi => iface('org.bluez.Device1', `
    <method name="Connect"/>
    <method name="Disconnect"/>
    <method name="Pair"/>
    <method name="CancelPairing"/>
    ${prop('Address', 's')}${prop('AddressType', 's')}${prop('Name', 's')}
    ${prop('Alias', 's', 'readwrite')}${prop('Icon', 's')}${prop('Paired', 'b')}
    ${prop('Bonded', 'b')}${prop('Trusted', 'b', 'readwrite')}
    ${prop('Blocked', 'b', 'readwrite')}${prop('Connected', 'b')}
    ${prop('ServicesResolved', 'b')}${prop('UUIDs', 'as')}
    ${withRssi ? prop('RSSI', 'n') : ''}
    ${prop('Adapter', 'o')}${prop('LegacyPairing', 'b')}`);
const DEVICE_XML = deviceXml(true);
// Not discovering: BlueZ has no RSSI for it
const CLASSIC_DEVICE_XML = deviceXml(false);

const LE_BEARER_XML = iface('org.bluez.Bearer.LE1', `
    <method name="Connect"/>
    <method name="Disconnect"/>
    ${prop('Adapter', 'o')}${prop('Paired', 'b')}${prop('Bonded', 'b')}
    ${prop('Connected', 'b')}`);

const BREDR_BEARER_XML = iface('org.bluez.Bearer.BREDR1', `
    <method name="Connect"/>
    <method name="Disconnect"/>
    ${prop('Adapter', 'o')}${prop('Paired', 'b')}${prop('Bonded', 'b')}
    ${prop('Connected', 'b')}`);

const SERVICE_XML = iface('org.bluez.GattService1', `
    ${prop('UUID', 's')}${prop('Primary', 'b')}${prop('Device', 'o')}`);

const CHARACTERISTIC_XML = iface('org.bluez.GattCharacteristic1', `
    <method name="ReadValue">
      <arg name="options" type="a{sv}" direction="in"/>
      <arg name="value" type="ay" direction="out"/>
    </method>
    <method name="WriteValue">
      <arg name="value" type="ay" direction="in"/>
      <arg name="options" type="a{sv}" direction="in"/>
    </method>
    <method name="StartNotify"/>
    <method name="StopNotify"/>
    ${prop('UUID', 's')}${prop('Service', 'o')}${prop('Value', 'ay')}
    ${prop('Notifying', 'b')}${prop('Flags', 'as')}`);

const CONTROL_XML = iface('org.easyspot.Mock1', `
    <method name="SetHotspot"><arg name="enabled" type="b" direction="in"/></method>
    <method name="SetNetwork">
      <arg name="level" type="y" direction="in"/>
      <arg name="type" type="y" direction="in"/>
      <arg name="override" type="y" direction="in"/>
    </method>
    <method name="DropLink"/>
    <method name="SetOption">
      <arg name="name" type="s" direction="in"/>
      <arg name="value" type="b" direction="in"/>
    </method>
    <method name="Calls"><arg name="calls" type="as" direction="out"/></method>
    <method name="Status"><arg name="status" type="s" direction="out"/></method>`);

const manager = Gio.DBusObjectManagerServer.new('/');

function exportObject(path, interfaces) {
    const object = Gio.DBusObjectSkeleton.new(path);
    for (const [xml, impl] of interfaces) {
        impl.skeleton = Gio.DBusExportedObject.wrapJSObject(xml, impl);
        object.add_interface(impl.skeleton);
    }
    manager.export(object);
    return object;
}

const servicePath = () => `${phone.path}/service0010`;
const charPath = () => `${servicePath()}/char0011`;
const networkCharPath = () => `${servicePath()}/char0014`;

const adapter = {
    Address: '00:1A:7D:DA:71:13',
    AddressType: 'public',
    Name: 'mock',
    Alias: 'mock',
    Discoverable: false,
    Pairable: true,
    UUIDs: [],
    get Powered() {
        return options.powered;
    },
    set Powered(value) {
        setPowered(value);
    },
    get Discovering() {
        return discovering;
    },
    StartDiscoveryAsync(params, invocation) {
        log('StartDiscovery');
        if (!options.powered) {
            invocation.return_dbus_error('org.bluez.Error.NotReady', 'Resource Not Ready');
            return;
        }
        discovering = true;
        changed(adapter, 'Discovering', 'b', true);
        if (options.reachable && !phone.exported)
            later(300, () => {
                if (discovering && !phone.exported) {
                    exportPhone();
                    log('PhoneFound');
                }
            });
        invocation.return_value(null);
    },
    StopDiscoveryAsync(params, invocation) {
        log('StopDiscovery');
        discovering = false;
        changed(adapter, 'Discovering', 'b', false);
        invocation.return_value(null);
    },
    SetDiscoveryFilterAsync([filter], invocation) {
        log(`SetDiscoveryFilter:${Object.keys(filter).sort().join(',')}`);
        invocation.return_value(null);
    },
    RemoveDeviceAsync([path], invocation) {
        log('RemoveDevice');
        if (phone.exported && path === phone.path) {
            disconnectPhone();
            manager.unexport(phone.path);
            phone.exported = false;
        }
        invocation.return_value(null);
    },
};

function setPowered(value) {
    log(`Powered:${value}`);
    options.powered = value;
    if (!value)
        disconnectPhone();
    changed(adapter, 'Powered', 'b', value);
}

const device = {
    Icon: 'phone',
    Blocked: false,
    LegacyPairing: false,
    get Address() {
        return phone.address;
    },
    get AddressType() {
        return phone.address === IDENTITY_ADDRESS ? 'public' : 'random';
    },
    get Name() {
        return phone.named ? PHONE_NAME : '';
    },
    get Alias() {
        return phone.named ? PHONE_NAME : phone.address.replaceAll(':', '-');
    },
    set Alias(value) {},
    get Paired() {
        return phone.paired;
    },
    get Bonded() {
        return phone.paired;
    },
    get Trusted() {
        return phone.trusted;
    },
    set Trusted(value) {
        log(`Trusted:${value}`);
        phone.trusted = value;
        changed(device, 'Trusted', 'b', value);
    },
    get Connected() {
        return phone.connected;
    },
    get ServicesResolved() {
        return phone.resolved;
    },
    get UUIDs() {
        const uuids = [SERVICE_UUID];
        if (phone.resolved || phone.paired)
            uuids.push('00001800-0000-1000-8000-00805f9b34fb', '00001801-0000-1000-8000-00805f9b34fb');
        return uuids;
    },
    RSSI: -58,
    Adapter: ADAPTER_PATH,
    ConnectAsync(params, invocation) {
        log('Device1.Connect');
        connectPhone(invocation);
    },
    DisconnectAsync(params, invocation) {
        log('Device1.Disconnect');
        disconnectPhone();
        invocation.return_value(null);
    },
    PairAsync(params, invocation) {
        log('Device1.Pair');
        if (phone.paired) {
            invocation.return_dbus_error('org.bluez.Error.AlreadyExists', 'Already Exists');
            return;
        }
        later(300, () => {
            if (options.pairFails) {
                invocation.return_dbus_error('org.bluez.Error.AuthenticationFailed',
                    'Authentication Failed');
                return;
            }
            completePairing();
            invocation.return_value(null);
        });
    },
    CancelPairingAsync(params, invocation) {
        invocation.return_value(null);
    },
};

const leBearer = {
    Adapter: ADAPTER_PATH,
    get Paired() {
        return phone.paired;
    },
    get Bonded() {
        return phone.paired;
    },
    get Connected() {
        return phone.connected;
    },
    ConnectAsync(params, invocation) {
        log('LE1.Connect');
        connectPhone(invocation);
    },
    DisconnectAsync(params, invocation) {
        log('LE1.Disconnect');
        disconnectPhone();
        invocation.return_value(null);
    },
};

function completePairing() {
    phone.paired = true;
    phone.named = true;
    // Pairing reveals the identity address behind the random one.
    phone.address = IDENTITY_ADDRESS;
    changed(device, 'Address', 's', phone.address);
    changed(device, 'AddressType', 's', 'public');
    changed(device, 'Paired', 'b', true);
    changed(device, 'Bonded', 'b', true);
    changed(device, 'Alias', 's', PHONE_NAME);
    changed(leBearer, 'Paired', 'b', true);
    if (classic.exported)
        addLeBearerToClassic();
}

const classicDevice = {
    Address: IDENTITY_ADDRESS,
    AddressType: 'public',
    Name: PHONE_NAME,
    Alias: PHONE_NAME,
    Icon: 'phone',
    Paired: true,
    Bonded: true,
    Trusted: true,
    Blocked: false,
    LegacyPairing: false,
    UUIDs: CLASSIC_UUIDS,
    Adapter: ADAPTER_PATH,
    get Connected() {
        return classic.connected;
    },
    // SDP is done: the classic services are known, there is no GATT here.
    get ServicesResolved() {
        return classic.connected;
    },
    ConnectAsync(params, invocation) {
        log('Classic.Connect');
        connectClassic(invocation);
    },
    DisconnectAsync(params, invocation) {
        log('Classic.Disconnect');
        setClassicConnected(false);
        invocation.return_value(null);
    },
    PairAsync(params, invocation) {
        log('Classic.Pair');
        invocation.return_dbus_error('org.bluez.Error.AlreadyExists', 'Already Exists');
    },
    CancelPairingAsync(params, invocation) {
        invocation.return_value(null);
    },
};

const bredrBearer = {
    Adapter: ADAPTER_PATH,
    Paired: true,
    Bonded: true,
    get Connected() {
        return classic.connected;
    },
    ConnectAsync(params, invocation) {
        log('BREDR1.Connect');
        connectClassic(invocation);
    },
    DisconnectAsync(params, invocation) {
        log('BREDR1.Disconnect');
        setClassicConnected(false);
        invocation.return_value(null);
    },
};

function connectClassic(invocation) {
    if (classic.connected) {
        invocation.return_dbus_error('org.bluez.Error.AlreadyConnected', 'Already Connected');
        return;
    }
    later(100, () => {
        setClassicConnected(true);
        invocation.return_value(null);
    });
}

function setClassicConnected(value) {
    classic.connected = value;
    changed(classicDevice, 'Connected', 'b', value);
    changed(classicDevice, 'ServicesResolved', 'b', value);
    changed(bredrBearer, 'Connected', 'b', value);
}

function exportClassic() {
    const interfaces = [[CLASSIC_DEVICE_XML, classicDevice]];
    if (options.leBearer)
        interfaces.push([BREDR_BEARER_XML, bredrBearer]);
    classic.object = exportObject(classic.path, interfaces);
    classic.exported = true;
}

// What BlueZ 5.87 does to the classic object once the phone pairs over LE:
// it learns the phone does LE too, but its LE bearer stays unpaired.
const classicLeBearer = {
    Adapter: ADAPTER_PATH,
    Paired: false,
    Bonded: false,
    Connected: false,
    ConnectAsync(params, invocation) {
        log('Classic.LE1.Connect');
        later(500, () => invocation.return_dbus_error('org.bluez.Error.Failed',
            'le-connection-abort-by-local'));
    },
    DisconnectAsync(params, invocation) {
        invocation.return_value(null);
    },
};

function addLeBearerToClassic() {
    log('ClassicGetsLE1');
    if (!options.leBearer)
        return;
    classicLeBearer.skeleton = Gio.DBusExportedObject.wrapJSObject(LE_BEARER_XML, classicLeBearer);
    classic.object.add_interface(classicLeBearer.skeleton);
}

const service = {
    UUID: SERVICE_UUID,
    Primary: true,
    get Device() {
        return phone.path;
    },
};

// Runs then() once the phone allows the operation, or answers with an error.
function withAccess(invocation, then) {
    if (!phone.connected) {
        invocation.return_dbus_error('org.bluez.Error.Failed', 'Not connected');
        return;
    }
    if (options.requirePairing && !phone.paired) {
        if (!options.implicitPairing) {
            invocation.return_dbus_error('org.bluez.Error.NotPermitted', 'Not paired');
            return;
        }
        log('ImplicitPairing');
        if (options.pairingIgnored)
            return; // the caller times out
        later(1000, () => {
            completePairing();
            then();
        });
        return;
    }
    then();
}

function notifyValue() {
    if (phone.notifying)
        changed(characteristic, 'Value', 'ay', [phone.hotspot ? 1 : 0]);
}

const characteristic = {
    UUID: CHARACTERISTIC_UUID,
    Flags: ['read', 'write', 'write-without-response', 'notify'],
    get Service() {
        return servicePath();
    },
    get Value() {
        return [phone.hotspot ? 1 : 0];
    },
    get Notifying() {
        return phone.notifying;
    },
    ReadValueAsync(params, invocation) {
        log('ReadValue');
        withAccess(invocation, () =>
            invocation.return_value(new GLib.Variant('(ay)', [[phone.hotspot ? 1 : 0]])));
    },
    WriteValueAsync([value], invocation) {
        const bytes = Array.from(value);
        log(`WriteValue:${bytes.join(',')}`);
        withAccess(invocation, () => {
            phone.hotspot = bytes[0] === 1;
            invocation.return_value(null);
            notifyValue();
        });
    },
    StartNotifyAsync(params, invocation) {
        log('StartNotify');
        withAccess(invocation, () => {
            phone.subscribers.add(invocation.get_sender());
            changed(characteristic, 'Notifying', 'b', true);
            invocation.return_value(null);
        });
    },
    StopNotifyAsync(params, invocation) {
        log('StopNotify');
        phone.subscribers.delete(invocation.get_sender());
        changed(characteristic, 'Notifying', 'b', phone.notifying);
        invocation.return_value(null);
    },
};

const networkValue = () => [1, ...phone.network];

function notifyNetwork() {
    if (phone.networkSubscribers.size > 0)
        changed(networkCharacteristic, 'Value', 'ay', networkValue());
}

const networkCharacteristic = {
    UUID: NETWORK_CHARACTERISTIC_UUID,
    Flags: ['read', 'notify'],
    get Service() {
        return servicePath();
    },
    get Value() {
        return networkValue();
    },
    get Notifying() {
        return phone.networkSubscribers.size > 0;
    },
    ReadValueAsync(params, invocation) {
        log('Network.ReadValue');
        withAccess(invocation, () =>
            invocation.return_value(new GLib.Variant('(ay)', [networkValue()])));
    },
    WriteValueAsync(params, invocation) {
        invocation.return_dbus_error('org.bluez.Error.NotPermitted', 'Write not permitted');
    },
    StartNotifyAsync(params, invocation) {
        log('Network.StartNotify');
        withAccess(invocation, () => {
            phone.networkSubscribers.add(invocation.get_sender());
            changed(networkCharacteristic, 'Notifying', 'b', true);
            invocation.return_value(null);
        });
    },
    StopNotifyAsync(params, invocation) {
        log('Network.StopNotify');
        phone.networkSubscribers.delete(invocation.get_sender());
        changed(networkCharacteristic, 'Notifying', 'b', phone.networkSubscribers.size > 0);
        invocation.return_value(null);
    },
};

function exportPhone() {
    phone.path = `${ADAPTER_PATH}/dev_${phone.address.replaceAll(':', '_')}`;
    const interfaces = [[DEVICE_XML, device]];
    if (options.leBearer)
        interfaces.push([LE_BEARER_XML, leBearer]);
    phone.object = exportObject(phone.path, interfaces);
    phone.exported = true;
}

function connectPhone(invocation) {
    if (phone.connected) {
        invocation.return_dbus_error('org.bluez.Error.AlreadyConnected', 'Already Connected');
        return;
    }
    if (!options.powered) {
        invocation.return_dbus_error('org.bluez.Error.NotReady', 'Resource Not Ready');
        return;
    }
    if (!options.reachable || (options.passiveConnectFails && phone.paired && !discovering)) {
        log('ConnectTimeout');
        later(500, () => invocation.return_dbus_error('org.bluez.Error.Failed',
            'le-connection-abort-by-local'));
        return;
    }
    later(100, () => {
        phone.connected = true;
        changed(device, 'Connected', 'b', true);
        changed(leBearer, 'Connected', 'b', true);
        invocation.return_value(null);
        later(200, () => {
            if (!phone.connected)
                return;
            exportObject(servicePath(), [[SERVICE_XML, service]]);
            exportObject(charPath(), [[CHARACTERISTIC_XML, characteristic]]);
            if (options.network)
                exportObject(networkCharPath(), [[CHARACTERISTIC_XML, networkCharacteristic]]);
            phone.resolved = true;
            phone.named = true;
            changed(device, 'Alias', 's', PHONE_NAME);
            changed(device, 'UUIDs', 'as', device.UUIDs);
            changed(device, 'ServicesResolved', 'b', true);
        });
    });
}

function disconnectPhone() {
    if (!phone.connected)
        return;
    phone.connected = false;
    phone.subscribers.clear();
    phone.networkSubscribers.clear();
    if (phone.resolved) {
        manager.unexport(charPath());
        if (options.network)
            manager.unexport(networkCharPath());
        manager.unexport(servicePath());
    }
    phone.resolved = false;
    changed(device, 'ServicesResolved', 'b', false);
    changed(device, 'Connected', 'b', device.Connected);
    changed(leBearer, 'Connected', 'b', false);
}

const control = {
    SetHotspot(enabled) {
        log(`Mock.SetHotspot:${enabled}`);
        phone.hotspot = enabled;
        notifyValue();
    },
    SetNetwork(level, type, override) {
        log(`Mock.SetNetwork:${level},${type},${override}`);
        phone.network = [level, type, override];
        notifyNetwork();
    },
    DropLink() {
        log('Mock.DropLink');
        disconnectPhone();
    },
    SetOption(name, value) {
        log(`Mock.SetOption:${name}=${value}`);
        if (name === 'powered')
            setPowered(value);
        else
            options[name] = value;
    },
    Calls() {
        return calls;
    },
    Status() {
        const {path, address, paired, trusted, connected, notifying, hotspot} = phone;
        return JSON.stringify({path, address, paired, trusted, connected, notifying, hotspot,
            networkNotifying: phone.networkSubscribers.size > 0,
            classic: classic.connected, classicObject: classic.exported});
    },
};

exportObject(ADAPTER_PATH, [[ADAPTER_XML, adapter]]);
if (options.paired)
    exportPhone();
if (options.classic)
    exportClassic();

const busType = GLib.getenv('EASYSPOT_MOCK_BUS') === 'system'
    ? Gio.BusType.SYSTEM : Gio.BusType.SESSION;
const loop = new GLib.MainLoop(null, false);
// Module scope: a skeleton only referenced from a closure gets garbage
// collected, which silently unexports it.
const controlSkeleton = Gio.DBusExportedObject.wrapJSObject(CONTROL_XML, control);

Gio.bus_own_name(busType, 'org.bluez', Gio.BusNameOwnerFlags.NONE,
    connection => {
        manager.set_connection(connection);
        controlSkeleton.export(connection, '/org/easyspot/Mock');
    },
    () => print('mock-bluez: ready'),
    () => {
        printerr('mock-bluez: could not own org.bluez');
        loop.quit();
    });

await loop.runAsync();
