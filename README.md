# EasySpot for GNOME

A GNOME Shell extension that turns your Android phone's Wi-Fi hotspot on and
off from Quick Settings. It talks over Bluetooth LE to the
[EasySpot](https://github.com/GGORG0/EasySpot) app on the phone, so the phone
can stay in your pocket.

<p>
  <img src="docs/hotspot-on.png" alt="Hotspot toggle in Quick Settings, on" width="320">
  <img src="docs/phone-menu.png" alt="The toggle's menu listing the paired phone" width="320">
</p>

These screenshots come from the VM test, so the phone in them is simulated.

- **Hotspot** toggle in Quick Settings; a panel icon while the hotspot is on.
- The toggle's menu lists phones running EasySpot and lets you pick one.
- Follows changes made on the phone while connected.
- `easyspot on|off|toggle|status|scan` on the command line, using the same code.

Supports GNOME Shell 50 and 51, and BlueZ 5.

## Requirements

- On the phone: EasySpot running, with its Shizuku (or a Shizuku-compatible
  app such as Shizako) set up.
- On the computer: Bluetooth (BlueZ) and GNOME Shell 50 or 51.

On first use the phone asks to pair with the computer. Accept the request.
Android sometimes shows it as a notification rather than a dialog. The
extension then remembers the phone. EasySpot's default "BLE encryption"
setting works. Its optional MITM protection needs passkey pairing, which the
extension does not support yet.

## NixOS

The flake provides an overlay that adds `pkgs.gnomeExtensions.easyspot`:

```nix
# flake.nix
inputs.easyspot = {
  url = "github:ttschnz/gnome-shell-extension-easyspot";
  inputs.nixpkgs.follows = "nixpkgs";
};

# in the host's modules
{ nixpkgs.overlays = [ inputs.easyspot.overlays.default ]; }
```

Then install the package and enable the extension:

```nix
environment.systemPackages = [ pkgs.gnomeExtensions.easyspot ];

programs.dconf.profiles.user.databases = [{
  settings."org/gnome/shell".enabled-extensions = [ "easyspot@ttschnz.github.io" ];
}];
```

The package also provides the `easyspot` command. With
`hardware.bluetooth.settings.General.Experimental = true`, BlueZ exposes
`org.bluez.Bearer.LE1`. The extension then connects and disconnects only the
LE link. This matters if the phone is also connected over classic Bluetooth,
for example for audio.

## Command line

```console
$ easyspot on
Searching for phone…
Connecting…
Turning on…
Hotspot of Pixel 6a is on
$ easyspot status
on
$ easyspot scan
AA:BB:CC:DD:EE:01  Pixel 6a  (paired, selected)
```

Progress messages go to stderr; `--quiet` hides them. By default `easyspot`
uses the phone selected in the extension; `--device ADDRESS` picks another.

## How it works

EasySpot exposes one GATT service (`7baad717-1551-45e1-b852-78d20c7211ec`) with
one characteristic (`47436878-5308-40f9-9c29-82c2cb87f595`). Writing `01` or
`00` turns the hotspot on or off. Reading it, or subscribing to its
notifications, gives the current state.

The extension uses BlueZ over D-Bus:

1. **Find the phone.** It uses the paired phone, or searches for one that
   advertises the EasySpot service. Only LE counts: a phone that is also
   connected over classic Bluetooth, for audio for example, lists the service
   there too, but GATT only works over LE. If BlueZ knows the chosen phone only
   over classic Bluetooth, it has no LE keys and cannot recognise the phone's
   private LE address. The extension then uses an unpaired phone that
   advertises EasySpot. Pairing over LE gives that entry the phone's identity
   address; BlueZ keeps the classic entry separately, and the menu lists the
   phone once.
2. **Connect over LE.** It connects while a discovery runs: some controllers
   never connect to a bonded phone with a private address from the passive
   scan the kernel uses otherwise. It then waits for BlueZ to resolve the
   phone's services. With BlueZ's bearer interfaces (5.84 and later,
   `Experimental = true`), it connects and checks the LE link alone:
   `Device1.Connected` also counts the classic link.
3. **Pair if needed.** If a read or write fails with "Not paired", it pairs
   and marks the phone trusted. BlueZ may also pair on its own inside the read
   or write; if that takes more than 3 seconds, the toggle asks you to accept
   the pairing request on the phone. It then stores the phone's identity
   address in the setting `device-address`, because the phone's advertised
   address changes regularly.
4. **Read, write and subscribe.** It reads or writes the characteristic, then
   subscribes to its notifications.
5. **Disconnect when idle.** It disconnects after `linger-time` seconds (default 30).

Opening Quick Settings re-reads the state if it is older than 30 seconds.

## Development

```console
$ nix build             # builds the package; runs the BlueZ client tests
$ nix flake check -L    # also boots GNOME in a VM and drives the toggle
```

There are two test suites, both run against `tests/mock-bluez.js`, a fake
BlueZ that behaves like BlueZ 5.86 for one phone running EasySpot:

- **Client tests** (`tests/client.test.js`): the BlueZ client and the CLI on a
  private D-Bus session. Run them quickly with:
  `nix develop -c dbus-run-session -- gjs -m tests/client.test.js`.
- **VM test** (`tests/gnome.nix`): a GNOME session in a NixOS VM, with the
  fake BlueZ on the system bus. It enables the extension through a dconf
  profile, then clicks the toggle, checks pairing and the stored phone, follows
  a change made on the phone and uses the CLI. Screenshots end up in
  `result/`. It runs GNOME 50 from the flake's nixpkgs (26.05); for GNOME 51:
  `nix build .#checks.x86_64-linux.gnome --override-input nixpkgs github:NixOS/nixpkgs/nixos-26.11`.

## License

GPL-3.0-or-later, like EasySpot.
