// SPDX-License-Identifier: GPL-3.0-or-later
//
// Talks to the EasySpot Android app (https://github.com/GGORG0/EasySpot) over
// Bluetooth LE through BlueZ: finds the phone, connects, pairs when the app
// requires an encrypted link, reads and writes the hotspot state and follows
// its notifications. While the hotspot is on, it also follows the phone's
// mobile network (type and signal), if the app reports it. Shared by the GNOME
// Shell extension and the CLI.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Bluez from './bluez.js';

export const SERVICE_UUID = '7baad717-1551-45e1-b852-78d20c7211ec';
export const CHARACTERISTIC_UUID = '47436878-5308-40f9-9c29-82c2cb87f595';
// Mobile network type and signal, read and notify. Only in newer versions of
// the app (ttschnz/EasySpot); older ones lack it, which is fine.
export const NETWORK_CHARACTERISTIC_UUID = 'd14b185a-14ad-4470-a3b9-76b2ac5a9822';

export const State = Object.freeze({
    UNKNOWN: 'unknown',
    OFF: 'off',
    ON: 'on',
});

const DISCOVERY_TIMEOUT_MS = 15000;
const CONNECT_TIMEOUT_MS = 20000;
const RESOLVE_TIMEOUT_MS = 15000;
// Pairing waits for the user to accept the request on the phone, and BlueZ may
// also start pairing on its own from inside a read or write.
const PAIR_TIMEOUT_MS = 60000;
const IO_TIMEOUT_MS = 60000;
// BlueZ pairs on its own when a read or write needs encryption, without an
// error first; the operation then waits for the user to accept on the phone.
const PAIRING_HINT_DELAY_MS = 3000;
const PAIRING_HINT = 'Accept the pairing request on your phone';
// After the link dropped while it showed the phone's network: wait this long
// before each try to connect again, then give up until the next operation.
const RECONNECT_DELAYS_MS = [5000, 15000, 30000, 60000, 120000, 300000];
// The phone follows its network only once a client subscribes, and only then
// knows what its status bar shows (5G on top of LTE): listen this long.
const NETWORK_SETTLE_MS = 500;

// Labels of Android's network types (TelephonyManager.NETWORK_TYPE_*) and
// override network types (TelephonyDisplayInfo.OVERRIDE_NETWORK_TYPE_*), as
// the status bar of an Android phone shows them. IWLAN (18, Wi-Fi calling) and
// unknown (0) have none.
const NETWORK_TYPE_LABELS = {
    1: 'G', 2: 'E', 3: '3G', 4: '1X', 5: '3G', 6: '3G', 7: '1X', 8: 'H', 9: 'H', 10: 'H',
    11: 'G', 12: '3G', 13: 'LTE', 14: '3G', 15: 'H+', 16: 'G', 17: '3G', 19: 'LTE+', 20: '5G',
};
const OVERRIDE_NETWORK_TYPE_LABELS = {1: 'LTE+', 2: 'LTE+', 3: '5G', 4: '5G', 5: '5G+'};

/**
 * @param {number} type - Android network type of the data connection
 * @param {number} override - Android override network type
 * @returns {string} what the phone's status bar shows, e.g. "5G"; empty
 *   without a mobile network
 */
export function networkLabel(type, override = 0) {
    if (!NETWORK_TYPE_LABELS[type])
        return '';
    return OVERRIDE_NETWORK_TYPE_LABELS[override] ?? NETWORK_TYPE_LABELS[type];
}

/**
 * Parses the value of the network characteristic: format version, signal
 * level (0-4), network type and override network type, one byte each. Later
 * versions only append fields.
 *
 * @param {number[]} bytes - characteristic value
 * @returns {{level: number, type: number, override: number}|null} null if
 *   the value is not one
 */
