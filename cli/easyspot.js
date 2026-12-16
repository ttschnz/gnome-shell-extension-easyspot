// SPDX-License-Identifier: GPL-3.0-or-later
//
// Command-line client: `easyspot on|off|toggle|status|network|scan`. Asks the
// GNOME Shell extension to do it if that is running, as the phone takes one link
// per computer. Otherwise it uses the same code, and the extension's choice of
// phone when its settings schema is installed next to it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {HotspotController, State} from '../src/lib/easyspot.js';
import {RemoteController} from '../src/lib/service.js';

const USAGE = `Usage: easyspot [--device ADDRESS] COMMAND

Controls the Wi-Fi hotspot of an Android phone running EasySpot over
Bluetooth.

Commands:
  on       turn the hotspot on
  off      turn the hotspot off
  toggle   switch the hotspot
  status   print "on" or "off"
  network  print the phone's mobile network type and signal, e.g. "5G 3/4"
  scan     list paired phones, and nearby ones running EasySpot

Options:
  -d, --device ADDRESS  phone to use (default: the one chosen in the
                        GNOME extension, else the first phone found)
  -q, --quiet           do not print progress
  -h, --help            show this help

Pair the phone in Bluetooth settings first. If it is not paired, the phone
asks to pair with this computer on first use: accept it.`;

const SCHEMA_ID = 'org.gnome.shell.extensions.easyspot';

/** The extension's settings, if its schema is installed next to this file. */
function loadSettings() {
    const here = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
    const schemaDir = GLib.build_filenamev([here, '..', 'src', 'schemas']);
    if (!GLib.file_test(GLib.build_filenamev([schemaDir, 'gschemas.compiled']),
        GLib.FileTest.EXISTS))
        return null;
    try {
        const source = Gio.SettingsSchemaSource.new_from_directory(schemaDir,
            Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup(SCHEMA_ID, false);
        return schema ? new Gio.Settings({settings_schema: schema}) : null;
    } catch {
        return null;
    }
}

function parseArgs(argv) {
    const args = {device: null, quiet: false, command: null};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help')
            args.command = 'help';
        else if (arg === '-q' || arg === '--quiet')
            args.quiet = true;
        else if (arg === '-d' || arg === '--device')
            args.device = argv[++i] ?? null;
        else if (arg.startsWith('--device='))
            args.device = arg.slice('--device='.length);
        else if (!args.command)
            args.command = arg;
        else
            return null;
    }
    return args;
}

function createController(args, settings) {
    const onStatus = text => {
        if (!args.quiet)
            printerr(text);
    };
    const address = settings?.get_string('device-address') ?? '';
    if (args.command !== 'scan' &&
        (!args.device || args.device.toUpperCase() === address) &&
        RemoteController.available(Gio.DBus.session))
        return new RemoteController(Gio.DBus.session, onStatus);

    const bus = GLib.getenv('EASYSPOT_BUS') === 'session' ? Gio.DBus.session : Gio.DBus.system;
    const linkCommand = GLib.getenv('EASYSPOT_LINK_COMMAND'); // for the tests
    const controller = new HotspotController({
        connection: bus,
        address: args.device ?? address,
        linger: 1,
        ...linkCommand && {linkCommand: JSON.parse(linkCommand)},
    });
    controller.connect('notify::status', () => {
        if (controller.busy && controller.status)
            onStatus(controller.status);
    });
    return controller;
}

async function run(args) {
    const settings = loadSettings();
    const controller = createController(args, settings);
    try {
        await controller.start?.();
        switch (args.command) {
        case 'on':
        case 'off':
            await controller.setHotspot(args.command === 'on');
            print(`Hotspot of ${controller.phone} is ${controller.state}`);
            break;
        case 'toggle': {
            await controller.refresh();
            await controller.setHotspot(controller.state !== State.ON);
            print(`Hotspot of ${controller.phone} is ${controller.state}`);
            break;
        }
        case 'status':
            await controller.refresh();
            print(controller.state);
            break;
        case 'network':
            await controller.readNetwork();
            print(`${controller.networkType || 'No service'} ${controller.signalLevel}/4`);
            break;
        case 'scan':
            await controller.scan();
            for (const phone of controller.phones) {
                const flags = [phone.paired ? 'paired' : 'not paired'];
                if (phone.address === controller.address)
                    flags.push('selected');
                print(`${phone.address}  ${phone.name}  (${flags.join(', ')})`);
            }
            if (controller.phones.length === 0) {
                printerr('No phone found');
                return 1;
            }
            break;
        }
        // Share a newly paired phone with the extension.
        if (settings && !args.device && controller.address &&
            settings.get_string('device-address') !== controller.address)
            settings.set_string('device-address', controller.address);
        return 0;
    } finally {
        await controller.release().catch(() => {});
        controller.destroy();
        Gio.Settings.sync();
    }
}

const args = parseArgs(System.programArgs);
let exitCode = 0;
const COMMANDS = ['on', 'off', 'toggle', 'status', 'network', 'scan', 'help'];
if (!args || !args.command || !COMMANDS.includes(args.command)) {
    printerr(USAGE);
    exitCode = 2;
} else if (args.command === 'help') {
    print(USAGE);
} else {
    const loop = new GLib.MainLoop(null, false);
    run(args).then(code => {
        exitCode = code;
    }, error => {
        printerr(`easyspot: ${error.message}`);
        exitCode = 1;
    }).finally(() => loop.quit());
    await loop.runAsync();
}
System.exit(exitCode);
