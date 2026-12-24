'use strict';
// Writing a whole buffer. fs.writeSync may write only part of it (a nearly full disk, some network drives) and says so
// only in its return value; ignoring that value saved cut-off files as if they were complete.
const fs = require('fs');

/** Write all of `data` (Buffer or string) to fd and flush it, or throw. The size on disk is checked before returning. */
function writeAll(fd, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  for (let off = 0; off < buf.length;) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw Object.assign(new Error('The disk accepted no more data; nothing was changed'), { code: 'EIO' });
    off += n;
  }
  fs.fsyncSync(fd);
  const size = fs.fstatSync(fd).size;
  if (size !== buf.length) throw Object.assign(new Error(`Only ${size} of ${buf.length} bytes reached the disk; nothing was changed`), { code: 'EIO' });
}

module.exports = { writeAll };