export function parseNetworkValue(bytes) {
    if (bytes.length < 4 || bytes[0] < 1)
        return null;
    return {level: Math.min(bytes[1], 4), type: bytes[2], override: bytes[3]};
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

/** An error whose message is meant to be shown to the user as is. */
export class UserError extends Error {
    constructor(message, cause = null) {
        super(message);
        this.name = 'UserError';
        this.cause = cause;
    }
}

/**
 * @param {Error} error - any error from an operation
 * @returns {string} a short, user-facing description
 */
export function describeError(error) {
    if (error instanceof UserError)
        return error.message;
    if (error instanceof Bluez.BluezError) {
        switch (error.dbusName) {
        case 'org.bluez.Error.NotReady':
            return 'Bluetooth is off';
        case 'Timeout':
            return 'Phone not responding';
        case 'org.freedesktop.DBus.Error.ServiceUnknown':
            return 'Bluetooth unavailable';
        default:
            return `Failed: ${error.message}`;
        }
    }
    return `Failed: ${error.message}`;
}

/**
 * @param {Error} error - error of a GATT read or write
 * @returns {boolean} whether the phone refused it because we are not paired
 */
function isPairingError(error) {
    if (!(error instanceof Bluez.BluezError))
        return false;
    return error.dbusName === 'org.bluez.Error.NotAuthorized' ||
        (error.dbusName === 'org.bluez.Error.NotPermitted' &&
            /pair|auth|encrypt/i.test(error.message));
}

export const HotspotController = GObject.registerClass({
    Properties: {
        // Last known hotspot state (State.*)
        'state': GObject.ParamSpec.string('state', null, null,
            GObject.ParamFlags.READABLE, State.UNKNOWN),
        // An operation is running
        'busy': GObject.ParamSpec.boolean('busy', null, null,
            GObject.ParamFlags.READABLE, false),
        // What is happening right now, or the last error; empty when idle and fine
        'status': GObject.ParamSpec.string('status', null, null,
            GObject.ParamFlags.READABLE, ''),
        // Name of the phone last used
        'phone': GObject.ParamSpec.string('phone', null, null,
            GObject.ParamFlags.READABLE, ''),
        // A Bluetooth adapter exists (BlueZ running)
        'present': GObject.ParamSpec.boolean('present', null, null,
            GObject.ParamFlags.READABLE, false),
        // A Bluetooth adapter is powered on
        'available': GObject.ParamSpec.boolean('available', null, null,
            GObject.ParamFlags.READABLE, false),
        // Identity address of the paired phone to use; empty: pick automatically
        'address': GObject.ParamSpec.string('address', null, null,
            GObject.ParamFlags.READWRITE, ''),
        // Seconds to keep the LE link after the last operation
        'linger': GObject.ParamSpec.uint('linger', null, null,
            GObject.ParamFlags.READWRITE, 0, 3600, 30),
        // Signal of the phone's mobile network, 0 (none) to 4 (full), while the
        // hotspot is on; -1 when unknown (the app does not report it)
        'signal-level': GObject.ParamSpec.int('signal-level', null, null,
            GObject.ParamFlags.READABLE, -1, 4, -1),
        // Type of the phone's mobile network as its status bar shows it ("5G",
        // "LTE"), while the hotspot is on; empty when unknown or no service
        'network-type': GObject.ParamSpec.string('network-type', null, null,
            GObject.ParamFlags.READABLE, ''),
    },
    Signals: {
        'phones-changed': {},
    },
}, class HotspotController extends GObject.Object {
    /**
     * @param {object} params - GObject properties, plus:
     * @param {Gio.DBusConnection} params.connection - bus BlueZ is on
     */
    constructor(params = {}) {
        const {connection, ...props} = params;
        super(props);

        this._bluez = new Bluez.BluezClient(connection);
        this._queue = Promise.resolve();
        this._devicePath = null;
        this._charPath = null;
        this._notifying = false;
        this._networkCharPath = null;
        this._networkNotifying = false;
        this._weConnected = false;
        // The link stays up after the last operation to show the network
        this._keepingLink = false;
        this._lingerId = 0;
        this._reconnectId = 0;
        this._reconnectDelays = RECONNECT_DELAYS_MS;
        this._phonesChangedId = 0;
        this._lastRefresh = 0;
        this._discoveryTimeout = DISCOVERY_TIMEOUT_MS;
        this._ioTimeout = IO_TIMEOUT_MS;
        this._pairingHintDelay = PAIRING_HINT_DELAY_MS;
        this._listenerId = this._bluez.connect(
            (path, ifaces, changed) => this._onBluezChanged(path, ifaces, changed));
    }

    get state() {
        return this._state ?? State.UNKNOWN;
    }

    get busy() {
        return this._busy ?? false;
    }

    get status() {
        return this._status ?? '';
    }

    get phone() {
        return this._phone ?? '';
    }

    get present() {
        return this._present ?? false;
    }

    get available() {
        return this._available ?? false;
    }

    get address() {
        return this._address ?? '';
    }

    set address(value) {
        value = (value ?? '').toUpperCase();
        if (this.address === value)
            return;
        this._address = value;
        this.notify('address');
        this._queuePhonesChanged();
    }

    get linger() {
        return this._linger ?? 30;
    }

    set linger(value) {
        if (this.linger === value)
            return;
        this._linger = value;
        this.notify('linger');
    }

    get signalLevel() {
        return this._signalLevel ?? -1;
    }

    get networkType() {
        return this._networkType ?? '';
    }

    _set(name, value) {
        if (this[`_${name}`] === value)
            return;
        this[`_${name}`] = value;
        this.notify(name);
    }

    async start() {
        await this._bluez.start();
        this._syncAdapter();
    }

    destroy() {
        this._cancelLinger();
        this._cancelReconnect();
        if (this._phonesChangedId)
            GLib.source_remove(this._phonesChangedId);
        this._phonesChangedId = 0;
        // Best effort: drop the link we opened, without waiting for it.
        this._release().catch(() => {});
        this._bluez.disconnect(this._listenerId);
        this._bluez.destroy();
    }

    /**
     * The EasySpot phones BlueZ knows about, best candidates first.
     *
     * @returns {Array<object>} phones
     */
    get phones() {
        const withService = new Set(this._bluez.getObjects(Bluez.GATT_SERVICE_IFACE)
            .filter(({props}) => props.UUID?.toLowerCase() === SERVICE_UUID)
            .map(({props}) => props.Device));

        return this._bluez.getObjects(Bluez.DEVICE_IFACE)
            .filter(({path, props}) => withService.has(path) ||
                (props.UUIDs ?? []).some(u => u.toLowerCase() === SERVICE_UUID))
            .map(({path, props}) => ({path, props, link: this._link(path)}))
            // EasySpot only works over LE. A phone's classic entry can list
            // the service too (Android publishes it in SDP), but its GATT
            // objects never appear there.
            .filter(({path, link}) => link.le !== false || withService.has(path))
            .map(({path, props, link}) => ({
                path,
                address: (props.Address ?? '').toUpperCase(),
                name: props.Alias || props.Name || props.Address || path,
                paired: link.paired,
                connected: link.connected,
                rssi: props.RSSI ?? null,
                adapter: props.Adapter,
            }))
            .filter(phone => this._adapterPowered(phone.adapter))
            .sort((a, b) =>
                (b.address === this.address) - (a.address === this.address) ||
                b.connected - a.connected ||
                b.paired - a.paired ||
                (b.rssi ?? -999) - (a.rssi ?? -999) ||
                a.name.localeCompare(b.name))
            // Pairing over LE does not merge the phone's classic entry into
            // the LE one: both end up with the identity address. Keep the
            // first, which sorts the LE link that is paired or seen first.
            .filter((phone, i, all) => all.findIndex(p => p.address === phone.address) === i);
    }

    /** Reads the hotspot state and follows its changes for a while. */
    refresh() {
        this._cancelReconnect();
        return this._enqueue(() => this._refresh());
    }

    async _refresh() {
        const char = await this._ensureCharacteristic();
        const value = await this._withPairing(() => this._read(char));
        this._setStateFromValue(value);
        await this._startNotify(char);
        await this._syncNetwork();
        this._lastRefresh = GLib.get_monotonic_time();
    }

    /**
     * Reads the phone's mobile network once, whether the hotspot is on or
     * not, into signal-level and network-type.
     */
    readNetwork() {
        return this._enqueue(async () => {
            await this._ensureCharacteristic();
            const path = this._networkCharPath;
            if (!path)
                throw new UserError('The phone does not report its network: update EasySpot on it');
            this._setNetworkFromValue(await this._withPairing(() => this._read(path)));
            await this._startNetworkNotify(path);
            await sleep(NETWORK_SETTLE_MS);
        });
    }

    /**
     * Refreshes when a phone is known and the state is older than maxAgeMs.
     *
     * @param {number} maxAgeMs - maximum age of the known state
     * @returns {Promise|null}
     */
    refreshIfStale(maxAgeMs) {
        if (this.busy || !this.available || this._notifying)
            return null;
        if (!this.address && this.phones.length === 0)
            return null;
        if (GLib.get_monotonic_time() - this._lastRefresh < maxAgeMs * 1000)
            return null;
        return this.refresh();
    }

    /**
     * Turns the phone's hotspot on or off.
     *
     * @param {boolean} enabled - target state
     */
    setHotspot(enabled) {
        this._cancelReconnect();
        return this._enqueue(async () => {
            const char = await this._ensureCharacteristic();
            this._set('status', enabled ? 'Turning on…' : 'Turning off…');
            await this._withPairing(() => this._write(char, enabled));
            this._setState(enabled ? State.ON : State.OFF);
            this._lastRefresh = GLib.get_monotonic_time();
            await this._startNotify(char);
            await this._syncNetwork();
        });
    }

    /** Searches for phones running EasySpot. */
    scan(timeoutMs = 10000) {
        return this._enqueue(async () => {
            this._checkAdapter();
            this._set('status', 'Searching…');
            await this._discover(timeoutMs, () => false);
        }, {linger: false});
    }

    /** Disconnects now instead of after the linger time. */
    release() {
        this._cancelLinger();
        this._cancelReconnect();
        return this._enqueue(() => this._release(), {busy: false, linger: false});
    }

    /**
     * Runs an operation after the ones before it.
     *
     * @param {function(): Promise} operation - what to do
     * @param {object} options - how
     * @param {boolean} options.busy - the user waits for it: set busy, show
     *   its errors
     * @param {boolean} options.linger - keep the link a while after it
     * @param {boolean} options.quiet - in the background: leave the status as
     *   it was before, even on errors
     * @returns {Promise} the operation's result
     */
    _enqueue(operation, {busy = true, linger = true, quiet = false} = {}) {
        const run = async () => {
            this._cancelLinger();
            const status = this.status;
            if (busy)
                this._set('busy', true);
            try {
                await operation();
                if (busy)
                    this._set('status', '');
                else if (quiet)
                    this._set('status', status);
            } catch (e) {
                // Not busy any more when the error is shown.
                if (busy)
                    this._set('busy', false);
                const message = describeError(e);
                this._set('status', quiet ? status : message);
                throw new UserError(message, e);
            } finally {
                if (busy)
                    this._set('busy', false);
                if (linger)
                    this._scheduleLinger();
            }
        };
        const result = this._queue.then(run, run);
        this._queue = result.catch(() => {});
        return result;
    }

    _adapterPowered(adapterPath) {
        return !!this._bluez.getProps(adapterPath, Bluez.ADAPTER_IFACE)?.Powered;
    }

    _adapterPath() {
        const adapters = this._bluez.getObjects(Bluez.ADAPTER_IFACE);
        return (adapters.find(a => a.props.Powered) ?? adapters[0])?.path ?? null;
    }

    _syncAdapter() {
        const adapters = this._bluez.getObjects(Bluez.ADAPTER_IFACE);
        this._set('present', adapters.length > 0);
        this._set('available', adapters.some(a => a.props.Powered));
    }

    _checkAdapter() {
        if (!this._bluez.running)
            throw new UserError('Bluetooth unavailable');
        if (!this.present)
            throw new UserError('No Bluetooth adapter');
        if (!this.available)
            throw new UserError('Bluetooth is off');
    }

    /**
     * The device's LE link. Device1.Connected and Device1.Paired also count
     * a classic (BR/EDR) link, such as the one a phone opens for audio. With
     * the bearer interfaces (BlueZ >= 5.84, Experimental = true), Bearer.LE1
     * exists only for devices BlueZ knows to do LE, and carries the LE state.
     *
     * @param {string} path - device object path
     * @returns {{le: boolean|null, connected: boolean, paired: boolean}} le is
     *   false for a device BlueZ knows only over classic Bluetooth, null
     *   without bearer interfaces (then Device1 is all there is)
     */
    _link(path) {
        const le = this._bluez.getProps(path, Bluez.LE_BEARER_IFACE);
        if (le)
            return {le: true, connected: !!le.Connected, paired: !!(le.Paired || le.Bonded)};
        if (this._bluez.getProps(path, Bluez.BREDR_BEARER_IFACE))
            return {le: false, connected: false, paired: false};
        const device = this._bluez.getProps(path, Bluez.DEVICE_IFACE);
        return {
            le: null,
            connected: !!device?.Connected,
            paired: !!(device?.Paired || device?.Bonded),
        };
    }

    /**
     * Whether BlueZ knows the phone with this address only over classic
     * Bluetooth. It then has no LE keys for it and cannot tell that the
     * phone's private LE addresses are the same phone: its advertisements
     * show up as another, unpaired device until the phone pairs over LE.
     *
     * @param {string} address - identity address
     * @returns {boolean}
     */
    _knownOnlyOverClassic(address) {
        return this._bluez.getObjects(Bluez.DEVICE_IFACE).some(({path, props}) =>
            (props.Address ?? '').toUpperCase() === address &&
            this._link(path).le === false);
    }

    _onBluezChanged(path, ifaces, changed) {
        if (path === null || ifaces.includes(Bluez.ADAPTER_IFACE))
            this._syncAdapter();

        if (path === null && !this._bluez.running)
            this._forgetLink(true);

        if (path !== null && path === this._charPath && changed && 'Value' in changed) {
            const before = this.state;
            this._setStateFromValue(changed.Value);
            // Turned on or off on the phone: follow its network, or stop.
            if (this.state !== before)
                this._queueNetworkSync();
        }

        if (path !== null && path === this._networkCharPath && this._networkNotifying &&
            changed && 'Value' in changed)
            this._setNetworkFromValue(changed.Value);

        if (path !== null && path === this._devicePath) {
            const device = this._bluez.getProps(path, Bluez.DEVICE_IFACE);
            // The LE link's own interface when there is one: Device1.Connected
            // also covers a classic link.
            const linkIface = this._bluez.getProps(path, Bluez.LE_BEARER_IFACE)
                ? Bluez.LE_BEARER_IFACE : Bluez.DEVICE_IFACE;
            if (!device)
                this._forgetLink(true);
            else if (ifaces.includes(linkIface) && changed?.Connected === false)
                this._forgetLink(false);
            else if (changed && ('Alias' in changed || 'Name' in changed))
                this._set('phone', device.Alias || device.Name || this.phone);
            // BlueZ may pair on its own inside a read or write; the change
            // can arrive after that call has returned.
            if (device && changed?.Paired === true)
                this._rememberPhone();
        }

        if (path === null ||
            ifaces.includes(Bluez.DEVICE_IFACE) ||
            ifaces.includes(Bluez.GATT_SERVICE_IFACE) ||
            ifaces.includes(Bluez.ADAPTER_IFACE))
            this._queuePhonesChanged();
    }

    _forgetLink(deviceGone) {
        const kept = this._keepingLink;
        this._charPath = null;
        this._notifying = false;
        this._networkCharPath = null;
        this._networkNotifying = false;
        this._weConnected = false;
        this._keepingLink = false;
        this._setNetwork(null);
        if (deviceGone)
            this._devicePath = null;
        // Lost while it showed the phone's network: get it back.
        if (kept)
            this._scheduleReconnect(0);
    }

    /**
     * Tries to connect again after a lost link, in the background, until it
     * works or the delays run out.
     *
     * @param {number} attempt - index into the reconnect delays
     */
    _scheduleReconnect(attempt) {
        this._cancelReconnect();
        const delay = this._reconnectDelays[attempt];
        if (delay === undefined || this.state !== State.ON)
            return;
        this._reconnectId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._reconnectId = 0;
            this._enqueue(() => this._refresh(), {busy: false, quiet: true})
                .catch(() => this._scheduleReconnect(attempt + 1));
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelReconnect() {
        if (this._reconnectId)
            GLib.source_remove(this._reconnectId);
        this._reconnectId = 0;
    }

    _queueNetworkSync() {
        if (!this._networkCharPath)
            return;
        this._enqueue(() => this._syncNetwork(), {busy: false, quiet: true}).catch(() => {});
    }

    /**
     * Follows the phone's network while the hotspot is on, if the app reports
     * it; stops following it otherwise. Never fails: the hotspot works
     * without it.
     */
    async _syncNetwork() {
        const path = this._networkCharPath;
        if (!path || !this._bluez.getProps(path, Bluez.GATT_CHARACTERISTIC_IFACE)) {
            this._setNetwork(null);
            return;
        }
        if (this.state !== State.ON) {
            await this._stopNetworkNotify();
            return;
        }
        if (this._networkNotifying)
            return;
        try {
            this._setNetworkFromValue(await this._withPairing(() => this._read(path)));
            await this._startNetworkNotify(path);
        } catch (e) {
            console.warn(`EasySpot: cannot follow the phone's network: ${e.message}`);
        }
    }

    async _startNetworkNotify(path) {
        if (this._networkNotifying)
            return;
        try {
            await this._bluez.call(path, Bluez.GATT_CHARACTERISTIC_IFACE, 'StartNotify');
            this._networkNotifying = true;
        } catch (e) {
            this._networkNotifying = e.dbusName === 'org.bluez.Error.InProgress';
        }
    }

    async _stopNetworkNotify() {
        this._setNetwork(null);
        if (this._networkNotifying && this._networkCharPath) {
            await this._bluez.call(this._networkCharPath, Bluez.GATT_CHARACTERISTIC_IFACE,
                'StopNotify').catch(() => {});
        }
        this._networkNotifying = false;
    }

    _setNetwork(info) {
        const level = info ? info.level : -1;
        const type = info ? networkLabel(info.type, info.override) : '';
        if (this.signalLevel !== level) {
            this._signalLevel = level;
            this.notify('signal-level');
        }
        if (this.networkType !== type) {
            this._networkType = type;
            this.notify('network-type');
        }
    }

    _setNetworkFromValue(value) {
        this._setNetwork(parseNetworkValue(Array.from(value ?? [])));
    }

    _queuePhonesChanged() {
        if (this._phonesChangedId)
            return;
        this._phonesChangedId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._phonesChangedId = 0;
            this.emit('phones-changed');
            return GLib.SOURCE_REMOVE;
        });
    }

    _setState(state) {
        this._set('state', state);
    }

    _setStateFromValue(value) {
        const bytes = Array.from(value ?? []);
        if (bytes.length === 0)
            return;
        this._setState(bytes[0] === 1 ? State.ON : State.OFF);
    }

    async _findPhone() {
        // A phone BlueZ can connect to right away: already connected, bonded
        // (BlueZ resolves its private addresses), or advertising right now.
        const pick = () => {
            const phones = this.phones.filter(p =>
                p.connected || p.paired || p.rssi !== null);
            if (!this.address)
                return phones[0] ?? null;
            const chosen = phones.find(p => p.address === this.address);
            if (chosen)
                return chosen;
            // The chosen phone may be advertising under a private address
            // BlueZ cannot resolve yet; pairing over LE links the two.
            if (this._knownOnlyOverClassic(this.address))
                return phones.find(p => !p.paired && p.rssi !== null) ?? null;
            return null;
        };

        let phone = pick();
        if (!phone) {
            this._set('status', 'Searching for phone…');
            await this._discover(this._discoveryTimeout, pick);
            phone = pick();
        }
        if (!phone) {
            throw new UserError(this.address
                ? 'Phone not found. Is EasySpot running on it?'
                : 'No phone with EasySpot found');
        }
        return phone;
    }

    async _discover(timeoutMs, predicate) {
        await this._whileDiscovering(async () => {
            try {
                await this._bluez.waitFor(predicate, timeoutMs);
            } catch (e) {
                if (e.dbusName !== 'Timeout')
                    throw e;
            }
        });
    }

    /**
     * Runs an operation while this client discovers EasySpot phones over LE.
     *
     * @param {function(): Promise} operation - what to do meanwhile
     * @returns {Promise} the operation's result
     */
    async _whileDiscovering(operation) {
        const adapter = this._adapterPath();
        await this._bluez.call(adapter, Bluez.ADAPTER_IFACE, 'SetDiscoveryFilter',
            new GLib.Variant('(a{sv})', [{
                UUIDs: new GLib.Variant('as', [SERVICE_UUID]),
                Transport: new GLib.Variant('s', 'le'),
            }]));
        try {
            await this._bluez.call(adapter, Bluez.ADAPTER_IFACE, 'StartDiscovery');
        } catch (e) {
            if (e.dbusName !== 'org.bluez.Error.InProgress')
                throw e;
        }
        try {
            return await operation();
        } finally {
            await this._bluez.call(adapter, Bluez.ADAPTER_IFACE, 'StopDiscovery')
                .catch(() => {});
            await this._bluez.call(adapter, Bluez.ADAPTER_IFACE, 'SetDiscoveryFilter',
                new GLib.Variant('(a{sv})', [{}])).catch(() => {});
        }
    }

    _findCharacteristic(devicePath, uuid = CHARACTERISTIC_UUID) {
        return this._bluez.getObjects(Bluez.GATT_CHARACTERISTIC_IFACE)
            .find(({path, props}) => path.startsWith(`${devicePath}/`) &&
                props.UUID?.toLowerCase() === uuid)?.path ?? null;
    }

    async _ensureCharacteristic() {
        this._checkAdapter();

        if (this._charPath && this._bluez.getProps(this._charPath, Bluez.GATT_CHARACTERISTIC_IFACE) &&
            this._link(this._devicePath).connected)
            return this._charPath;

        const phone = await this._findPhone();
        this._devicePath = phone.path;
        this._set('phone', phone.name);

        const link = this._link(phone.path);
        if (!link.connected) {
            this._set('status', 'Connecting…');
            // Bearer.LE1 (BlueZ >= 5.84, experimental) connects only the LE
            // link; Device1.Connect could pick BR/EDR on a dual-mode phone.
            const iface = link.le ? Bluez.LE_BEARER_IFACE : Bluez.DEVICE_IFACE;
            this._weConnected = true;
            try {
                // Without a discovery the kernel connects from a passive scan
                // that lets the controller resolve the phone's private address.
                // Some controllers never manage that for a bonded phone (a
                // MediaTek MT7922 with Linux 6.18: no connection in 35 s);
                // during a discovery the kernel resolves it and connects in
                // seconds.
                await this._whileDiscovering(() => this._bluez.call(phone.path, iface,
                    'Connect', null, {timeout: CONNECT_TIMEOUT_MS}));
            } catch (e) {
                if (e.dbusName !== 'org.bluez.Error.AlreadyConnected') {
                    // Also cancels a connection attempt still in progress.
                    await this._bluez.call(phone.path, iface, 'Disconnect').catch(() => {});
                    this._weConnected = false;
                    throw new UserError('Phone not reachable', e);
                }
            }
        }

        try {
            this._charPath = await this._bluez.waitFor(() =>
                this._bluez.getProps(phone.path, Bluez.DEVICE_IFACE)?.ServicesResolved &&
                this._findCharacteristic(phone.path), RESOLVE_TIMEOUT_MS);
        } catch {
            throw new UserError('EasySpot is not running on the phone');
        }
        // All of the service's characteristics appear together.
        this._networkCharPath = this._findCharacteristic(phone.path, NETWORK_CHARACTERISTIC_UUID);
        return this._charPath;
    }

    async _withPairing(operation) {
        const path = this._devicePath;
        const unpaired = !this._link(path).paired;
        let hintId = 0;
        const cancelHint = () => {
            if (hintId)
                GLib.source_remove(hintId);
            hintId = 0;
        };
        if (unpaired) {
            hintId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._pairingHintDelay, () => {
                hintId = 0;
                this._set('status', PAIRING_HINT);
                return GLib.SOURCE_REMOVE;
            });
        }
        try {
            return await operation();
        } catch (e) {
            cancelHint();
            if (unpaired && e instanceof Bluez.BluezError && e.dbusName === 'Timeout' &&
                !this._link(path).paired) {
                throw new UserError(
                    'No answer from the phone. Accept its pairing request and try again', e);
            }
            if (!isPairingError(e))
                throw e;
            if (this._link(path).paired) {
                // Either the phone forgot the bond, or EasySpot's MITM protection
                // wants a passkey-confirmed pairing (not supported yet).
                throw new UserError(
                    'Phone refused access: remove it in Bluetooth settings and retry, ' +
                    'or turn off MITM protection in EasySpot', e);
            }

            this._set('status', PAIRING_HINT);
            try {
                await this._bluez.call(path, Bluez.DEVICE_IFACE, 'Pair', null,
                    {timeout: PAIR_TIMEOUT_MS});
            } catch (pairError) {
                if (pairError.dbusName !== 'org.bluez.Error.AlreadyExists')
                    throw new UserError('Pairing failed', pairError);
            }
            // Let the phone reconnect without asking the user.
            await this._bluez.setProperty(path, Bluez.DEVICE_IFACE, 'Trusted',
                new GLib.Variant('b', true)).catch(() => {});
            return await operation();
        } finally {
            cancelHint();
            this._rememberPhone();
        }
    }

    /** Stores the phone's identity address once it is bonded (stable). */
    _rememberPhone() {
        const device = this._bluez.getProps(this._devicePath, Bluez.DEVICE_IFACE);
        if (device?.Paired && device.Address)
            this.address = device.Address;
    }

    async _read(charPath) {
        const reply = await this._bluez.call(charPath, Bluez.GATT_CHARACTERISTIC_IFACE,
            'ReadValue', new GLib.Variant('(a{sv})', [{}]),
            {timeout: this._ioTimeout, replyType: '(ay)'});
        const [value] = reply.deepUnpack();
        return Array.from(value);
    }

    async _write(charPath, enabled) {
        await this._bluez.call(charPath, Bluez.GATT_CHARACTERISTIC_IFACE,
            'WriteValue', new GLib.Variant('(aya{sv})', [
                [enabled ? 1 : 0],
                {type: new GLib.Variant('s', 'request')},
            ]), {timeout: this._ioTimeout});
    }

    async _startNotify(charPath) {
        if (this._notifying)
            return;
        try {
            await this._bluez.call(charPath, Bluez.GATT_CHARACTERISTIC_IFACE, 'StartNotify');
            this._notifying = true;
        } catch (e) {
            // Notifications only keep the state current; not fatal.
            this._notifying = e.dbusName === 'org.bluez.Error.InProgress';
        }
    }

    _scheduleLinger() {
        this._cancelLinger();
        this._keepingLink = false;
        if (!this._weConnected && !this._notifying)
            return;
        // Keep the link while it shows the phone's network.
        this._keepingLink = this._networkNotifying && this.state === State.ON;
        if (this._keepingLink)
            return;
        this._lingerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.max(1, this.linger) * 1000, () => {
                this._lingerId = 0;
                this.release().catch(() => {});
                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelLinger() {
        if (this._lingerId)
            GLib.source_remove(this._lingerId);
        this._lingerId = 0;
    }

    async _release() {
        this._keepingLink = false;
        const devicePath = this._devicePath;
        // Decided before the first await: destroy() does not wait for this
        // and forgets BlueZ's objects right away.
        let disconnectIface = null;
        if (devicePath && this._weConnected) {
            const le = this._bluez.getProps(devicePath, Bluez.LE_BEARER_IFACE);
            const bredr = this._bluez.getProps(devicePath, Bluez.BREDR_BEARER_IFACE);
            if (le)
                disconnectIface = Bluez.LE_BEARER_IFACE;
            // Without Bearer.LE1, Device1.Disconnect drops every link to the
            // phone, so only use it when no BR/EDR link exists.
            else if (!bredr?.Connected)
                disconnectIface = Bluez.DEVICE_IFACE;
        }

        await this._stopNetworkNotify();
        if (this._charPath && this._notifying) {
            await this._bluez.call(this._charPath, Bluez.GATT_CHARACTERISTIC_IFACE,
                'StopNotify').catch(() => {});
        }
        this._notifying = false;
        if (disconnectIface)
            await this._bluez.call(devicePath, disconnectIface, 'Disconnect').catch(() => {});
        this._weConnected = false;
        this._charPath = null;
        this._networkCharPath = null;
    }
});
