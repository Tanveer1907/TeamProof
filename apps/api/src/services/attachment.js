import { createHash, randomBytes } from 'node:crypto';
import { storage } from './objectStore.js';
import { writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import { academic, origin, testing, uploadPath } from '../config/local.js';
import { maxAttachmentBytes, scanAttachment, scanRequired } from './malwareScanner.js';

// Only one bounded file enters memory per request. The project command checks
// session, membership and task links again before anything is persisted.
const readFile = multer({
  storage: multer.memoryStorage(),
  limits: { files: academic ? 0 : 1, fileSize: maxAttachmentBytes, fields: 12, parts: 14, fieldSize: 32768, fieldNameSize: 64 },
}).single('file');
export const uploadLimit = rateLimit({
  windowMs: 60000, limit: 20, keyGenerator: req => String(req.user._id),
  skip: req => !req.is('multipart/form-data'), standardHeaders: true, legacyHeaders: false,
});
function png(bytes) {
  if (bytes.length < 57 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false;
  let image = false;
  for (let i = 8, n = 0; i + 12 <= bytes.length && n < 4096; n++) {
    const length = bytes.readUInt32BE(i);
    const end = i + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const chunk = bytes.toString('latin1', i + 4, i + 8);
    if (!n) {
      if (chunk !== 'IHDR' || length !== 13) return false;
      const area = bytes.readUInt32BE(i + 8) * bytes.readUInt32BE(i + 12);
      if (!area || area > 32000000) return false;
    }
    if (chunk === 'IDAT' && length) image = true;
    if (chunk === 'IEND') return image && !length && end + 4 === bytes.length;
    i = end + 4;
  }
  return false;
}
function jpeg(b) {
  if (b.length < 24 || b.readUInt16BE() !== 0xffd8 || b.readUInt16BE(b.length - 2) !== 0xffd9) return false;
  let dimensions = false;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i++] !== 255) return false;
    const marker = b[i++];
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length >= b.length) return false;
    if ([192, 193, 194].includes(marker)) {
      const area = b.readUInt16BE(i + 3) * b.readUInt16BE(i + 5);
      if (!area || area > 32000000) return false;
      dimensions = true;
    }
    if (marker === 218) return dimensions;
    i += length;
  }
  return false;
}
function pdf(bytes) {
  const data = bytes.toString('latin1');
  if (!/^%PDF-(1\.[0-7]|2\.0)[\r\n]/.test(data) || !/startxref\s+\d+\s+%%EOF\s*$/.test(data.slice(-128))) return false;
  const names = data.replace(/#([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return /\/Type\s*\/Page\b/.test(names) &&
    !/\/(?:JS|JavaScript|Launch|OpenAction|AA|EmbeddedFiles?|RichMedia|XFA|Encrypt|ObjStm|SubmitForm)\b/i.test(names);
}
const formats = {
  '.jpg': ['image/jpeg', jpeg], '.jpeg': ['image/jpeg', jpeg],
  '.png': ['image/png', png], '.pdf': ['application/pdf', pdf],
};
const allowed = new WeakMap();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let active = 0;

// Hold untrusted input only in bounded memory while checking it, before the
// account and membership are revalidated inside the project command.
export function receiveFile(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  if (active >= 3) return res.status(503).json({ error: 'Upload capacity reached. Try again later.' });
  active++;
  let released = false;
  let scanning = false;
  const release = () => {
    if (!released && !scanning) active--;
    released = true;
  };
  res.once('finish', release);
  res.once('close', release);
  readFile(req, res, err => {
    if (released || req.aborted) return;
    if (academic && err?.code === 'LIMIT_FILE_COUNT') {
      return res.status(503).json({ error: 'File uploads are temporarily unavailable. Use text or a link.' });
    }
    if (err || !req.file) return next(err);
    const file = req.file;
    const suffix = extname(file.originalname).toLowerCase();
    const format = formats[suffix];
    if (!format || file.mimetype !== format[0] || !format[1](file.buffer)) {
      return res.status(400).json({ error: 'Use a valid PNG, JPEG or static PDF.' });
    }
    const hash = digest(file.buffer);
    const required = scanRequired({
      environment: process.env.NODE_ENV, setting: process.env.TEAMPROOF_SCAN_REQUIRED,
      isolatedSynthetic: (origin === 'http://127.0.0.1:5192' || (testing && origin === 'http://127.0.0.1:5193')) &&
        (uploadPath.endsWith('/TeamProof-2.0-Local/' + (testing ? 'test-uploads' : 'uploads')) ||
          uploadPath.endsWith('/.local/v2-runtime/' + (testing ? 'test-uploads' : 'uploads'))),
    });
    scanning = true;
    const check = required ? scanAttachment(file.buffer, uploadPath) : Promise.resolve();
    check.finally(() => {
      scanning = false;
      if (released) active--;
    }).then(() => {
      if (released || req.aborted) return;
      allowed.set(file, { hash, suffix });
      next();
    }, error => {
      if (released || req.aborted) return;
      if (error.status === 400) return res.status(400).json({ error: 'Attachment rejected.' });
      res.status(503).json({ error: 'Attachment check unavailable. Try again later.' });
    });
  });
}

export async function persistAttachment(file) {
  if (academic) throw Object.assign(new Error('Uploads unavailable'), { status: 503 });
  const permit = allowed.get(file);
  allowed.delete(file);
  const bytes = permit && Buffer.from(file.buffer);
  if (!permit || permit.hash !== digest(bytes)) {
    throw Object.assign(new Error('Unchecked attachment'), { status: 400 });
  }
  const key = BigInt('0x' + randomBytes(20).toString('hex')).toString() + permit.suffix;
  if (storage) {
    await storage.put(key, bytes);
    return { fileUrl: '/uploads/' + key, fileSha256: permit.hash };
  }
  await writeFile(join(uploadPath, key), bytes, { flag: 'wx', mode: 0o600 });
  return '/uploads/' + key;
}
