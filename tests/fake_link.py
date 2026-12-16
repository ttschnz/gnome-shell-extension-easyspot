#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
#
# The real helper (src/lib/link.py), with its Bluetooth connection replaced by a
# Unix socket to the simulated phone of client.test.js.
#
#   fake_link.py DIRECTORY [link.py's arguments]
#
# DIRECTORY/mode says how the phone answers: "ok", "pairing" (its user has to
# accept the pairing again, which takes a moment), or one of link.py's errors.
# Every try is logged to DIRECTORY/tries.

import os
import socket
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'lib'))

import link  # noqa: E402

directory = sys.argv.pop(1)
link.RETRY_DELAYS = (0.05,)


def connect_once(address, adapter, _timeout):
    with open(os.path.join(directory, 'mode'), encoding='utf-8') as file:
        mode = file.read().strip()
    with open(os.path.join(directory, 'tries'), 'a', encoding='utf-8') as file:
        file.write(f'{address} {adapter} {mode}\n')
    if mode == 'pairing':
        print('{"type": "pairing"}', flush=True)
        time.sleep(0.5)
    elif mode != 'ok':
        raise link.LinkError(mode, 'simulated')
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(os.path.join(directory, 'phone'))
    return sock


link.connect_once = connect_once
sys.exit(link.main())
