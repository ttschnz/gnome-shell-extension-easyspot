#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Connects to EasySpot on a paired phone over classic Bluetooth (RFCOMM) and
# relays its messages, one JSON object per line: from the phone to stdout, from
# stdin to the phone. GJS cannot open Bluetooth sockets itself.
#
#   link.py [--adapter ADDRESS] [--timeout SECONDS] PHONE_ADDRESS
#
# It asks the phone for the channel every time (SDP) and leaves the link to the
# kernel, so it depends on nothing BlueZ remembers about the phone except the
# pairing. If the phone forgot that, connecting makes it ask to pair again: the
# line {"type": "pairing"} then says that it waits for the user.
#
# It ends when stdin closes or the link drops. If it cannot connect or
# loses the link, the last line on stderr is {"error": CODE, "detail": TEXT}:
#
#   adapter      no Bluetooth adapter, or it is off
#   unreachable  the phone does not answer: out of range, or its Bluetooth off
#   no-service   the phone answers, but EasySpot is not listening on it
#   not-paired   the phone forgot the pairing, and was not paired again
#   busy         another program on this computer uses the link
#   lost         the link dropped after it was up
#   failed       anything else

import argparse
import errno
import fcntl
import json
import os
import select
import socket
import struct
import sys
import time
import uuid

# RFCOMM service of the EasySpot app (ClassicServer.kt)
SERVICE_UUID = uuid.UUID('b3c1f0a4-6f0e-4d0b-9a53-5b1d6a7c2e10')

SDP_PSM = 1
RFCOMM_PROTOCOL = 0x0003
PROTOCOL_DESCRIPTOR_LIST = 0x0004
BLUETOOTH_BASE = uuid.UUID('00000000-0000-1000-8000-00805f9b34fb').int

SOL_BLUETOOTH = 274
BT_SECURITY = 4
BT_SECURITY_MEDIUM = 2  # encrypted, with the key from pairing

# One page (the radio calling the phone) gives up after about 5 s.
ATTEMPT_TIMEOUT = 12
# With a valid pairing, the service connects in less than a second once the phone
# answered: later than this, the phone asks its user to pair again.
PAIRING_HINT_DELAY = 4
PAIRING_TIMEOUT = 60
# Pause before the next try. Many errors are a link being torn down or set up
# by someone else at the same time, and are gone a moment later.
RETRY_DELAYS = (0.3, 0.7, 1.5, 2.5)
# EasySpot may just be starting on the phone
SERVICE_TRIES = 3


class LinkError(Exception):
    def __init__(self, code, detail, retry=True):
        super().__init__(detail)
        self.code = code
        self.retry = retry


def classify(error, what):
    """The LinkError for an OSError of a Bluetooth socket."""
    number = error.errno
    if isinstance(error, TimeoutError) and number is None:
        return LinkError('unreachable', f'{what}: no answer')
    detail = f'{what}: {error.strerror or error}'
    if number in (errno.EHOSTUNREACH, errno.ENODEV, errno.ENETDOWN, errno.EAFNOSUPPORT,
                  errno.EPROTONOSUPPORT, errno.ENETUNREACH):
        # No adapter that is up. It may be coming back from suspend.
        return LinkError('adapter', detail)
    if number in (errno.EHOSTDOWN, errno.ETIMEDOUT):
        return LinkError('unreachable', detail)
    if number in (errno.EACCES, errno.EBADE, errno.EPERM, errno.EKEYREJECTED):
        # Not again: the phone would ask its user each time.
        return LinkError('not-paired', detail, retry=False)
    if number == errno.ECONNREFUSED:
        return LinkError('no-service', detail)
    if number == errno.EBUSY:
        return LinkError('busy', detail)
    return LinkError('failed', detail)


