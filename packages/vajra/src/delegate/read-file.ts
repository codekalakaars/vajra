import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { DelegateError } from './ceiling.js'

// Opens without following a link and without waiting on a pipe, then checks what was opened, so what is read is a plain file whatever the helper left under that name.
export function readRegular(path: string, maxBytes = Number.MAX_SAFE_INTEGER): { bytes: Buffer; executable: boolean } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new DelegateError('is not a plain file')
    // A second name for a file may lead to one that was never part of the copy.
    if (info.nlink !== 1) throw new DelegateError('has more than one hard link')
    if (info.size > maxBytes) throw new DelegateError('is too large')
    const bytes = Buffer.alloc(info.size)
    let at = 0
    while (at < bytes.length) {
      const got = readSync(fd, bytes, at, bytes.length - at, at)
      if (got === 0) throw new DelegateError('changed while it was read')
      at += got
    }
    return { bytes, executable: (info.mode & 0o100) !== 0 }
  } finally {
    closeSync(fd)
  }
}
