// SPDX-License-Identifier: GPL-3.0-or-later
//
// A small asynchronous BlueZ client: a cache of BlueZ's D-Bus objects, kept
// current through the ObjectManager and PropertiesChanged signals, plus helpers
// to call methods and to wait for a condition. It only depends on Gio and GLib,
// so it runs inside GNOME Shell as well as in plain gjs (CLI, tests).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.DBusConnection.prototype, 'call');

export const BUS_NAME = 'org.bluez';
export const ADAPTER_IFACE = 'org.bluez.Adapter1';
export const DEVICE_IFACE = 'org.bluez.Device1';
export const LE_BEARER_IFACE = 'org.bluez.Bearer.LE1';
export const BREDR_BEARER_IFACE = 'org.bluez.Bearer.BREDR1';
export const GATT_SERVICE_IFACE = 'org.bluez.GattService1';
export const GATT_CHARACTERISTIC_IFACE = 'org.bluez.GattCharacteristic1';

const OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';

/** An error returned by BlueZ (or a local timeout), with its D-Bus error name. */
export class BluezError extends Error {
    constructor(dbusName, message) {
        super(message);
        this.name = 'BluezError';
        this.dbusName = dbusName;
    }
}

/**
 * Turns a GDBus error into a BluezError carrying the remote error name.
 *
 * @param {Error} error - error thrown by Gio.DBusConnection.call()
 * @returns {Error}
 */
function toBluezError(error) {
    if (!(error instanceof GLib.Error))
        return error;
    if (error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT))
        return new BluezError('Timeout', 'Timed out waiting for BlueZ');
    const match = /^GDBus\.Error:([^:]+):\s*(.*)$/s.exec(error.message);
    if (match)
        return new BluezError(match[1], match[2]);
    return new BluezError('Unknown', error.message);
}

/**
 * Recursively converts unpacked D-Bus values into plain JS values (byte
 * arrays become arrays of numbers).
 *
 * @param {*} value - result of GLib.Variant.recursiveUnpack()
 * @returns {*}
 */
function plain(value) {
    if (value instanceof Uint8Array)
        return Array.from(value);
    if (Array.isArray(value))
        return value.map(plain);
    if (value !== null && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value))
            out[k] = plain(v);
        return out;
    }
    return value;
}

export class BluezClient {
    /**
     * @param {Gio.DBusConnection} connection - the system bus (or a test bus)
     */
    constructor(connection) {
        this._connection = connection;
        /** @type {Map<string, Map<string, object>>} path -> interface -> properties */
        this._objects = new Map();
        this._listeners = new Map();
        this._nextListenerId = 1;
        this._subscriptions = [];
        this._nameWatchId = 0;
        this._generation = 0;
        this.running = false;
    }

    /**
     * Subscribes to BlueZ's signals and loads its objects; resolves once the
     * cache reflects whether BlueZ is running. Follows BlueZ restarts.
     */
    start() {
        const subscribe = (iface, member, path) => this._connection.signal_subscribe(
            BUS_NAME, iface, member, path, null, Gio.DBusSignalFlags.NONE,
            (...args) => this._onSignal(...args));
        this._subscriptions.push(
            subscribe(OBJECT_MANAGER_IFACE, 'InterfacesAdded', '/'),
            subscribe(OBJECT_MANAGER_IFACE, 'InterfacesRemoved', '/'),
            subscribe(PROPERTIES_IFACE, 'PropertiesChanged', null));

        return new Promise(resolve => {
            this._nameWatchId = Gio.bus_watch_name_on_connection(this._connection,
                BUS_NAME, Gio.BusNameWatcherFlags.NONE,
                () => this._reload().catch(e => {
                    console.warn(`EasySpot: cannot read BlueZ objects: ${e.message}`);
                    this._clear();
                }).finally(resolve),
                () => {
                    this._clear();
                    resolve();
                });
        });
    }

    destroy() {
        for (const id of this._subscriptions)
            this._connection.signal_unsubscribe(id);
        this._subscriptions = [];
        if (this._nameWatchId)
            Gio.bus_unwatch_name(this._nameWatchId);
        this._nameWatchId = 0;
        this._listeners.clear();
        this._objects.clear();
        this.running = false;
    }

    /**
     * Registers a callback called as (path, interfaces, changedProperties)
     * whenever the cache changes; path is null when BlueZ appears or vanishes.
     *
     * @param {Function} callback - listener
     * @returns {number} id for disconnect()
     */
    connect(callback) {
        const id = this._nextListenerId++;
        this._listeners.set(id, callback);
        return id;
    }

    disconnect(id) {
        this._listeners.delete(id);
    }

