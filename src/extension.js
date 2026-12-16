// SPDX-License-Identifier: GPL-3.0-or-later
//
// Quick Settings toggle for the Wi-Fi hotspot of a phone running EasySpot, and
// a top bar indicator: the phone's mobile network (type and signal, like a SIM
// in the laptop) while the hotspot is on, or a hotspot icon when the phone's
// app does not report its network.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {HotspotController, State} from './lib/easyspot.js';
import {ControllerService} from './lib/service.js';

const ICON_NAME = 'network-wireless-hotspot-symbolic';
// GNOME's icons for a mobile broadband modem, by signal level 0-4
const SIGNAL_ICON_NAMES = ['none', 'weak', 'ok', 'good', 'excellent']
    .map(level => `network-cellular-signal-${level}-symbolic`);
// Re-read the state when Quick Settings opens and it is older than this.
const MAX_STATE_AGE_MS = 30 * 1000;

const HotspotToggle = GObject.registerClass(
class HotspotToggle extends QuickMenuToggle {
    _init(controller) {
        super._init({
            title: 'Hotspot',
            iconName: ICON_NAME,
            toggleMode: false,
            menuButtonAccessibleName: 'Open phone hotspot menu',
        });

        this._controller = controller;
        this._pending = null;

        this.menu.setHeader(ICON_NAME, 'Phone Hotspot', 'EasySpot');

        this._phoneSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._phoneSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._scanItem = this.menu.addAction('Search for Phones',
            () => this._controller.scan().catch(() => {}));
        this.menu.addSettingsAction('Bluetooth Settings', 'gnome-bluetooth-panel.desktop');

        controller.connectObject(
            'notify::state', () => this._sync(),
            'notify::busy', () => this._sync(),
            'notify::status', () => this._sync(),
            'notify::phone', () => this._sync(),
            'notify::present', () => this._sync(),
            'notify::available', () => this._sync(),
            'notify::address', () => this._syncPhones(),
            'phones-changed', () => this._syncPhones(),
            this);

        this.connect('clicked', () => this._toggle());
        this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (isOpen)
                this._syncPhones();
        });

        this._sync();
        this._syncPhones();
    }

    _toggle() {
        // Not while busy otherwise: opening Quick Settings reads the state, and
        // a click meanwhile comes next.
        if (this._pending !== null)
            return;
        const enable = this._controller.state !== State.ON;
        this._pending = enable;
        this._sync();
        this._controller.setHotspot(enable).catch(() => {
            // The subtitle shows the error; notify when nobody looks at it.
            if (!Main.panel.statusArea.quickSettings.menu.isOpen)
                Main.notify('Phone hotspot', this._controller.status);
        }).finally(() => {
            this._pending = null;
            this._sync();
        });
    }

    _sync() {
        const c = this._controller;
        this.visible = c.present;
        this.checked = this._pending ?? c.state === State.ON;
        this.subtitle = c.status || (c.available ? c.phone : 'Bluetooth is off') || null;
        this._scanItem.sensitive = c.available && !c.busy;
    }

    _syncPhones() {
        this._phoneSection.removeAll();
        const c = this._controller;
        const phones = c.phones;

        if (phones.length === 0) {
            const placeholder = new PopupMenu.PopupMenuItem(
                c.available ? 'No phone found yet' : 'Turn on Bluetooth to find phones',
                {reactive: false, can_focus: false});
            this._phoneSection.addMenuItem(placeholder);
            return;
        }

        const automatic = new PopupMenu.PopupMenuItem('Any Phone with EasySpot');
        automatic.setOrnament(c.address ? PopupMenu.Ornament.NO_DOT : PopupMenu.Ornament.DOT);
        automatic.connect('activate', () => (c.address = ''));
        this._phoneSection.addMenuItem(automatic);

        for (const phone of phones) {
            const item = new PopupMenu.PopupMenuItem(phone.name);
            item.setOrnament(phone.address === c.address
                ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NO_DOT);
            item.connect('activate', () => {
                c.address = phone.address;
                c.refresh().catch(() => {});
            });
            this._phoneSection.addMenuItem(item);
        }
    }
});

const HotspotIndicator = GObject.registerClass(
class HotspotIndicator extends SystemIndicator {
    _init(controller) {
        super._init();

        this._controller = controller;

        // Hotspot on, the phone's network unknown
        this._indicator = this._addIndicator();
        this._indicator.icon_name = ICON_NAME;

        // Hotspot on: the phone's network type and signal, as on the phone
        this._networkLabel = new St.Label({
            style_class: 'easyspot-network-type',
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._networkLabel);
        this._signalIndicator = this._addIndicator();

        controller.connectObject(
            'notify::state', () => this._sync(),
            'notify::signal-level', () => this._sync(),
            'notify::network-type', () => this._sync(),
            this);
        this._sync();

        this.toggle = new HotspotToggle(controller);
        this.quickSettingsItems.push(this.toggle);
    }

    _sync() {
        const c = this._controller;
        const on = c.state === State.ON;
        const network = on && c.signalLevel >= 0;
        this._indicator.visible = on && !network;
        this._signalIndicator.visible = network;
        this._signalIndicator.icon_name = SIGNAL_ICON_NAMES[Math.max(c.signalLevel, 0)];
        this._networkLabel.text = c.networkType;
        this._networkLabel.visible = network && c.networkType !== '';
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class EasySpotExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this.controller = new HotspotController({
            connection: Gio.DBus.system,
            address: this._settings.get_string('device-address'),
            linger: this._settings.get_uint('linger-time'),
        });
        this._settings.bind('device-address', this.controller, 'address',
            Gio.SettingsBindFlags.DEFAULT);
        this._settings.bind('linger-time', this.controller, 'linger',
            Gio.SettingsBindFlags.GET);
        this.controller.start().catch(e => console.error(`EasySpot: ${e.message}`));
        this._service = new ControllerService(this.controller);

        this.indicator = new HotspotIndicator(this.controller);
        const quickSettings = Main.panel.statusArea.quickSettings;
        quickSettings.addExternalIndicator(this.indicator);
        quickSettings.menu.connectObject('open-state-changed', (menu, isOpen) => {
            if (isOpen)
                this.controller.refreshIfStale(MAX_STATE_AGE_MS)?.catch(() => {});
        }, this);
    }

    disable() {
        Main.panel.statusArea.quickSettings.menu.disconnectObject(this);
        this.indicator.destroy();
        this.indicator = null;
        this._service.destroy();
        this._service = null;
        Gio.Settings.unbind(this.controller, 'address');
        Gio.Settings.unbind(this.controller, 'linger');
        this.controller.destroy();
        this.controller = null;
        this._settings = null;
    }
}
