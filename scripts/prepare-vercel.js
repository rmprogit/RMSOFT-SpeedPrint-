const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const publicDir = path.join(repoRoot, 'public');
const frontendRoot = path.join(repoRoot, 'speed-print', 'frontend');
const backendNmDir = path.join(repoRoot, 'speed-print', 'backend', 'node_modules');
const rootNmDir = path.join(repoRoot, 'node_modules');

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

