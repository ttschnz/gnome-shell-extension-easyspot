{
  description = "EasySpot for GNOME: turn your phone's hotspot on and off from Quick Settings";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # Adds pkgs.gnomeExtensions.easyspot (extension + `easyspot` CLI).
      overlays.default = final: prev: {
        gnomeExtensions = prev.gnomeExtensions // {
          easyspot = final.callPackage ./nix/package.nix { };
        };
      };

      packages = forAllSystems (pkgs: rec {
        easyspot = pkgs.callPackage ./nix/package.nix { };
        default = easyspot;
      });

      checks = forAllSystems (
        pkgs:
        let
          system = pkgs.stdenv.hostPlatform.system;
        in
        {
          # Building the package runs the BlueZ client tests.
          package = self.packages.${system}.default;
        }
        // lib.optionalAttrs (system == "x86_64-linux") {
          # GNOME session in a VM, with a fake BlueZ on the system bus.
          gnome = pkgs.testers.runNixOSTest (import ./tests/gnome.nix { inherit self; });
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.gjs
            pkgs.dbus
            pkgs.glib
            pkgs.python3
          ];
        };
      });
    };
}