    _emit(path, interfaces, changed = null) {
        for (const callback of [...this._listeners.values()]) {
            try {
                callback(path, interfaces, changed);
            } catch (e) {
                console.error(`EasySpot: listener failed: ${e.message}`);
            }
        }
    }

    async _reload() {
        const generation = ++this._generation;
        const reply = await this._connection.call(BUS_NAME, '/',
            OBJECT_MANAGER_IFACE, 'GetManagedObjects', null,
            new GLib.VariantType('(a{oa{sa{sv}}})'), Gio.DBusCallFlags.NONE,
            -1, null);
        if (generation !== this._generation)
            return;
        const [objects] = reply.recursiveUnpack();
        this._objects.clear();
        for (const [path, interfaces] of Object.entries(objects)) {
            const map = new Map();
            for (const [iface, props] of Object.entries(interfaces))
                map.set(iface, plain(props));
            this._objects.set(path, map);
        }
        this.running = true;
        this._emit(null, []);
    }

    _clear() {
        this._generation++;
        this._objects.clear();
        this.running = false;
        this._emit(null, []);
    }

    _onSignal(connection, sender, path, iface, signal, params) {
        if (signal === 'InterfacesAdded') {
            const [objectPath, interfaces] = params.recursiveUnpack();
            let map = this._objects.get(objectPath);
            if (!map)
                this._objects.set(objectPath, map = new Map());
            for (const [name, props] of Object.entries(interfaces))
                map.set(name, plain(props));
            this._emit(objectPath, Object.keys(interfaces));
        } else if (signal === 'InterfacesRemoved') {
            const [objectPath, names] = params.recursiveUnpack();
            const map = this._objects.get(objectPath);
            if (!map)
                return;
            for (const name of names)
                map.delete(name);
            if (map.size === 0)
                this._objects.delete(objectPath);
            this._emit(objectPath, names);
        } else if (signal === 'PropertiesChanged') {
            const [name, changed, invalidated] = params.recursiveUnpack();
            const props = this._objects.get(path)?.get(name);
            if (!props)
                return;
            const values = plain(changed);
            Object.assign(props, values);
            for (const prop of invalidated)
                delete props[prop];
            this._emit(path, [name], values);
        }
    }

    /**
     * @param {string} path - object path
     * @param {string} iface - interface name
     * @returns {object|null} cached properties of that interface
     */
    getProps(path, iface) {
        return this._objects.get(path)?.get(iface) ?? null;
    }

    /**
     * @param {string} iface - interface name
     * @returns {Array<{path: string, props: object}>} all objects implementing it
     */
    getObjects(iface) {
        const result = [];
        for (const [path, map] of this._objects) {
            const props = map.get(iface);
            if (props)
                result.push({path, props});
        }
        return result;
    }

    /**
     * Calls a BlueZ method.
     *
     * @param {string} path - object path
     * @param {string} iface - interface name
     * @param {string} method - method name
     * @param {GLib.Variant|null} params - parameters tuple
     * @param {object} [options] - options
     * @param {number} [options.timeout] - timeout in ms (-1: D-Bus default)
     * @param {string} [options.replyType] - expected reply signature
     * @returns {Promise<GLib.Variant>}
     */
    async call(path, iface, method, params = null, {timeout = -1, replyType = null} = {}) {
        try {
            return await this._connection.call(BUS_NAME, path, iface, method,
                params, replyType ? new GLib.VariantType(replyType) : null,
                Gio.DBusCallFlags.NONE, timeout, null);
        } catch (e) {
            throw toBluezError(e);
        }
    }

    setProperty(path, iface, name, value) {
        return this.call(path, PROPERTIES_IFACE, 'Set',
            new GLib.Variant('(ssv)', [iface, name, value]));
    }

    /**
     * Resolves once predicate() returns a truthy value, re-checking it on
     * every cache change; rejects with a 'Timeout' BluezError otherwise.
     *
     * @param {Function} predicate - condition to wait for
     * @param {number} timeoutMs - how long to wait
     * @returns {Promise<*>} the predicate's value
     */
    waitFor(predicate, timeoutMs) {
        return new Promise((resolve, reject) => {
            const initial = predicate();
            if (initial) {
                resolve(initial);
                return;
            }
            let timeoutId = 0;
            const id = this.connect(() => {
                const value = predicate();
                if (!value)
                    return;
                this.disconnect(id);
                GLib.source_remove(timeoutId);
                resolve(value);
            });
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                this.disconnect(id);
                reject(new BluezError('Timeout', 'Timed out'));
                return GLib.SOURCE_REMOVE;
            });
        });
    }
}
