{
  lib,
  stdenvNoCC,
  glib,
  gjs,
  dbus,
  makeWrapper,
}:

stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "gnome-shell-extension-easyspot";
  version = "0.2.0";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../src
      ../cli
      ../tests/mock-bluez.js
      ../tests/client.test.js
    ];
  };

  nativeBuildInputs = [
    glib # glib-compile-schemas
    makeWrapper
  ];

  buildPhase = ''
    runHook preBuild
    glib-compile-schemas --strict src/schemas
    runHook postBuild
  '';

  # Drives the BlueZ client and the CLI against a fake BlueZ on a private bus.
  doCheck = true;
  nativeCheckInputs = [
    gjs
    dbus
  ];
  checkPhase = ''
    runHook preCheck
    export HOME=$(mktemp -d) GSETTINGS_BACKEND=memory
    dbus-run-session --config-file=${dbus}/share/dbus-1/session.conf -- \
      gjs -m tests/client.test.js
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    ext=$out/share/gnome-shell/extensions/${finalAttrs.passthru.extensionUuid}
    mkdir -p $ext $out/share/easyspot/cli
    cp -r src/. $ext/
    # The CLI imports ../src/lib and reads ../src/schemas: point src at the extension.
    ln -s $ext $out/share/easyspot/src
    cp cli/easyspot.js $out/share/easyspot/cli/
    makeWrapper ${lib.getExe gjs} $out/bin/easyspot \
      --add-flags "-m $out/share/easyspot/cli/easyspot.js"
    runHook postInstall
  '';

  passthru = {
    extensionUuid = "easyspot@ttschnz.github.io";
    extensionPortalSlug = "easyspot";
  };

  meta = {
    description = "Turn your phone's hotspot on and off from GNOME Quick Settings and show its mobile network, via the EasySpot app";
    homepage = "https://github.com/ttschnz/gnome-shell-extension-easyspot";
    license = lib.licenses.gpl3Plus;
    platforms = lib.platforms.linux;
    mainProgram = "easyspot";
  };
})
