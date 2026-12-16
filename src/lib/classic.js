// SPDX-License-Identifier: GPL-3.0-or-later
//
// A link to EasySpot on a paired phone over classic Bluetooth, through the
// helper link.py. The phone sends its state when the link is up and whenever it
// changes, and answers requests once they are done. The messages are described
// in the app's README (ttschnz/EasySpot, "Classic Bluetooth API").

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');

const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
/** The helper. The Nix package replaces python3 with its full path. */
export const LINK_COMMAND = ['python3', '-B', GLib.build_filenamev([HERE, 'link.py'])];

// The phone tries twice, and waits for the hotspot each time.
const REQUEST_TIMEOUT_MS = 75000;
// Beyond its own timeout, the helper hangs.
const HELPER_GRACE_MS = 8000;
// How long the helper waits for the user to pair the phone again, and more
const PAIRING_TIMEOUT_MS = 70000;

/**
 * Why the link failed. The code is one of link.py's, or "helper" when the
 * helper itself does not work, or "timeout".
 */
export class LinkError extends Error {
    constructor(code, detail) {
        super(detail);
        this.name = 'LinkError';
        this.code = code;
    }
}

export class ClassicLink {
    /**
     * @param {object} params - parameters
     * @param {string} params.address - the phone's Bluetooth address
     * @param {string} params.adapter - address of the adapter it is paired with
     * @param {string[]} [params.command] - the helper
     * @param {Function} params.onState - called with every state message
     * @param {Function} params.onClosed - called once when an open link ends
     * @param {Function} [params.onPairing] - called when the phone asks its
     *   user to pair again
     */
    constructor({address, adapter, command = LINK_COMMAND, onState, onClosed, onPairing}) {
        this.address = address;
        this._adapter = adapter;
        this._command = command;
        this._onState = onState;
        this._onClosed = onClosed;
        this._onPairing = onPairing;
        /** The last state message; null before the first. */
        this.state = null;
        this._process = null;
        this._stdin = null;
        this._error = null;
        this._closing = false;
        this._ended = false;
        this._requests = new Map();
        this._nextId = 1;
        this._waiters = new Set();
    }

    /** Whether the link is up. */
    get connected() {
        return this.state !== null && !this._closing && !this._ended;
    }

    /**
     * Connects; resolves once the phone sent its state. One use per object.
     *
     * @param {number} timeoutMs - how long to keep trying
     */
    async open(timeoutMs) {
        const argv = [...this._command, '--timeout', `${timeoutMs / 1000}`];
        if (this._adapter)
            argv.push('--adapter', this._adapter);
        argv.push(this.address);
        try {
            this._process = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            this._ended = true;
            throw new LinkError('helper', e.message);
        }
        this._stdin = this._process.get_stdin_pipe();
        this._run().catch(e => console.error(`EasySpot: ${e.message}`));
        try {
            await this.waitFor(() => true, timeoutMs + HELPER_GRACE_MS);
        } catch (e) {
            this.close();
            this._process.force_exit();
            throw e;
        }
    }

    /**
     * Resolves once the phone's state fulfils the predicate; also checks the
     * last one.
     *
     * @param {function(object): boolean} predicate - of a state message
     * @param {number} timeoutMs - how long to wait
     * @returns {Promise<object>} that state message
     */
    waitFor(predicate, timeoutMs) {
        return this._pending(this._waiters, timeoutMs, waiter => {
            waiter.check = () => {
                if (this.state && predicate(this.state))
                    waiter.resolve(this.state);
            };
            waiter.check();
        });
    }

    /**
     * Turns the hotspot on or off; resolves once the phone did.
     *
     * @param {boolean} enabled - target state
     * @returns {Promise<object>} the phone's result message
     */
    setHotspot(enabled) {
        const id = this._nextId++;
        const message = {type: 'set', id, hotspot: enabled};
        const requests = {
            add: request => this._requests.set(id, request),
            delete: () => this._requests.delete(id),
        };
        return this._pending(requests, REQUEST_TIMEOUT_MS, () => this._send(message));
    }

