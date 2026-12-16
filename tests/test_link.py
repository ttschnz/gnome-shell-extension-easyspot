#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Unit tests of src/lib/link.py: python3 tests/test_link.py

import errno
import os
import socket
import struct
import sys
import unittest
import uuid

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'lib'))

import link  # noqa: E402


def uuid16(value):
    return bytes([0x19]) + struct.pack('>H', value)


def sequence(*items):
    body = b''.join(items)
    return bytes([0x35, len(body)]) + body


def attributes(channel):
    """The answer for a service with a protocol list, as Android sends it."""
    protocols = sequence(sequence(uuid16(0x0100)), sequence(uuid16(0x0003), bytes([0x08, channel])))
    return sequence(sequence(bytes([0x09, 0x00, 0x04]), protocols))


class FakeSdp:
    """Answers in pieces of the given size, like a phone with a small MTU."""

    def __init__(self, data, size=1000):
        self.data, self.size, self.requests, self.position = data, size, [], 0

    def send(self, request):
        self.requests.append(request)

    def recv(self, _length):
        transaction = self.requests[-1][1:3]
        part = self.data[self.position:self.position + self.size]
        self.position += self.size
        more = b'\x02\xab\xcd' if self.position < len(self.data) else b'\x00'
        body = struct.pack('>H', len(part)) + part + more
        return b'\x07' + transaction + struct.pack('>H', len(body)) + body


class Sdp(unittest.TestCase):
    def test_finds_the_channel(self):
        self.assertEqual(link.query_channel(FakeSdp(attributes(12)), link.SERVICE_UUID), 12)

    def test_joins_an_answer_in_pieces(self):
        sdp = FakeSdp(attributes(12), size=5)
        self.assertEqual(link.query_channel(sdp, link.SERVICE_UUID), 12)
        self.assertGreater(len(sdp.requests), 2)
        self.assertTrue(sdp.requests[1].endswith(b'\x02\xab\xcd'))

    def test_service_missing(self):
        self.assertIsNone(link.query_channel(FakeSdp(sequence()), link.SERVICE_UUID))

    def test_rejects_garbage(self):
        with self.assertRaises(link.LinkError):
            link.query_channel(FakeSdp(b'\x35\x20\x09'), link.SERVICE_UUID)

    def test_asks_for_the_service(self):
        request = link.query_request(1, uuid.UUID(int=5))
        self.assertIn(uuid.UUID(int=5).bytes, request)
        self.assertEqual(struct.unpack('>H', request[3:5])[0], len(request) - 5)


class Classify(unittest.TestCase):
    def test_codes(self):
        for number, code in ((errno.EHOSTDOWN, 'unreachable'), (errno.ETIMEDOUT, 'unreachable'),
                             (errno.EHOSTUNREACH, 'adapter'), (errno.ECONNREFUSED, 'no-service'),
                             (errno.EACCES, 'not-paired'), (errno.EBUSY, 'busy'),
                             (errno.ECONNRESET, 'failed')):
            error = OSError(number, os.strerror(number))
            self.assertEqual(link.classify(error, 'x').code, code, os.strerror(number))
        self.assertEqual(link.classify(socket.timeout('timed out'), 'x').code, 'unreachable')


class Connect(unittest.TestCase):
    """Retries, with a simulated clock."""

    def run_with(self, outcomes, timeout=25, duration=0.5):
        now = [0.0]
        tries = []

        def connect_once(_address, _adapter, _timeout):
            tries.append(now[0])
            now[0] += duration
            outcome = outcomes[min(len(tries), len(outcomes)) - 1]
            if isinstance(outcome, str):
                raise link.LinkError(outcome, 'test')
            return outcome

        def sleep(seconds):
            now[0] += seconds

        original, link.connect_once = link.connect_once, connect_once
        try:
            return link.connect('A', '', timeout, sleep, lambda: now[0]), tries
        except link.LinkError as error:
            return error.code, tries
        finally:
            link.connect_once = original

    def test_tries_again_after_passing_errors(self):
        result, tries = self.run_with(['busy', 'adapter', 'failed', 'unreachable', 1])
        self.assertEqual((result, len(tries)), (1, 5))

    def test_gives_up_in_time(self):
        result, tries = self.run_with(['unreachable'], timeout=16, duration=5.1)
        self.assertEqual(result, 'unreachable')
        self.assertEqual(len(tries), 3)

    def test_service_may_be_starting(self):
        self.assertEqual(self.run_with(['no-service', 'no-service', 1])[0], 1)

    def test_does_not_insist_on_a_missing_service(self):
        result, tries = self.run_with(['no-service'])
        self.assertEqual((result, len(tries)), ('no-service', 3))


if __name__ == '__main__':
    unittest.main()
