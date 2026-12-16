# EasySpot for GNOME

A GNOME Shell extension that turns your Android phone's Wi-Fi hotspot on and
off from Quick Settings. It talks over Bluetooth to the
[EasySpot](https://github.com/ttschnz/EasySpot) app on the phone, so the phone
can stay in your pocket.

<p>
  <img src="docs/hotspot-on.png" alt="Hotspot toggle in Quick Settings, on" width="320">
  <img src="docs/phone-menu.png" alt="The toggle's menu listing the paired phone" width="320">
</p>

<p>
  <img src="docs/top-bar.png" alt="Top bar showing LTE+ and two of four signal bars" width="210">
</p>

These screenshots come from the VM test, so the phone in them is simulated.

- **Hotspot** toggle in Quick Settings.
- While the hotspot is on, the top bar shows the phone's mobile network, type
  and signal, as if the SIM card were in the laptop. This needs an EasySpot
  version that reports its network, such as ttschnz/EasySpot; with
  others it shows a hotspot icon instead.
- The toggle's menu lists your phones and lets you pick one.
- Follows changes made on the phone while connected.
- `easyspot on|off|toggle|status|network|scan` on the command line, using the
  same code.

Supports GNOME Shell 50 and 51, and BlueZ 5.

## Requirements

- On the phone: EasySpot running, with its Shizuku (or a Shizuku-compatible
  app such as Shizako) set up.
- On the computer: Bluetooth (BlueZ), GNOME Shell 50 or 51, and Python 3.

Use [ttschnz/EasySpot](https://github.com/ttschnz/EasySpot) on the phone, a fork
of [EasySpot](https://github.com/GGORG0/EasySpot) that also serves classic
Bluetooth, and pair the phone in the computer's Bluetooth settings. That is all:
the extension finds it among your paired phones and remembers it.

The original EasySpot works too, over Bluetooth LE only, which is slower and
depends more on the Bluetooth adapter. On first use the phone asks to pair with
the computer. Accept the request. Android sometimes shows it as a notification
rather than a dialog. EasySpot's default "BLE encryption" setting works. Its
optional MITM protection needs passkey pairing, which the extension does not
support yet.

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

The package also provides the `easyspot` command. With the original EasySpot,
set `hardware.bluetooth.settings.General.Experimental = true` as well: BlueZ
then exposes `org.bluez.Bearer.LE1`, and the extension connects and disconnects
only the LE link. This matters if the phone is also connected over classic
Bluetooth, for example for audio.

## Command line

```console
$ easyspot on
Connecting…
Turning on…
Hotspot of Pixel 6a is on
$ easyspot status
on
$ easyspot network
5G 3/4
$ easyspot scan
AA:BB:CC:DD:EE:01  Pixel 6a  (paired, selected)
```

Progress messages go to stderr; `--quiet` hides them. By default `easyspot`
uses the phone selected in the extension; `--device ADDRESS` picks another.
While the extension runs, the command goes through it and uses its connection.

## How it works

### Classic Bluetooth

The app offers an RFCOMM service
(`b3c1f0a4-6f0e-4d0b-9a53-5b1d6a7c2e10`) to paired devices. The phone sends its
hotspot state, mobile network and any problem, such as Shizuku not running, as
lines of JSON, when the computer connects and whenever they change. It answers
a request to turn the hotspot on or off once that is done, or with the reason it
is not. The messages are described in
[the app's README](https://github.com/ttschnz/EasySpot#classic-bluetooth-api).

GJS cannot open Bluetooth sockets, so a small Python helper
(`src/lib/link.py`) connects and relays the messages. It asks the phone for the
service's channel on every connection and leaves the link to the kernel. The
only thing it needs from BlueZ is the pairing: not whether the phone is
connected, not which services it had the last time. Connecting takes about a
second. If it fails, the helper tries again for up to 16 seconds, which covers
an adapter that restarts after suspend. A request whose link drops is sent once
more over a new one.

The extension keeps the link for `linger-time` seconds (default 30), or while
the hotspot is on, to show the phone's network. If it drops meanwhile, the
extension connects again after 5 s, 15 s, 30 s, 1, 2 and 5 minutes, and at once
when Bluetooth comes back. The phone takes one link per computer, so the
`easyspot` command asks a running extension over the session bus
(`io.github.ttschnz.EasySpot`).

Opening Quick Settings re-reads the state if it is older than 30 seconds.

### Bluetooth LE

The extension uses LE if the phone is not paired over classic Bluetooth, if its
app does not offer the service above but advertises over LE, or without
Python.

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

#### The phone's network

Versions 1.5.0-fork.8 and later of [ttschnz/EasySpot](https://github.com/ttschnz/EasySpot)
have a second characteristic in the same service,
`d14b185a-14ad-4470-a3b9-76b2ac5a9822` (read, notify). Its value is four
bytes: a format version (1), the signal level from 0 to 4, Android's network
type and its override network type (5G on top of LTE, for example). Later
versions only append fields. The app only follows its network while a client
subscribes.

If the phone has this characteristic, the extension reads it while the
hotspot is on, subscribes to it and stays connected instead of disconnecting
after `linger-time`. The top bar then shows GNOME's mobile signal icon and the
network type the way Android's status bar shows it (5G+, 5G, LTE+, LTE, H+, H,
3G, E, G). If the link drops, the extension connects again after 5 s, 15 s,
30 s, 1, 2 and 5 minutes, then gives up until the next use. When the hotspot is
turned off, it unsubscribes and disconnects as usual. With older versions of
the app, the extension behaves as before.

## Development

```console
$ nix build             # builds the package; runs the client tests
$ nix flake check -L    # also boots GNOME in a VM and drives the toggle
```

There are three test suites. Two run against `tests/mock-bluez.js`, a fake
BlueZ that behaves like BlueZ 5.86 for one phone running EasySpot. By default
it simulates an app without the network characteristic, so the tests that do
not set `EASYSPOT_MOCK_NETWORK=1` also check that older apps keep working:

- **Helper tests** (`tests/test_link.py`): how the helper finds the channel and
  tries again.
- **Client tests** (`tests/client.test.js`): the library and the CLI on a
  private D-Bus session. Classic Bluetooth goes through the real helper to a
  simulated phone in the test. Run them quickly with:
  `nix develop -c dbus-run-session -- gjs -m tests/client.test.js`.
- **VM test** (`tests/gnome.nix`): a GNOME session in a NixOS VM, with the
  fake BlueZ on the system bus. It enables the extension through a dconf
  profile, then clicks the toggle, checks pairing and the stored phone, checks
  the phone's network in the top bar, follows a change made on the phone and
  uses the CLI. Screenshots end up in
  `result/`. It runs GNOME 50 from the flake's nixpkgs (26.05); for GNOME 51:
  `nix build .#checks.x86_64-linux.gnome --override-input nixpkgs github:NixOS/nixpkgs/nixos-26.11`.

## License

GPL-3.0-or-later, like EasySpot.
