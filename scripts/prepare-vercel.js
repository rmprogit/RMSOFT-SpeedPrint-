const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const repoRoot = path.resolve(__dirname, '..');
const publicDir = path.join(repoRoot, 'public');
const frontendRoot = path.join(repoRoot, 'speed-print', 'frontend');
const printAgentRoot = path.join(repoRoot, 'speed-print', 'print-agent');
const backendNmDir = path.join(repoRoot, 'speed-print', 'backend', 'node_modules');
const rootNmDir = path.join(repoRoot, 'node_modules');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFilesForZip(dir, relBase = '', excludeTop = new Set(['node_modules', 'logs', 'work', 'tests', '.env'])) {
  const items = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (!relBase && excludeTop.has(entry.name)) continue;
    if (relPath === 'src/queue/agent-state.json') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      items.push(...collectFilesForZip(fullPath, relPath, excludeTop));
    } else if (entry.isFile()) {
      items.push({ relPath, fullPath });
    }
  }
  return items;
}

function buildZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath);
    const compressed = zlib.deflateRawSync(raw);
    const nameBuf = Buffer.from(file.relPath.replace(/\\/g, '/'), 'utf8');
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // Deflate compression
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0x5421, 12); // Mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // Deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function resolvePackageSubdir(pkgSubpath) {
  const candidates = [
    path.join(backendNmDir, pkgSubpath),
    path.join(rootNmDir, pkgSubpath),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  throw new Error(`Required vendor package assets not found: ${pkgSubpath}`);
}

function copyRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
}

function main() {
  fs.rmSync(publicDir, { recursive: true, force: true });
  fs.mkdirSync(publicDir, { recursive: true });

  // 1. Static frontends -> /public
  copyRecursive(path.join(frontendRoot, 'customer'), publicDir);
  copyRecursive(path.join(frontendRoot, 'assets'), path.join(publicDir, 'assets'));
  copyRecursive(path.join(frontendRoot, 'admin'), path.join(publicDir, 'admin'));

  // 2. Vendor browser assets -> /public/vendor
  const vendorCopies = [
    ['bootstrap/dist/css', path.join('vendor', 'bootstrap', 'css')],
    ['bootstrap/dist/js', path.join('vendor', 'bootstrap', 'js')],
    ['pdfjs-dist/build', path.join('vendor', 'pdfjs')],
    ['jsbarcode/dist', path.join('vendor', 'jsbarcode')],
    ['chart.js/dist', path.join('vendor', 'chartjs')],
  ];

  for (const [pkgSubpath, targetRel] of vendorCopies) {
    const srcDir = resolvePackageSubdir(pkgSubpath);
    const destDir = path.join(publicDir, targetRel);
    copyRecursive(srcDir, destDir);
  }

  // 2b. Package Windows Print Agent (.zip + PowerShell 1-click installer) -> /public/downloads
  const downloadsDir = path.join(publicDir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  const agentFiles = collectFilesForZip(printAgentRoot);
  fs.writeFileSync(path.join(downloadsDir, 'rmsoftspeed-print-agent.zip'), buildZipBuffer(agentFiles));
  fs.copyFileSync(
    path.join(printAgentRoot, 'installer', 'install-print-agent.ps1'),
    path.join(downloadsDir, 'install-print-agent.ps1')
  );

  // 3. Sanity-check critical outputs
  const requiredFiles = [
    'index.html',
    'scan.html',
    'track.html',
    'css/kiosk.css',
    'js/kiosk.js',
    'js/scan.js',
    'js/track.js',
    'assets/js/qrcode-helper.js',
    'admin/index.html',
    'admin/orders.html',
    'admin/js/admin-shell.js',
    'admin/js/admin.js',
    'vendor/bootstrap/css/bootstrap.min.css',
    'vendor/pdfjs/pdf.min.mjs',
    'vendor/pdfjs/pdf.worker.min.mjs',
    'downloads/rmsoftspeed-print-agent.zip',
    'downloads/install-print-agent.ps1',
  ];

  for (const rel of requiredFiles) {
    const full = path.join(publicDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing expected public static asset: ${rel}`);
    }
  }

  console.log(`[prepare-vercel] Built static public/ assets cleanly (${requiredFiles.length} checks passed).`);
}

main();

