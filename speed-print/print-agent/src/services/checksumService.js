const crypto = require('crypto');
const fs = require('fs');

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function verifyFileChecksum(filePath, expectedHex) {
  const actual = await sha256File(filePath);
  const aBuf = Buffer.from(actual.toLowerCase(), 'utf8');
  const eBuf = Buffer.from(String(expectedHex || '').toLowerCase(), 'utf8');
  const match = aBuf.length === eBuf.length && crypto.timingSafeEqual(aBuf, eBuf);
  return { match, actual, expected: expectedHex };
}

module.exports = {
  sha256File,
  verifyFileChecksum,
};

