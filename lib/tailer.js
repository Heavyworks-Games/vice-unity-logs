'use strict';
// Follows a log file that another program writes (Unity). Only ever READS.
//
// - Starts with the last `initialBytes` of the file (the start of a cut-off line is dropped).
// - Each poll() reads only the bytes added since the last one (at most `maxRead`; the rest next time).
// - Detects a replaced / truncated file (Unity renames Editor.log to Editor-prev.log and starts a new
//   one; NTFS may even keep the old creation time): the size shrank, or the first bytes changed.
//   It then emits 'reset' and reads the new file from the start.
// - Keeps an incomplete last line until its newline arrives (or the file has been quiet for
//   `partialFlushMs`).
// - Node opens files with FILE_SHARE_READ | WRITE | DELETE on Windows, so Unity can keep writing,
//   rotating and deleting the file while we read it.
//
// Events: 'lines' (lines: string[], info: { initial: boolean }), 'reset' ({ reason }), 'missing' ().

const fs = require('fs');
const { EventEmitter } = require('events');
const { StringDecoder } = require('string_decoder');

const HEAD_BYTES = 512;

class Tailer extends EventEmitter {
  constructor(file, { initialBytes = 4 * 1024 * 1024, maxRead = 8 * 1024 * 1024, partialFlushMs = 2500, fsImpl = fs, now = Date.now } = {}) {
    super();
    this.file = file;
    this.initialBytes = initialBytes;
    this.maxRead = maxRead;
    this.partialFlushMs = partialFlushMs;
    this.fs = fsImpl;
    this.now = now;
    this.started = false;
    this.pos = 0;
    this.head = null; // Buffer: first bytes of the file as we know it
    this.rest = '';
    this.decoder = new StringDecoder('utf8');
    this.lastSize = -1;
    this.lastMtime = -1;
    this.lastGrowth = 0;
    this.exists = false;
    this.missingAtStart = false;
  }

  _readHead(fd, size) {
    const n = Math.min(HEAD_BYTES, size);
    const buf = Buffer.alloc(n);
    if (n > 0) this.fs.readSync(fd, buf, 0, n, 0);
    return buf;
  }

  /** Reads what is new. Returns the number of complete lines emitted. */
  poll() {
    let st;
    try {
      st = this.fs.statSync(this.file);
    } catch {
      if (this.exists) {
        this.exists = false;
        this.emit('missing');
      }
      // when it comes back it is a new file
      this.pos = 0;
      this.head = null;
      this.rest = '';
      this.decoder = new StringDecoder('utf8');
      // a file that shows up later is written live (e.g. the Editor just started)
      if (!this.started) this.missingAtStart = true;
      return 0;
    }
    this.exists = true;
    const size = st.size;
    const mtime = st.mtimeMs;
    const changed = size !== this.lastSize || mtime !== this.lastMtime;
    this.lastSize = size;
    this.lastMtime = mtime;

    if (!changed && this.started && this.pos >= size) {
      return this._maybeFlushPartial();
    }

    let fd;
    try {
      fd = this.fs.openSync(this.file, 'r');
    } catch {
      return 0; // locked for a moment, try again next poll
    }
    let emitted = 0;
    try {
      let initial = false;
      let skipFirst = false;
      if (!this.started) {
        this.started = true;
        initial = !this.missingAtStart;
        if (size > this.initialBytes) {
          this.pos = size - this.initialBytes;
          skipFirst = true;
        } else this.pos = 0;
        this.head = this._readHead(fd, size);
      } else {
        let reason = null;
        if (size < this.pos) reason = 'truncated';
        else if (this.head && this.head.length) {
          const now = this._readHead(fd, Math.min(size, this.head.length));
          if (now.length < this.head.length || !now.equals(this.head)) reason = 'replaced';
        }
        if (reason) {
          this.pos = 0;
          this.rest = '';
          this.decoder = new StringDecoder('utf8');
          this.head = this._readHead(fd, size);
          this.emit('reset', { reason });
        } else if (!this.head || this.head.length < HEAD_BYTES) {
          this.head = this._readHead(fd, size);
        }
      }
      if (size > this.pos) {
        const want = Math.min(size - this.pos, this.maxRead);
        const buf = Buffer.alloc(want);
        let got = 0;
        while (got < want) {
          const n = this.fs.readSync(fd, buf, got, want - got, this.pos + got);
          if (n <= 0) break;
          got += n;
        }
        this.pos += got;
        this.lastGrowth = this.now();
        const text = this.rest + this.decoder.write(got === want ? buf : buf.subarray(0, got));
        const lines = text.split(/\r?\n/);
        this.rest = lines.pop();
        if (skipFirst && lines.length) lines.shift();
        if (lines.length) {
          emitted = lines.length;
          this.emit('lines', lines, { initial });
        }
      }
    } finally {
      try {
        this.fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    return emitted || this._maybeFlushPartial();
  }

  _maybeFlushPartial() {
    if (this.rest && this.lastGrowth && this.now() - this.lastGrowth >= this.partialFlushMs) {
      const line = this.rest;
      this.rest = '';
      this.emit('lines', [line], { initial: false, partial: true });
      return 1;
    }
    return 0;
  }
}

module.exports = { Tailer };
