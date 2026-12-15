// SPDX-License-Identifier: GPL-3.0-or-later
//
// Quick Settings toggle for the Wi-Fi hotspot of a phone running EasySpot.

import Gio from 'gi://Gio';
import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {HotspotController, State} from './lib/easyspot.js';

const ICON_NAME = 'network-wireless-hotspot-symbolic';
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
        if (this._controller.busy)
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

        this._indicator = this._addIndicator();
        this._indicator.icon_name = ICON_NAME;
        controller.bind_property_full('state', this._indicator, 'visible',
            GObject.BindingFlags.SYNC_CREATE,
            (binding, state) => [true, state === State.ON], null);

        this.toggle = new HotspotToggle(controller);
        this.quickSettingsItems.push(this.toggle);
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
        Gio.Settings.unbind(this.controller, 'address');
        Gio.Settings.unbind(this.controller, 'linger');
        this.controller.destroy();
        this.controller = null;
        this._settings = null;
    }
}
