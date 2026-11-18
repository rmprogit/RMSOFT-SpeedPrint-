(function () {
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDate(val) {
    if (!val) return '-';
    const d = val instanceof Date ? val : new Date(val);
    if (Number.isNaN(d.getTime())) return String(val);
    const pad = (n) => String(n).padStart(2, '0');
    const day = pad(d.getDate());
    const month = pad(d.getMonth() + 1);
    const year = d.getFullYear();
    let hours = d.getHours();
    const minutes = pad(d.getMinutes());
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    const hoursStr = pad(hours ? hours : 12);
    return `${day}/${month}/${year}, ${hoursStr}:${minutes} ${ampm}`;
  }

  async function initTracker() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const token = params.get('token');
    const loading = document.getElementById('trackLoading');
    const errBox = document.getElementById('trackError');
    const content = document.getElementById('trackContent');

    if (!code || !token) {
      loading.classList.add('d-none');
      errBox.textContent = 'Missing order barcode or tracking token in QR URL.';
      errBox.classList.remove('d-none');
      return;
    }

    let isPolling = false;
    let lastBarcodeVal = null;

    async function load() {
      if (isPolling) return false;
      isPolling = true;
      try {
        const resp = await fetch(
          `/api/orders/${encodeURIComponent(code)}?token=${encodeURIComponent(token)}`
        );
        const contentType = resp.headers.get('content-type') || '';
        const data = contentType.includes('application/json') ? await resp.json() : null;

        if (!resp.ok) {
          const msg = data?.message || `Unable to fetch order (${resp.status})`;
          loading.classList.add('d-none');
          errBox.textContent = msg;
          errBox.classList.remove('d-none');
          // Stop polling permanently on 4xx client errors (400/401/403/404)
          if (resp.status >= 400 && resp.status < 500) {
            return true;
          }
          return false;
        }

        if (!data || typeof data !== 'object') {
          throw new Error('Unexpected response format from server.');
        }

        errBox.classList.add('d-none');
        loading.classList.add('d-none');
        content.classList.remove('d-none');
        document.getElementById('tOrderNum').textContent = data.orderNumber || data.orderUuid;
        document.getElementById('tPaidAt').textContent = data.paidAt
          ? fmtDate(data.paidAt)
          : '-';

        document.getElementById('tStatusBadge').textContent = String(
          data.orderStatus || ''
        ).toUpperCase();
        document.getElementById('tInvoiceBtn').href = `/api/orders/${encodeURIComponent(
          code
        )}/invoice?token=${encodeURIComponent(token)}`;
        if (data.barcode?.value && window.JsBarcode && data.barcode.value !== lastBarcodeVal) {
          lastBarcodeVal = data.barcode.value;
          window.JsBarcode('#tBarcode', data.barcode.value, { format: 'CODE128', height: 56 });
        }
        const fileCount = Array.isArray(data.items) && data.items.length > 0 ? data.items.length : 1;
        const filesRow =
          fileCount > 1
            ? `<div class="sp-price-row"><span>Documents</span><strong>${fileCount} files (${Number(
                data.selectedPageCount || data.totalPdfPages || 0
              )} pages)</strong></div>`
            : '';
        document.getElementById('tSummary').innerHTML = `
          <div class="sp-price-row"><span>Printer</span><strong>${esc(data.printerName || '-')}</strong></div>
          ${filesRow}
          <div class="sp-price-row"><span>Configuration</span><strong>${esc(
          String(data.colorMode || '').toUpperCase()
        )} &bull; ${esc(data.paperSize)} &bull; ${esc(data.sides)} &bull; ${Number(
          data.copies || 1
        )} copies</strong></div>
          <div class="sp-price-row"><span>Total Paid</span><strong>&#8377;${esc(
          data.totalAmount
        )}</strong></div>
          <div class="mt-3 pt-2 border-top text-center text-muted" style="font-size: 0.78rem;">
            Developed by: <strong class="text-dark">Rupam Mandal</strong>
          </div>
        `;
        if (['completed', 'failed', 'cancelled'].includes(data.orderStatus)) {
          return true;
        }
        return false;
      } catch (err) {
        loading.classList.add('d-none');
        errBox.textContent = err.message || 'Unable to load order status.';
        errBox.classList.remove('d-none');
        return false;
      } finally {
        isPolling = false;
      }
    }

    const done = await load();
    if (!done) {
      const timer = setInterval(async () => {
        if (await load()) clearInterval(timer);
      }, 2000);
    }
  }

  initTracker();
})();

