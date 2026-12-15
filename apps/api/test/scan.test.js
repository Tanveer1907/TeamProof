import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, it, expect, vi } from 'vitest';
import { maxAttachmentBytes, scanBytes, scanRequired } from '../src/services/malwareScanner.js';
import { persistAttachment, receiveFile } from '../src/services/attachment.js';

// No real socket, storage, database or credentials in this suite.
const mock = vi.hoisted(() => ({ scan: vi.fn(), save: vi.fn() }));
vi.mock('../src/config/local.js', () => ({
  productionEnv: false, academic: false, origin: 'http://127.0.0.1:5192', testing: true, uploadPath: '/fake/TeamProof-2.0-Local/test-uploads',
}));
vi.mock('../src/services/malwareScanner.js', async original => ({
  ...await original(), scanAttachment: mock.scan,
}));
vi.mock('node:fs/promises', async original => ({ ...await original(), writeFile: mock.save }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

const sample = Buffer.from('test bytes');
function daemon(response) {
  const socket = new EventEmitter();
  const written = [];
  socket.destroy = vi.fn();
  socket.write = (chunk, cb) => {
    written.push(Buffer.from(chunk));
    if (cb) {
      cb();
      response(socket);
    }
  };
  const connect = () => {
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  };
  return { socket, written, connect };
}

it('uses structural-only mode exclusively for the synthetic runtime', () => {
  expect(scanRequired({})).toBe(true);
  expect(scanRequired({ environment: 'production', isolatedSynthetic: true })).toBe(true);
  expect(scanRequired({ environment: 'development' })).toBe(true);
  expect(scanRequired({ environment: 'development', isolatedSynthetic: true })).toBe(false);
  for (const setting of ['1', '0', '', 'disabled']) {
    expect(scanRequired({ environment: 'development', isolatedSynthetic: true, setting })).toBe(true);
  }
});

it('frames the exact bytes and waits for a single complete clean response', async () => {
  const { socket, written, connect } = daemon(s => {
    s.emit('data', Buffer.from('stream: '));
    s.emit('data', Buffer.from('OK\0'));
    s.emit('end');
  });
  await scanBytes(sample, connect);
  expect(written).toEqual([Buffer.from('zINSTREAM\0'), Buffer.from([0, 0, 0, sample.length]), sample, Buffer.alloc(4)]);
  expect(socket.destroy).toHaveBeenCalledOnce();
});

it('rejects infected bytes and never forwards scanner text', async () => {
  const { connect } = daemon(s => {
    s.emit('data', Buffer.from('stream: SyntheticIdentifier FOUND\0'));
    s.emit('end');
  });
  await expect(scanBytes(sample, connect)).rejects.toMatchObject({ status: 400, message: 'Attachment rejected' });
});

it('fails closed on timeout, malformed, conflicting, truncated or oversized replies and connection errors', async () => {
  for (const reply of ['', 'stream: OK', 'stream: OK\0extra', 'stream: OK\0stream: Test FOUND\0',
    'stream: limit exceeded ERROR\0', 'x'.repeat(1025)]) {
    const { connect } = daemon(s => {
      s.emit('data', Buffer.from(reply));
      s.emit('end');
    });
    await expect(scanBytes(sample, connect)).rejects.toMatchObject({ status: 503 });
  }
  const stalled = daemon(() => {});
  await expect(scanBytes(sample, stalled.connect, 10)).rejects.toMatchObject({ status: 503 });
  expect(stalled.socket.destroy).toHaveBeenCalledOnce();
  const error = daemon(s => s.emit('error', new Error('internal')));
  await expect(scanBytes(sample, error.connect)).rejects.toMatchObject({ status: 503, message: 'Attachment check unavailable' });
  await expect(scanBytes(sample, () => { throw new Error(); })).rejects.toMatchObject({ status: 503 });
  await expect(scanBytes(sample, daemon(s => s.emit('close')).connect)).rejects.toMatchObject({ status: 503 });
});

it('never submits empty or over-limit bytes to the scanner', async () => {
  const connect = vi.fn();
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(maxAttachmentBytes + 1)]) {
    await expect(scanBytes(bytes, connect)).rejects.toMatchObject({ status: 400 });
  }
  expect(connect).not.toHaveBeenCalled();
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
async function submit(bytes = png) {
  const body = Buffer.concat([
    Buffer.from('--test\r\nContent-Disposition: form-data; name="file"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n'),
    bytes, Buffer.from('\r\n--test--\r\n'),
  ]);
  const req = Readable.from([body]);
  req.headers = { 'content-type': 'multipart/form-data; boundary=test', 'content-length': String(body.length) };
  req.is = () => true;
  const res = new EventEmitter();
  return new Promise((resolve, reject) => {
    res.status = status => ({ json: () => { res.emit('finish'); resolve({ status, file: req.file }); } });
    receiveFile(req, res, err => {
      res.emit('finish');
      if (err) reject(err);
      else resolve({ status: 200, file: req.file });
    });
  });
}

it('rejects invalid structure before scanning and failures before creating a storage permit', async () => {
  vi.stubEnv('TEAMPROOF_SCAN_REQUIRED', '1');
  expect((await submit(sample)).status).toBe(400);
  expect(mock.scan).not.toHaveBeenCalled();
  for (const status of [400, 503]) {
    mock.scan.mockRejectedValueOnce(Object.assign(new Error(), { status }));
    const result = await submit();
    expect(result.status).toBe(status);
    await expect(persistAttachment(result.file)).rejects.toMatchObject({ status: 400 });
  }
  expect(mock.scan).toHaveBeenCalledTimes(2);
  expect(mock.save).not.toHaveBeenCalled();
});

it('requires the same screened bytes and accepts the permit only once', async () => {
  vi.stubEnv('TEAMPROOF_SCAN_REQUIRED', '1');
  mock.scan.mockResolvedValue(undefined);
  const { file } = await submit();
  expect(mock.scan).toHaveBeenCalledWith(png, '/fake/TeamProof-2.0-Local/test-uploads');
  file.buffer[0] ^= 1;
  await expect(persistAttachment(file)).rejects.toMatchObject({ status: 400 });
  expect(mock.save).not.toHaveBeenCalled();
  const clean = await submit();
  await expect(persistAttachment(clean.file)).resolves.toMatch(/^\/uploads\/\d+\.png$/);
  await expect(persistAttachment(clean.file)).rejects.toMatchObject({ status: 400 });
  expect(mock.save).toHaveBeenCalledOnce();
});

it('limits simultaneous multipart uploads and releases capacity after checks finish', async () => {
  vi.stubEnv('TEAMPROOF_SCAN_REQUIRED', '1');
  const wait = Promise.withResolvers();
  mock.scan.mockReturnValue(wait.promise);
  const batch = [submit(), submit(), submit()];
  try {
    expect((await submit()).status).toBe(503);
  } finally {
    wait.resolve();
  }
  expect((await Promise.all(batch)).map(row => row.status)).toEqual([200, 200, 200]);
  expect((await submit()).status).toBe(200);
});