def parse_element(data, offset=0):
    """Parses one SDP data element: (type, value, offset after it)."""
    header = data[offset]
    kind, size = header >> 3, header & 7
    offset += 1
    if kind == 0:
        return kind, None, offset
    if size < 5:
        length = 1 << size
    else:
        width = 1 << (size - 5)
        length = int.from_bytes(data[offset:offset + width], 'big')
        offset += width
    raw = data[offset:offset + length]
    if len(raw) != length:
        raise ValueError('truncated SDP data')
    offset += length
    if kind in (6, 7):  # sequence, alternative
        items, position = [], 0
        while position < length:
            item_kind, value, position = parse_element(raw, position)
            items.append((item_kind, value))
        return kind, items, offset
    if kind == 3:
        number = int.from_bytes(raw, 'big')
        return kind, number if length == 16 else (number << 96) + BLUETOOTH_BASE, offset
    if kind == 1:
        return kind, int.from_bytes(raw, 'big'), offset
    return kind, raw, offset


def find_channel(attributes):
    """The RFCOMM channel in an SDP attribute list response, or None."""
    rfcomm = (RFCOMM_PROTOCOL << 96) + BLUETOOTH_BASE

    def search(items):
        if len(items) >= 2 and items[0] == (3, rfcomm) and items[1][0] == 1:
            return items[1][1]
        for kind, value in items:
            if kind in (6, 7):
                channel = search(value)
                if channel is not None:
                    return channel
        return None

    kind, records, _ = parse_element(attributes)
    return search(records) if kind == 6 else None


def query_request(transaction, service, continuation=b''):
    """A ServiceSearchAttributeRequest for the service's protocols."""
    pattern = bytes([0x35, 17, 0x1c]) + service.bytes
    wanted = bytes([0x35, 3, 0x09]) + struct.pack('>H', PROTOCOL_DESCRIPTOR_LIST)
    body = (pattern + struct.pack('>H', 0xffff) + wanted +
            bytes([len(continuation)]) + continuation)
    return struct.pack('>BHH', 0x06, transaction, len(body)) + body


def query_channel(sock, service):
    """Asks the phone's SDP server for the service's RFCOMM channel."""
    attributes, continuation = b'', b''
    for transaction in range(1, 65):
        sock.send(query_request(transaction, service, continuation))
        reply = sock.recv(65535)
        if len(reply) < 7:
            raise LinkError('failed', 'SDP: the phone closed the connection')
        pdu, answered, _ = struct.unpack('>BHH', reply[:5])
        if pdu != 0x07 or answered != transaction:
            raise LinkError('failed', f'SDP: unexpected answer {reply[:7].hex()}')
        count = struct.unpack('>H', reply[5:7])[0]
        attributes += reply[7:7 + count]
        rest = reply[7 + count:]
        continuation = rest[1:1 + rest[0]] if rest else b''
        if not continuation:
            break
    try:
        return find_channel(attributes)
    except (ValueError, IndexError) as error:
        raise LinkError('failed', f'SDP: {error}') from error


def open_socket(kind, protocol, adapter, port, timeout):
    sock = socket.socket(socket.AF_BLUETOOTH, kind, protocol)
    try:
        sock.settimeout(timeout)
        if adapter:
            sock.bind((adapter, port))
    except BaseException:
        sock.close()
        raise
    return sock


def connect_service(sock, address, channel):
    """Connects to a phone that just answered, waiting for a new pairing."""
    sock.setblocking(False)
    number = sock.connect_ex((address, channel))
    if number == errno.EINPROGRESS:
        if not select.select([], [sock], [], PAIRING_HINT_DELAY)[1]:
            print(json.dumps({'type': 'pairing'}), flush=True)
            if not select.select([], [sock], [], PAIRING_TIMEOUT)[1]:
                raise LinkError('not-paired', 'nobody accepted the pairing', retry=False)
            number = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
            if number:
                raise LinkError('not-paired', f'pairing: {os.strerror(number)}', retry=False)
        else:
            number = sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
    if number:
        raise OSError(number, os.strerror(number))