    /** Ends the link. Its onClosed is not called. */
    close() {
        if (this._closing)
            return;
        this._closing = true;
        // The helper ends when its stdin does.
        this._stdin?.close_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
            try {
                stream.close_finish(result);
            } catch {
                // It ended before.
            }
        });
        this._failAll(new LinkError('lost', 'closed'));
    }

    /**
     * A promise that also fails when the link ends or the time is up.
     *
     * @param {object} set - where it is kept meanwhile
     * @param {number} timeoutMs - how long it may take
     * @param {Function} start - called with its {resolve, reject}
     */
    _pending(set, timeoutMs, start) {
        return new Promise((resolve, reject) => {
            if (this._ended || this._closing) {
                reject(this._error ?? new LinkError('lost', 'closed'));
                return;
            }
            const entry = {};
            let timer = 0;
            const stopTimer = () => {
                if (timer)
                    GLib.source_remove(timer);
                timer = 0;
            };
            entry.setTimeout = ms => {
                stopTimer();
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                    timer = 0;
                    set.delete(entry);
                    reject(new LinkError('timeout', 'the phone does not answer'));
                    return GLib.SOURCE_REMOVE;
                });
            };
            entry.setTimeout(timeoutMs);
            const settle = callback => value => {
                stopTimer();
                set.delete(entry);
                callback(value);
            };
            entry.resolve = settle(resolve);
            entry.reject = settle(reject);
            set.add(entry);
            start(entry);
        });
    }

    _send(message) {
        const line = new TextEncoder().encode(`${JSON.stringify(message)}\n`);
        // Short enough to be written at once. If the helper is gone, the end
        // of its output says why.
        this._stdin.write_bytes_async(new GLib.Bytes(line), GLib.PRIORITY_DEFAULT, null)
            .catch(() => {});
    }

    async _run() {
        const lines = pipe => new Gio.DataInputStream({base_stream: pipe});
        const each = async (stream, callback) => {
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const [line] = await stream.read_line_async(GLib.PRIORITY_DEFAULT, null);
                if (line === null)
                    return;
                callback(new TextDecoder().decode(line));
            }
        };
        let lastError = '';
        await Promise.all([
            each(lines(this._process.get_stdout_pipe()), line => this._onLine(line)),
            each(lines(this._process.get_stderr_pipe()), line => (lastError = line)),
        ]).catch(e => (lastError = e.message));
        await this._process.wait_async(null).catch(() => {});
        this._onEnded(lastError);
    }

    _onLine(line) {
        let message = null;
        try {
            message = JSON.parse(line);
        } catch {
            // Not for us
        }
        if (message?.type === 'state') {
            this.state = message;
            if (this._closing)
                return;
            this._onState(message);
            for (const waiter of [...this._waiters])
                waiter.check();
        } else if (message?.type === 'result') {
            this._requests.get(message.id)?.resolve(message);
        } else if (message?.type === 'pairing' && !this._closing) {
            for (const waiter of this._waiters)
                waiter.setTimeout(PAIRING_TIMEOUT_MS);
            this._onPairing?.();
        }
    }

    _onEnded(lastError) {
        const wasConnected = this.connected;
        this._ended = true;
        try {
            const {error, detail} = JSON.parse(lastError);
            this._error = new LinkError(error, detail);
        } catch {
            // Not one of its errors: it did not even start, or crashed.
            this._error = new LinkError(wasConnected ? 'lost' : 'helper',
                lastError || 'the helper ended');
        }
        this._failAll(this._error);
        if (wasConnected)
            this._onClosed(this._error);
    }

    _failAll(error) {
        for (const entry of [...this._waiters, ...this._requests.values()])
            entry.reject(error);
    }
}
