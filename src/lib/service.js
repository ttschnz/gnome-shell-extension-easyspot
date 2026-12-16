// SPDX-License-Identifier: GPL-3.0-or-later
//
// The extension's service on the session bus, for the `easyspot` command: the
// phone takes one link per computer, and the extension keeps it open while the
// hotspot is on. The command uses this link instead of waiting for it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.DBusConnection.prototype, 'call');

export const SERVICE_NAME = 'io.github.ttschnz.EasySpot';
const OBJECT_PATH = '/io/github/ttschnz/EasySpot';
const ERROR_NAME = `${SERVICE_NAME}.Error`;
// Longest an operation may take: another one before it, connecting, switching
const CALL_TIMEOUT_MS = 180000;

const INTERFACE = `
<node>
  <interface name="${SERVICE_NAME}">
    <!-- Each returns state, phone, address, network-type and signal-level. -->
    <method name="SetHotspot">
      <arg name="enabled" type="b" direction="in"/>
      <arg name="state" type="a{sv}" direction="out"/>
    </method>
    <method name="Refresh">
      <arg name="state" type="a{sv}" direction="out"/>
    </method>
    <method name="ReadNetwork">
      <arg name="state" type="a{sv}" direction="out"/>
    </method>
    <signal name="Status">
      <arg name="text" type="s"/>
    </signal>
  </interface>
</node>`;

/** Offers a HotspotController on the session bus. */
export class ControllerService {
    constructor(controller, connection = Gio.DBus.session) {
        this._controller = controller;
        this._object = Gio.DBusExportedObject.wrapJSObject(INTERFACE, this);
        this._object.export(connection, OBJECT_PATH);
        this._nameId = Gio.bus_own_name_on_connection(connection, SERVICE_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null);
        this._statusId = controller.connect('notify::status', () => {
            if (controller.busy && controller.status) {
                this._object.emit_signal('Status',
                    new GLib.Variant('(s)', [controller.status]));
            }
        });
    }

    destroy() {
        this._controller.disconnect(this._statusId);
        Gio.bus_unown_name(this._nameId);
        this._object.unexport();
        this._controller = null;
    }

    SetHotspotAsync([enabled], invocation) {
        this._answer(invocation, controller => controller.setHotspot(enabled));
    }

    RefreshAsync(_params, invocation) {
        this._answer(invocation, controller => controller.refresh());
    }

    ReadNetworkAsync(_params, invocation) {
        this._answer(invocation, controller => controller.readNetwork());
    }

    async _answer(invocation, operation) {
        const controller = this._controller;
        try {
            await operation(controller);
            invocation.return_value(new GLib.Variant('(a{sv})', [{
                'state': new GLib.Variant('s', controller.state),
                'phone': new GLib.Variant('s', controller.phone),
                'address': new GLib.Variant('s', controller.address),
                'network-type': new GLib.Variant('s', controller.networkType),
                'signal-level': new GLib.Variant('i', controller.signalLevel),
            }]));
        } catch (e) {
            invocation.return_dbus_error(ERROR_NAME, e.message);
        }
    }
}

/**
 * The other end, with the part of HotspotController's interface that the
 * command uses.
 */
export class RemoteController {
    /**
     * @param {Gio.DBusConnection} connection - session bus
     * @param {Function} onStatus - called with the progress to show
     */
    constructor(connection, onStatus) {
        this._connection = connection;
        this.state = 'unknown';
        this.phone = '';
        this.address = '';
        this.networkType = '';
        this.signalLevel = -1;
        this._signalId = connection.signal_subscribe(SERVICE_NAME, SERVICE_NAME, 'Status',
            OBJECT_PATH, null, Gio.DBusSignalFlags.NONE,
            (...args) => onStatus(args[5].deepUnpack()[0]));
    }

    /**
     * @param {Gio.DBusConnection} connection - session bus
     * @returns {boolean} whether the extension offers its service
     */
    static available(connection) {
        try {
            const reply = connection.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
                'org.freedesktop.DBus', 'NameHasOwner', new GLib.Variant('(s)', [SERVICE_NAME]),
                new GLib.VariantType('(b)'), Gio.DBusCallFlags.NONE, 2000, null);
            return reply.deepUnpack()[0];
        } catch {
            return false;
        }
    }

    setHotspot(enabled) {
        return this._call('SetHotspot', new GLib.Variant('(b)', [enabled]));
    }

    refresh() {
        return this._call('Refresh');
    }

    readNetwork() {
        return this._call('ReadNetwork');
    }

    /** The extension decides how long the link stays. */
    async release() {
    }

    destroy() {
        this._connection.signal_unsubscribe(this._signalId);
    }

    async _call(method, params = null) {
        let reply;
        try {
            reply = await this._connection.call(SERVICE_NAME, OBJECT_PATH, SERVICE_NAME, method,
                params, new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NO_AUTO_START,
                CALL_TIMEOUT_MS, null);
        } catch (e) {
            Gio.DBusError.strip_remote_error(e);
            throw e;
        }
        const [values] = reply.recursiveUnpack();
        this.state = values['state'];
        this.phone = values['phone'];
        this.address = values['address'];
        this.networkType = values['network-type'];
        this.signalLevel = values['signal-level'];
    }
}