def connect_once(address, adapter, timeout):
    """One try: finds the channel, then connects to it."""
    step = 'SDP'
    try:
        with open_socket(socket.SOCK_SEQPACKET, socket.BTPROTO_L2CAP, adapter, 0, timeout) as sdp:
            sdp.connect((address, SDP_PSM))
            channel = query_channel(sdp, SERVICE_UUID)
            if channel is None:
                raise LinkError('no-service', 'EasySpot is not listening')
            # Connected before SDP closes, so the link stays up in between.
            step = f'RFCOMM channel {channel}'
            sock = open_socket(socket.SOCK_STREAM, socket.BTPROTO_RFCOMM, adapter, 0, timeout)
            try:
                sock.setsockopt(SOL_BLUETOOTH, BT_SECURITY, struct.pack('BB', BT_SECURITY_MEDIUM, 0))
                connect_service(sock, address, channel)
            except BaseException:
                sock.close()
                raise
            return sock
    except OSError as error:
        raise classify(error, step) from error


def connect(address, adapter, timeout, sleep=time.sleep, clock=time.monotonic):
    """Connects, trying again while the time allows."""
    deadline = clock() + timeout
    missing = 0
    for delay in (*RETRY_DELAYS, *[RETRY_DELAYS[-1]] * 100):
        try:
            return connect_once(address, adapter,
                                max(1, min(ATTEMPT_TIMEOUT, deadline - clock())))
        except LinkError as error:
            missing += error.code == 'no-service'
            if not error.retry or missing >= SERVICE_TRIES or clock() + delay >= deadline:
                raise
        sleep(delay)
    raise LinkError('failed', 'gave up')


def lock(address, deadline):
    """One program at a time: the phone takes one link per computer."""
    directory = os.environ.get('XDG_RUNTIME_DIR') or '/tmp'
    name = f'easyspot-{address.replace(":", "")}-{os.getuid()}.lock'
    handle = os.open(os.path.join(directory, name),
                     os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    while True:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return handle
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise LinkError('busy', 'another program uses the link') from None
            time.sleep(0.1)


def relay(sock):
    """Copies both ways until stdin closes (normal) or the link drops."""
    sock.setblocking(True)
    stdin, stdout = sys.stdin.fileno(), sys.stdout.fileno()
    while True:
        # A dropped link shows as readable, with an error or end of file.
        readable, _, _ = select.select([sock, stdin], [], [])
        if sock in readable:
            try:
                data = sock.recv(4096)
            except OSError as error:
                raise LinkError('lost', str(error.strerror or error)) from error
            if not data:
                raise LinkError('lost', 'closed by the phone')
            while data:
                data = data[os.write(stdout, data):]
        if stdin in readable:
            data = os.read(stdin, 4096)
            if not data:
                return
            try:
                sock.sendall(data)
            except OSError as error:
                raise LinkError('lost', str(error.strerror or error)) from error


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--adapter', default='')
    parser.add_argument('--timeout', type=float, default=25)
    parser.add_argument('address')
    args = parser.parse_args()
    try:
        if not hasattr(socket, 'AF_BLUETOOTH'):
            raise LinkError('failed', 'this Python has no Bluetooth support')
        start = time.monotonic()
        handle = lock(args.address, start + args.timeout)  # noqa: F841 (held until exit)
        # Waiting for the lock counts, but leave time for at least one try.
        left = max(start + args.timeout - time.monotonic(), min(args.timeout, 6))
        with connect(args.address, args.adapter, left) as sock:
            relay(sock)
    except LinkError as error:
        print(json.dumps({'error': error.code, 'detail': str(error)}), file=sys.stderr, flush=True)
        return 1
    except (BrokenPipeError, KeyboardInterrupt):
        return 0  # our user is gone
    return 0


if __name__ == '__main__':
    sys.exit(main())
