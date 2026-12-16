# A GNOME session with the extension enabled through a dconf profile (like
# a NixOS configuration would), and a fake BlueZ on the system bus standing in
# for the phone. Drives the Quick Settings toggle and takes screenshots.
{ self }:
{ pkgs, lib, ... }:
let
  uuid = "easyspot@ttschnz.github.io";
  identityAddress = "AA:BB:CC:DD:EE:01";
in
{
  name = "easyspot-gnome";

  # The node applies the overlay itself, as a NixOS configuration would.
  node.pkgsReadOnly = false;

  nodes.machine =
    { pkgs, ... }:
    {
      users.users.alice = {
        isNormalUser = true;
        uid = 1000;
        password = "foobar";
      };

      nixpkgs.overlays = [ self.overlays.default ];

      services.xserver.enable = true;
      services.displayManager.gdm = {
        enable = true;
        debug = true;
      };
      services.displayManager.autoLogin = {
        enable = true;
        user = "alice";
      };
      services.desktopManager.gnome = {
        enable = true;
        debug = true;
      };

      environment.systemPackages = [
        pkgs.gnomeExtensions.easyspot
        # Prints the JSON value of a JS expression evaluated in GNOME Shell.
        (pkgs.writeShellScriptBin "shell-eval" ''
          set -o pipefail
          ${pkgs.systemd}/bin/busctl --user --json=short call org.gnome.Shell \
            /org/gnome/Shell org.gnome.Shell Eval s "$1" |
            ${lib.getExe pkgs.jq} -e -r 'if .data[0] then .data[1] else error(.data[1]) end'
        '')
      ];

      programs.dconf.profiles.user.databases = [
        {
          settings."org/gnome/shell".enabled-extensions = [ uuid ];
        }
      ];

      # The fake BlueZ replaces bluetoothd.
      hardware.bluetooth.enable = lib.mkForce false;
      services.dbus.packages = [
        (pkgs.writeTextDir "share/dbus-1/system.d/mock-bluez.conf" ''
          <!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-BUS Bus Configuration 1.0//EN"
            "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
          <busconfig>
            <policy user="root"><allow own="org.bluez"/></policy>
            <policy context="default"><allow send_destination="org.bluez"/></policy>
          </busconfig>
        '')
      ];
      systemd.services.mock-bluez = {
        wantedBy = [ "multi-user.target" ];
        before = [ "display-manager.service" ];
        environment = {
          EASYSPOT_MOCK_BUS = "system";
          EASYSPOT_MOCK_REQUIRE_PAIRING = "1";
          # An app that reports the phone's network (5G, 3 of 4 bars)
          EASYSPOT_MOCK_NETWORK = "1";
        };
        serviceConfig = {
          Type = "dbus";
          BusName = "org.bluez";
          ExecStart = "${lib.getExe pkgs.gjs} -m ${./mock-bluez.js}";
        };
      };

      # The Eval API used by the test needs unsafe mode.
      systemd.user.services."org.gnome.Shell@".serviceConfig.ExecStart = [
        ""
        "${pkgs.gnome-shell}/bin/gnome-shell --unsafe-mode"
      ];

      virtualisation.memorySize = 2048;
    };

  testScript =
    { nodes, ... }:
    let
      user = nodes.machine.users.users.alice;
      uid = toString user.uid;
    in
    ''
      import json
      import shlex

      bus = "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus"

      def run(command):
          return f"su - ${user.name} -c {shlex.quote(bus + ' ' + command)}"

      def shell_eval(js):
          """Evaluates a JS expression in GNOME Shell and returns its value."""
          out = machine.succeed(run("shell-eval " + shlex.quote(js))).strip()
          return json.loads(out) if out else None

      def shell_is_true(js):
          return run("shell-eval " + shlex.quote(js)) + " | grep -qx true"

      EXT = 'Main.extensionManager.lookup("${uuid}").stateObj'
      TOGGLE = EXT + ".indicator.toggle"
      INDICATOR = EXT + ".indicator"

      def toggle_state():
          return shell_eval(
              "({checked: " + TOGGLE + ".checked, visible: " + TOGGLE + ".visible, "
              + "subtitle: " + TOGGLE + ".subtitle, title: " + TOGGLE + ".title, "
              + "icon: " + INDICATOR + "._indicator.visible, "
              + "signal: " + INDICATOR + "._signalIndicator.visible && "
              + INDICATOR + "._signalIndicator.icon_name, "
              + "type: " + INDICATOR + "._networkLabel.visible && " + INDICATOR + "._networkLabel.text, "
              + "state: " + EXT + ".controller.state, busy: " + EXT + ".controller.busy})")

      def mock(method, *args):
          return machine.succeed(
              "gdbus call --system -d org.bluez -o /org/easyspot/Mock -m org.easyspot.Mock1."
              + method + " " + " ".join(args))

      with subtest("GNOME starts with the extension enabled"):
          machine.wait_for_unit("mock-bluez.service")
          machine.wait_for_unit("display-manager.service")
          machine.wait_for_file("/run/user/${uid}/wayland-0")
          machine.wait_for_unit("default.target", "${user.name}")
          machine.wait_until_succeeds(shell_is_true("!Main.layoutManager._startingUp"))
          machine.send_key("esc")
          info = machine.succeed(run("gnome-extensions info ${uuid}"))
          print(info)
          assert "State: ACTIVE" in info, info

      with subtest("The toggle appears in Quick Settings"):
          machine.wait_until_succeeds(shell_is_true(TOGGLE + ".visible"))
          state = toggle_state()
          print(state)
          assert state["visible"] and state["title"] == "Hotspot", state
          assert not state["checked"] and not state["icon"], state
          shell_eval("Main.panel.statusArea.quickSettings.menu.open()")
          machine.sleep(2)
          machine.screenshot("1-quick-settings")

      with subtest("Clicking the toggle pairs with the phone and turns the hotspot on"):
          shell_eval(TOGGLE + '.emit("clicked", 1)')
          machine.wait_until_succeeds(
              "gdbus call --system -d org.bluez -o /org/easyspot/Mock -m org.easyspot.Mock1.Status"
              + " | grep -q '.hotspot.:true'", timeout=60)
          machine.wait_until_succeeds(
              shell_is_true(TOGGLE + ".checked && !" + EXT + ".controller.busy"), timeout=30)
          machine.wait_until_succeeds(shell_is_true(INDICATOR + "._signalIndicator.visible"), timeout=15)
          state = toggle_state()
          print(state)
          assert state["checked"] and state["subtitle"] == "Pixel 6a", state
          calls = mock("Calls")
          print(calls)
          assert "Device1.Pair" in calls and "WriteValue:1" in calls, calls
          machine.sleep(1)
          machine.screenshot("2-hotspot-on")

      with subtest("The top bar shows the phone's network like a SIM in the laptop"):
          state = toggle_state()
          assert state["signal"] == "network-cellular-signal-good-symbolic", state
          assert state["type"] == "5G" and not state["icon"], state
          mock("SetNetwork", "2", "13", "1")
          machine.wait_until_succeeds(
              shell_is_true(INDICATOR + '._networkLabel.text === "LTE+"'), timeout=15)
          assert toggle_state()["signal"] == "network-cellular-signal-ok-symbolic"
          # Kept connected to follow the network, beyond the 30 s linger time
          machine.sleep(35)
          status = mock("Status")
          assert '"networkNotifying":true' in status, status
          shell_eval("Main.panel.statusArea.quickSettings.menu.close()")
          machine.sleep(1)
          machine.screenshot("3-top-bar")

      with subtest("The paired phone is remembered in the extension's settings"):
          address = machine.succeed(run("dconf read /org/gnome/shell/extensions/easyspot/device-address")).strip()
          assert address == "'${identityAddress}'", address

      with subtest("A change made on the phone shows up"):
          mock("SetHotspot", "false")
          machine.wait_until_succeeds(shell_is_true("!" + TOGGLE + ".checked"), timeout=15)
          state = toggle_state()
          assert not state["icon"] and not state["signal"] and not state["type"], state

      with subtest("The menu lists the phone"):
          shell_eval("Main.panel.statusArea.quickSettings.menu.open()")
          machine.sleep(1)
          shell_eval(TOGGLE + ".menu.open()")
          machine.sleep(1)
          labels = shell_eval(TOGGLE + "._phoneSection._getMenuItems().map(i => i.label.text)")
          print(labels)
          assert labels == ["Any Phone with EasySpot", "Pixel 6a"], labels
          machine.screenshot("4-phone-menu")
          shell_eval(TOGGLE + ".menu.close()")
          shell_eval("Main.panel.statusArea.quickSettings.menu.close()")

      with subtest("The command line client controls the same phone"):
          out = machine.succeed(run("easyspot on"))
          assert out.strip() == "Hotspot of Pixel 6a is on", out
          assert machine.succeed(run("easyspot --quiet status")).strip() == "on"
          assert machine.succeed(run("easyspot --quiet network")).strip() == "LTE+ 2/4"
          machine.wait_until_succeeds(shell_is_true(TOGGLE + ".checked"), timeout=15)
          machine.succeed(run("easyspot off"))

      with subtest("Disabling the extension removes it cleanly"):
          machine.succeed(run("gnome-extensions disable ${uuid}"))
          info = machine.succeed(run("gnome-extensions info ${uuid}"))
          assert "State: INACTIVE" in info, info
          machine.succeed(run("gnome-extensions enable ${uuid}"))
          assert "State: ACTIVE" in machine.succeed(run("gnome-extensions info ${uuid}"))
          errors = machine.succeed("journalctl -b --no-pager | grep -i 'JS ERROR\\|easyspot.*error' || true")
          print(errors)
          assert "easyspot" not in errors.lower(), errors
    '';
}
