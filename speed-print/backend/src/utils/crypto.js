const crypto = require('crypto');
const fs = require('fs');

function generateUuid() {
  return crypto.randomUUID();
}

function generateToken(byteLength = 32) {
  return crypto.randomBytes(byteLength).toString('hex');
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function hmacSha256Hex(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function timingSafeEqualHex(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') {
    return false;
  }
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function deriveAesKey(secret) {
  const normalized = String(secret || '').trim();
  if (!normalized) {
    throw new Error('Encryption key is required for AES-256-GCM operations');
  }
  return crypto.createHash('sha256').update(normalized).digest();
}

function encryptSecret(plaintext, secret) {
  const plain = String(plaintext ?? '');
  if (!plain) return '';
  const key = deriveAesKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

  function decryptSecret(encoded, secret, { allowPlaintextFallback = false } = {}) {
    const val = String(encoded ?? '');
    if (!val) return '';
    if (!val.startsWith('enc:v1:')) {
      if (allowPlaintextFallback) return val;
      throw new Error('Encrypted secret is missing expected enc:v1: envelope');
    }
    const parts = val.split(':');
    if (parts.length !== 5) {
      throw new Error('Malformed encrypted secret payload');
    }
    const [, , ivHex, tagHex, dataHex] = parts;
    const key = deriveAesKey(secret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return dec.toString('utf8');
  }

  module.exports = {
    generateUuid,
    generateToken,
    sha256Hex,
    sha256File,
    hmacSha256Hex,
    timingSafeEqualHex,
    encryptSecret,
    decryptSecret,
  };
