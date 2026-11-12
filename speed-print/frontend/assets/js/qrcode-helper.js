/* Lightweight QRCode renderer backed by backend ISO QR generator (/api/qr.svg) */
(function (global) {
  function QRCode(container, options) {
    const el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return;
    const opts = typeof options === 'string' ? { text: options } : options || {};
    const size = opts.width || 180;
    const img = document.createElement('img');
    img.alt = 'Order QR Code';
    img.width = size;
    img.height = size;
    img.src = '/api/qr.svg?text=' + encodeURIComponent(opts.text || '');
    img.style.display = 'block';
    el.innerHTML = '';
    el.appendChild(img);
  }
  global.QRCode = QRCode;
})(window);

