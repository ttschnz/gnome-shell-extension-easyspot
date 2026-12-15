// SPDX-License-Identifier: GPL-3.0-or-later
//
// Talks to the EasySpot Android app (https://github.com/GGORG0/EasySpot) over
// Bluetooth LE through BlueZ: finds the phone, connects, pairs when the app
// requires an encrypted link, reads and writes the hotspot state and follows
// its notifications. Shared by the GNOME Shell extension and the CLI.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Bluez from './bluez.js';

export const SERVICE_UUID = '7baad717-1551-45e1-b852-78d20c7211ec';
export const CHARACTERISTIC_UUID = '47436878-5308-40f9-9c29-82c2cb87f595';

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
        this._weConnected = false;
        this._lingerId = 0;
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
        return this._enqueue(async () => {
            const char = await this._ensureCharacteristic();
            const value = await this._withPairing(() => this._read(char));
            this._setStateFromValue(value);
            await this._startNotify(char);
            this._lastRefresh = GLib.get_monotonic_time();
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
        return this._enqueue(async () => {
            const char = await this._ensureCharacteristic();
            this._set('status', enabled ? 'Turning on…' : 'Turning off…');
            await this._withPairing(() => this._write(char, enabled));
            this._setState(enabled ? State.ON : State.OFF);
            this._lastRefresh = GLib.get_monotonic_time();
            await this._startNotify(char);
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
        return this._enqueue(() => this._release(), {busy: false, linger: false});
    }

    _enqueue(operation, {busy = true, linger = true} = {}) {
        const run = async () => {
            this._cancelLinger();
            if (busy)
                this._set('busy', true);
            try {
                await operation();
                if (busy)
                    this._set('status', '');
            } catch (e) {
                // Not busy any more when the error is shown.
                if (busy)
                    this._set('busy', false);
                const message = describeError(e);
                this._set('status', message);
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

        if (path !== null && path === this._charPath && changed && 'Value' in changed)
            this._setStateFromValue(changed.Value);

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
        this._charPath = null;
        this._notifying = false;
        this._weConnected = false;
        if (deviceGone)
            this._devicePath = null;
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

    _findCharacteristic(devicePath) {
        return this._bluez.getObjects(Bluez.GATT_CHARACTERISTIC_IFACE)
            .find(({path, props}) => path.startsWith(`${devicePath}/`) &&
                props.UUID?.toLowerCase() === CHARACTERISTIC_UUID)?.path ?? null;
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
        if (!this._weConnected && !this._notifying)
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
        const devicePath = this._devicePath;
        if (this._charPath && this._notifying) {
            await this._bluez.call(this._charPath, Bluez.GATT_CHARACTERISTIC_IFACE,
                'StopNotify').catch(() => {});
        }
        this._notifying = false;

        if (devicePath && this._weConnected) {
            const le = this._bluez.getProps(devicePath, Bluez.LE_BEARER_IFACE);
            const bredr = this._bluez.getProps(devicePath, Bluez.BREDR_BEARER_IFACE);
            if (le) {
                await this._bluez.call(devicePath, Bluez.LE_BEARER_IFACE, 'Disconnect')
                    .catch(() => {});
            } else if (!bredr?.Connected) {
                // Without Bearer.LE1, Device1.Disconnect drops every link to
                // the phone, so only use it when no BR/EDR link exists.
                await this._bluez.call(devicePath, Bluez.DEVICE_IFACE, 'Disconnect')
                    .catch(() => {});
            }
        }
        this._weConnected = false;
        this._charPath = null;
    }
});
