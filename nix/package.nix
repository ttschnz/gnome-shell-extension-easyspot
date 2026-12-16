{
  lib,
  stdenvNoCC,
  glib,
  gjs,
  dbus,
  python3,
  makeWrapper,
}:

stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "gnome-shell-extension-easyspot";
  version = "0.3.0";

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../src
      ../cli
      ../tests/mock-bluez.js
      ../tests/client.test.js
      ../tests/fake_link.py
      ../tests/test_link.py
    ];
  };

  nativeBuildInputs = [
    glib # glib-compile-schemas
    makeWrapper
  ];

  # The helper for classic Bluetooth: GNOME Shell has no python3 in its PATH.
  postPatch = ''
    substituteInPlace src/lib/classic.js \
      --replace-fail "['python3'," "['${lib.getExe python3}',"
  '';

  buildPhase = ''
    runHook preBuild
    glib-compile-schemas --strict src/schemas
    runHook postBuild
  '';

  # Drives the library and the CLI against a fake BlueZ on a private bus and a
  # simulated phone.
  doCheck = true;
  nativeCheckInputs = [
    gjs
    dbus
    python3
  ];
  checkPhase = ''
    runHook preCheck
    export HOME=$(mktemp -d) GSETTINGS_BACKEND=memory
    python3 tests/test_link.py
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
