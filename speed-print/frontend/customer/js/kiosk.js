let pdfjsLibInstance = null;
let pdfjsLoadPromise = null;

function getPdfJs() {
  if (pdfjsLibInstance) return Promise.resolve(pdfjsLibInstance);
  if (!pdfjsLoadPromise) {
    pdfjsLoadPromise = import('/vendor/pdfjs/pdf.min.mjs')
      .then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
        pdfjsLibInstance = lib;
        return lib;
      })
      .catch((err) => {
        pdfjsLoadPromise = null;
        throw err;
      });
  }
  return pdfjsLoadPromise;
}

// Silently pre-warm PDF.js in background during idle time so it is instantly ready when user selects a file
if (typeof window !== 'undefined') {
  const schedulePrewarm = () => {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => getPdfJs().catch(() => { }), { timeout: 3500 });
    } else {
      setTimeout(() => getPdfJs().catch(() => { }), 2000);
    }
  };
  if (document.readyState === 'complete') schedulePrewarm();
  else window.addEventListener('load', schedulePrewarm, { once: true });
}

const state = {
  csrfToken: '',
  settings: {},
  pricing: [],
  printers: [],
  paymentCapabilities: {
    razorpayConfigured: false,
    razorpayMode: 'unconfigured',
    cashCounterEnabled: true,
    upiFallbackEnabled: false,
    upiVpa: '',
  },
  orderUuid: null,
  documentToken: null,
  totalPages: 0,
  pdfDocProxy: null,
  currentPreviewPage: 1,
  config: {
    colorMode: 'bw',
    paperSize: 'A4',
    sides: 'single',
    copies: 1,
    pageRangeSpec: 'all',
    isCustomRange: false,
  },
  latestCalculation: null,
  cashOrder: null,
  cashPollTimer: null,
  upiOrder: null,
  upiPollTimer: null,
  completedOrderId: null,
  pollTimer: null,
  idleSecondsLeft: 90,
  idleTimer: null,
  razorpayLoaded: false,
  priceReqSeq: 0,
  isPaymentBusy: false,
  isUploading: false,
  isRenderingPreview: false,
};

const els = {
  globalAlert: document.getElementById('globalAlert'),
  stepUpload: document.getElementById('stepUpload'),
  stepConfigure: document.getElementById('stepConfigure'),
  stepCompleted: document.getElementById('stepCompleted'),
  pdfFileInput: document.getElementById('pdfFileInput'),
  dropzone: document.getElementById('dropzone'),
  uploadSpinner: document.getElementById('uploadSpinner'),
  docFilename: document.getElementById('docFilename'),
  docMetaSummary: document.getElementById('docMetaSummary'),
  pdfPreviewCanvas: document.getElementById('pdfPreviewCanvas'),
  previewLoading: document.getElementById('kioskPreviewLoading'),
  btnPrevPage: document.getElementById('btnPrevPage'),
  btnNextPage: document.getElementById('btnNextPage'),
  previewPageNum: document.getElementById('previewPageNum'),
  previewTotalPages: document.getElementById('previewTotalPages'),
  copiesInput: document.getElementById('copiesInput'),
  pageRangeInput: document.getElementById('pageRangeInput'),
  pageRangeHint: document.getElementById('pageRangeHint'),
  priceCalcStatus: document.getElementById('priceCalcStatus'),
  priceBreakdownContainer: document.getElementById('priceBreakdownContainer'),
  printerWarningBox: document.getElementById('printerWarningBox'),
  btnProceedToPay: document.getElementById('btnProceedToPay'),
  btnProceedCash: document.getElementById('btnProceedCash'),
  btnProceedUpi: document.getElementById('btnProceedUpi'),
  idleCountdownBadge: document.getElementById('idleCountdownBadge'),
  idleCountdownSec: document.getElementById('idleCountdownSec'),
};

function setBtnLoading(btn, isLoading, loadingText = 'Please wait...') {
  if (!btn) return;
  if (isLoading) {
    if (!btn.dataset.origHtml) {
      btn.dataset.origHtml = btn.innerHTML;
    }
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span><span>${escapeHtml(loadingText)}</span>`;
  } else {
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
    btn.removeAttribute('aria-busy');
  }
}

function clearAllPayBtnLoading() {
  [els.btnProceedToPay, els.btnProceedCash, els.btnProceedUpi].forEach((b) => setBtnLoading(b, false));
}

function showAlert(message, type = 'danger') {
  els.globalAlert.textContent = message;
  els.globalAlert.className = `alert alert-${type}`;
  els.globalAlert.classList.remove('d-none');
}

function hideAlert() {
  els.globalAlert.classList.add('d-none');
}

function setActiveStep(stepNum) {
  document.querySelectorAll('.sp-step-pill').forEach((pill) => {
    const n = Number(pill.dataset.step);
    pill.classList.remove('active', 'done');
    if (n < stepNum) pill.classList.add('done');
    else if (n === stepNum) pill.classList.add('active');
  });
  els.stepUpload.classList.toggle('d-none', stepNum !== 1);
  els.stepConfigure.classList.toggle('d-none', stepNum !== 2 && stepNum !== 3);
  els.stepCompleted.classList.toggle('d-none', stepNum !== 4);
}

async function apiFetch(url, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (state.csrfToken && opts.method && opts.method !== 'GET') {
    headers.set('X-CSRF-Token', state.csrfToken);
  }
  const resp = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
  const contentType = resp.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await resp.json() : await resp.text();
  if (!resp.ok) {
    const err = new Error(data?.message || `Request failed (${resp.status})`);
    err.code = data?.error;
    err.status = resp.status;
    throw err;
  }
  return data;
}

async function initSession() {
  const data = await apiFetch('/api/customer/session');
  state.csrfToken = data.csrfToken;
  state.settings = data.settings || {};
  state.pricing = data.pricing || [];
  state.printers = data.printers || [];
  state.paymentCapabilities = data.paymentCapabilities || state.paymentCapabilities;

  document.getElementById('shopTitle').textContent = state.settings.shop_name || 'RMSoftSpeed';
  document.getElementById('shopTagline').textContent =
    state.settings.shop_tagline || 'Automated Self-Service PDF Printing';
  document.getElementById('maxSizeLabel').textContent = state.settings.max_pdf_size_mb || 50;

  renderRatePreviewTable();
  if (state.paymentCapabilities?.razorpayConfigured) {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(() => loadRazorpayScript().catch(() => { }), { timeout: 4000 });
    } else {
      setTimeout(() => loadRazorpayScript().catch(() => { }), 2000);
    }
  }

  const qrContainer = document.getElementById('kioskEntryQr');
  if (qrContainer && window.QRCode && window.innerWidth >= 768) {
    qrContainer.innerHTML = '';
    new window.QRCode(qrContainer, {
      text: window.location.origin,
      width: 150,
    });
  }

  resetIdleTimer();
}

function renderRatePreviewTable() {
  const a4Rules = state.pricing.filter((r) => r.paper_size === 'A4');
  const rows = a4Rules
    .map((r) => {
      const mode = r.color_mode === 'color' ? 'Color' : 'Black & White';
      const side = r.sides === 'double' ? 'Double-sided' : 'Single-sided';
      const unit = r.pricing_unit === 'per_sheet' ? 'sheet' : 'page';
      return `<div class="d-flex justify-content-between py-2 border-bottom">
        <span>${mode} (${side})</span>
        <strong>₹${r.unit_price}/${unit}</strong>
      </div>`;
    })
    .join('');
  document.getElementById('ratePreviewTable').innerHTML =
    rows || '<div class="text-muted">Pricing loaded from server</div>';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function uploadPdfWithProgress(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/customer/upload-pdf');
    if (state.csrfToken) {
      xhr.setRequestHeader('X-CSRF-Token', state.csrfToken);
    }
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && onProgress) {
        const pct = Math.min(99, Math.round((evt.loaded / evt.total) * 100));
        onProgress(pct);
      }
    };
    xhr.onload = () => {
      let data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = xhr.responseText;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const err = new Error(data?.message || `Upload failed (${xhr.status})`);
        err.code = data?.error;
        reject(err);
      }
    };
    xhr.onerror = () => reject(new Error('Network connection failed during upload'));
    xhr.ontimeout = () => reject(new Error('Upload timed out. Please try again.'));
    xhr.timeout = 120000;
    const fd = new FormData();
    fd.append('pdf', file);
    xhr.send(fd);
  });
}

async function ensureCompatibleImage(file, onStatusUpdate = null) {
  if (!file) return file;
  const ext = (file.name || '').split('.').pop().toLowerCase();

  // PDF and Word documents are preserved as-is
  if (
    ['pdf', 'doc', 'docx'].includes(ext) ||
    file.type === 'application/pdf' ||
    file.type.includes('word') ||
    file.type.includes('officedocument')
  ) {
    return file;
  }

  const isImage =
    file.type.startsWith('image/') ||
    ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'svg', 'heic', 'heif'].includes(ext);

  if (!isImage) {
    return file;
  }

  if (typeof onStatusUpdate === 'function') {
    onStatusUpdate('Optimizing image for fast printing...');
  }

  try {
    return await new Promise((resolve) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const naturalW = img.naturalWidth || img.width;
        const naturalH = img.naturalHeight || img.height;

        if (!naturalW || !naturalH) {
          return resolve(file);
        }

        // Limit maximum dimension to 2400px (standard A4 at ~250 DPI for crisp print quality)
        // Drops massive 10MB-15MB camera photos down to ~350KB-600KB in ~100ms
        const MAX_DIM = 2400;
        let targetW = naturalW;
        let targetH = naturalH;
        if (targetW > MAX_DIM || targetH > MAX_DIM) {
          if (targetW > targetH) {
            targetH = Math.round((targetH * MAX_DIM) / targetW);
            targetW = MAX_DIM;
          } else {
            targetW = Math.round((targetW * MAX_DIM) / targetH);
            targetH = MAX_DIM;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d', { alpha: false });

        // Clean white background (prevents transparent PNGs from printing as black blocks)
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        canvas.toBlob(
          (blob) => {
            if (blob && (blob.size < file.size || ext !== 'jpg')) {
              const baseName = file.name.replace(/\.[^/.]+$/, '');
              const converted = new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
              resolve(converted);
            } else {
              resolve(file);
            }
          },
          'image/jpeg',
          0.88
        );
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(file);
      };
      img.src = url;
    });
  } catch {
    return file;
  }
}

async function handleFileSelected(originalFile) {
  hideAlert();
  if (!originalFile || state.isUploading) return;

  const ext = (originalFile.name || '').split('.').pop().toLowerCase();
  const allowedExts = ['pdf', 'doc', 'docx', 'jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'heic', 'heif'];
  const isAllowed =
    allowedExts.includes(ext) ||
    originalFile.type === 'application/pdf' ||
    originalFile.type.startsWith('image/') ||
    originalFile.type.includes('word') ||
    originalFile.type.includes('officedocument');

  if (!isAllowed) {
    showAlert('Only PDF, Word (.doc, .docx), and Image (.jpg, .png, etc.) files are accepted.');
    return;
  }

  const maxBytes = Number(state.settings.max_pdf_size_mb || 50) * 1024 * 1024;
  if (originalFile.size > maxBytes) {
    showAlert(`File is too large. Maximum allowed size is ${state.settings.max_pdf_size_mb || 50} MB.`);
    return;
  }

  state.isUploading = true;
  els.dropzone.classList.add('is-uploading');
  els.uploadSpinner.classList.remove('d-none');
  const progressBar = document.getElementById('uploadProgressBar');
  const statusText = document.getElementById('uploadStatusText');
  if (progressBar) progressBar.style.width = '0%';
  if (statusText) statusText.textContent = 'Preparing file...';

  try {
    const file = await ensureCompatibleImage(originalFile, (msg) => {
      if (statusText) statusText.textContent = msg;
    });
    const uploaded = await uploadPdfWithProgress(file, (pct) => {
      if (progressBar) progressBar.style.width = `${pct}%`;
      if (statusText) {
        statusText.textContent = pct >= 95 ? 'Processing document & analyzing pages...' : `Uploading file (${pct}%)...`;
      }
    });

    state.orderUuid = uploaded.orderUuid;
    state.documentToken = uploaded.documentToken;
    state.totalPages = uploaded.totalPages;
    state.currentPreviewPage = 1;
    state.cashOrder = null;
    state.upiOrder = null;
    stopKioskCashPolling();
    stopKioskUpiPolling();
    document.getElementById('kioskCashBox').classList.add('d-none');
    document.getElementById('kioskUpiBox').classList.add('d-none');
    document.getElementById('kioskUpiStatusBox').classList.add('d-none');
    state.config.paperSize = uploaded.recommendedPaperSize || 'A4';
    state.config.pageRangeSpec = 'all';
    state.config.isCustomRange = false;
    state.config.copies = 1;
    els.copiesInput.value = '1';
    els.pageRangeInput.classList.add('d-none');
    els.pageRangeInput.value = '';
    els.pageRangeHint.textContent = `Printing all ${uploaded.totalPages} pages`;

    els.docFilename.textContent = uploaded.originalFilename;
    const kb = Math.round(uploaded.fileSizeBytes / 1024);
    els.docMetaSummary.textContent = `${uploaded.totalPages} page(s) • ${kb} KB • Detected: ${uploaded.detectedPaperSize}`;
    els.previewTotalPages.textContent = String(uploaded.totalPages);

    syncOptionButtons();

    // If server provided instant initial pricing, display it immediately without waiting for extra network round-trip!
    if (uploaded.initialCalculation) {
      state.latestCalculation = uploaded.initialCalculation;
      renderPriceBreakdown(uploaded.initialCalculation);
      updateKioskPayButtons(Boolean(uploaded.initialCalculation?.printerCompatibility?.available ?? true));
    }

    setActiveStep(2);
    if (window.innerWidth < 992) window.scrollTo({ top: 0, behavior: 'smooth' });

    // Load visual PDF canvas preview in background; refreshPrice only if initial calculation was missing
    const previewPromise = loadPdfPreview(uploaded.previewUrl, file);
    if (!uploaded.initialCalculation) {
      await Promise.all([previewPromise, refreshPrice()]);
    }
  } catch (err) {
    showAlert(err.message);
  } finally {
    state.isUploading = false;
    els.dropzone.classList.remove('is-uploading');
    els.uploadSpinner.classList.add('d-none');
    if (progressBar) progressBar.style.width = '0%';
  }
}

function setPreviewLoading(isLoading) {
  state.isRenderingPreview = isLoading;
  if (els.previewLoading) {
    els.previewLoading.classList.toggle('d-none', !isLoading);
  }
  const total = state.pdfDocProxy?.numPages || state.totalPages || 1;
  if (els.btnPrevPage) els.btnPrevPage.disabled = isLoading || state.currentPreviewPage <= 1;
  if (els.btnNextPage) els.btnNextPage.disabled = isLoading || state.currentPreviewPage >= total;
}

async function loadPdfPreview(previewUrl, localFile = null) {
  setPreviewLoading(true);
  try {
    let source = { url: previewUrl, withCredentials: true };
    if (
      localFile &&
      typeof localFile.arrayBuffer === 'function' &&
      localFile.name &&
      localFile.name.toLowerCase().endsWith('.pdf')
    ) {
      try {
        const buf = await localFile.arrayBuffer();
        source = { data: new Uint8Array(buf) };
      } catch {
        // Fall back to remote preview URL if local File buffer cannot be read
      }
    }
    const pdfjsLib = await getPdfJs();
    const loadingTask = pdfjsLib.getDocument(source);
    state.pdfDocProxy = await loadingTask.promise;
    await renderPreviewPage(1);
  } catch (err) {
    setPreviewLoading(false);
    showAlert(`Unable to load preview: ${err.message}`, 'warning');
  }
}

async function renderPreviewPage(pageNum) {
  if (!state.pdfDocProxy) return;
  const clamped = Math.max(1, Math.min(pageNum, state.pdfDocProxy.numPages));
  state.currentPreviewPage = clamped;
  els.previewPageNum.textContent = String(clamped);
  setPreviewLoading(true);

  try {
    const page = await state.pdfDocProxy.getPage(clamped);
    const viewport = page.getViewport({ scale: 1.25 });
    const canvas = els.pdfPreviewCanvas;
    const ctx = canvas.getContext('2d');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: ctx, viewport }).promise;
  } finally {
    setPreviewLoading(false);
  }
}

function syncOptionButtons() {
  document.querySelectorAll('.sp-option-btn').forEach((btn) => {
    const group = btn.dataset.group;
    const val = btn.dataset.value;
    btn.classList.toggle('selected', state.config[group] === val);
  });
}

function setPriceCalcStatus(isCalculating) {
  if (!els.priceCalcStatus) return;
  els.priceCalcStatus.classList.toggle('d-none', !isCalculating);
  els.priceCalcStatus.classList.toggle('d-flex', isCalculating);
}

let refreshPriceTimer = null;
function debouncedRefreshPrice(delay = 180) {
  clearTimeout(refreshPriceTimer);
  refreshPriceTimer = setTimeout(() => refreshPrice(), delay);
}

async function refreshPrice() {
  if (!state.orderUuid) return;
  const reqSeq = ++state.priceReqSeq;
  hideAlert();
  if (state.cashPollTimer || state.upiPollTimer) {
    stopKioskCashPolling();
    stopKioskUpiPolling();
    document.getElementById('kioskCashBox').classList.add('d-none');
    document.getElementById('kioskUpiBox').classList.add('d-none');
    setActiveStep(2);
  }
  const rangeSpec = state.config.isCustomRange
    ? els.pageRangeInput.value.trim() || 'all'
    : 'all';

  setPriceCalcStatus(true);
  if (!state.isPaymentBusy) {
    updateKioskPayButtons(false);
  }

  try {
    const data = await apiFetch('/api/print/calculate-price', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.orderUuid,
        pageRangeSpec: rangeSpec,
        colorMode: state.config.colorMode,
        paperSize: state.config.paperSize,
        sides: state.config.sides,
        copies: state.config.copies,
      }),
    });
    if (reqSeq !== state.priceReqSeq) return;
    state.latestCalculation = data;
    renderPriceBreakdown(data);
  } catch (err) {
    if (reqSeq !== state.priceReqSeq) return;
    els.priceBreakdownContainer.innerHTML = `<div class="text-danger fw-semibold">${escapeHtml(err.message)}</div>`;
    if (!state.isPaymentBusy) updateKioskPayButtons(false);
  } finally {
    if (reqSeq === state.priceReqSeq) {
      setPriceCalcStatus(false);
    }
  }
}

function updateKioskPayButtons(canPay) {
  const caps = state.paymentCapabilities || {};
  const cashEnabled = caps.cashCounterEnabled !== false;

  // Razorpay is shown as temporarily offline / disabled
  els.btnProceedToPay.className = 'btn btn-outline-secondary sp-btn-xl w-100 text-muted opacity-75';
  els.btnProceedToPay.innerHTML = '<span>Proceed to Razorpay Payment &rarr;</span> <span class="badge bg-warning text-dark ms-2 fw-semibold">Temporarily Offline</span>';
  els.btnProceedToPay.disabled = true;
  els.btnProceedToPay.classList.remove('d-none');

  const rzpNotice = document.getElementById('kioskRzpOfflineNotice');
  if (rzpNotice) {
    rzpNotice.classList.remove('d-none');
  }

  // Cash Counter is the primary and only active payment method
  if (els.btnProceedCash) {
    if (cashEnabled) {
      els.btnProceedCash.classList.remove('d-none');
      els.btnProceedCash.className = 'btn btn-success sp-btn-xl w-100';
      els.btnProceedCash.disabled = !canPay;
    } else {
      els.btnProceedCash.classList.add('d-none');
      els.btnProceedCash.disabled = true;
    }
  }

  if (els.btnProceedUpi) {
    els.btnProceedUpi.classList.add('d-none');
    els.btnProceedUpi.disabled = true;
  }
}

function openKioskCashConfirmModal() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  const calc = state.latestCalculation;
  const b = calc?.breakdown;
  const totalAmount = b?.totalAmount || '';

  const modalEl = document.getElementById('kioskCashConfirmModal');
  if (modalEl) {
    const amountEl = document.getElementById('kioskModalCashAmount');
    const summaryEl = document.getElementById('kioskModalCashSummary');
    if (amountEl && totalAmount) {
      amountEl.textContent = `\u20B9${totalAmount}`;
    }
    if (summaryEl && b) {
      const pages = b.printablePages || 1;
      const copies = b.copies || 1;
      const color = b.colorMode === 'color' ? 'Full Color' : 'Black & White';
      const sides = b.sides === 'double' ? 'Double Side' : 'Single Side';
      summaryEl.textContent = `${pages} Page(s) \u2022 ${copies} Cop${copies > 1 ? 'ies' : 'y'} \u2022 ${color} \u2022 ${sides}`;
    }

    if (window.bootstrap?.Modal) {
      try {
        const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
        modal.show();
        return;
      } catch (e) {
        console.warn('Bootstrap modal failed to show, using fallback confirm', e);
      }
    }
  }

  const promptMsg = totalAmount
    ? `Request Cash Token to pay \u20B9${totalAmount} at the shop counter?`
    : `Request Cash Token to pay at the shop counter?`;
  if (confirm(promptMsg)) {
    startKioskCashPayment();
  }
}

function renderPriceBreakdown(data) {
  state.latestCalculation = data;
  const b = data.breakdown;
  const compat = data.printerCompatibility;
  els.pageRangeHint.textContent = `Selected: ${b.selectedPageCount} page(s) (${b.pageRangeSpec})`;

  if (!compat.available) {
    els.printerWarningBox.textContent = compat.message || 'Target printer unavailable for selected options.';
    els.printerWarningBox.classList.remove('d-none');
    updateKioskPayButtons(false);
  } else {
    els.printerWarningBox.classList.add('d-none');
    updateKioskPayButtons(true);
  }

  const unitLabel = b.pricingUnit === 'per_sheet' ? 'sheet' : 'page';
  let html = `
    <div class="sp-price-row"><span>Assigned Printer</span><strong>${escapeHtml(compat.printer?.displayName || '-')}</strong></div>
    <div class="sp-price-row"><span>Selected Pages &times; Copies</span><span>${b.selectedPageCount} &times; ${b.copies} = <strong>${b.totalPrintablePages} pages</strong></span></div>
    <div class="sp-price-row"><span>Physical Sheets Used</span><strong>${b.totalPhysicalSheets} sheet(s)</strong></div>
    <div class="sp-price-row"><span>Rate (${escapeHtml(b.paperSize)} ${b.colorMode.toUpperCase()} ${b.sides})</span><span>₹${b.unitPrice} / ${unitLabel}</span></div>
    <div class="sp-price-row"><span>Subtotal (${b.billableUnits} ${unitLabel}s)</span><span>₹${b.subtotalAmount}</span></div>
  `;
  if (Number(b.discountAmount) > 0) {
    html += `<div class="sp-price-row text-success"><span>Discount (${b.effectiveDiscountPercent}%)</span><span>-₹${b.discountAmount}</span></div>`;
  }
  if (Number(b.minOrderAdjustment) > 0) {
    html += `<div class="sp-price-row"><span>Minimum Order Adjustment</span><span>₹${b.minOrderAdjustment}</span></div>`;
  }
  if (b.gstEnabled) {
    html += `<div class="sp-price-row"><span>Taxable Value</span><span>₹${b.taxableAmount}</span></div>`;
    html += `<div class="sp-price-row"><span>GST (${b.gstRatePercent}%)</span><span>₹${b.gstAmount}</span></div>`;
  }
  html += `<div class="sp-price-row total"><span>Total Payable</span><span>₹${b.totalAmount}</span></div>`;

  els.priceBreakdownContainer.innerHTML = html;
}

function loadRazorpayScript() {
  if (state.razorpayLoaded || window.Razorpay) {
    state.razorpayLoaded = true;
    return Promise.resolve();
  }
  if (state.razorpayLoadPromise) {
    return state.razorpayLoadPromise;
  }
  state.razorpayLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => {
      state.razorpayLoaded = true;
      resolve();
    };
    s.onerror = () => {
      state.razorpayLoadPromise = null;
      reject(new Error('Failed to load Razorpay Checkout script. Check internet connectivity.'));
    };
    document.body.appendChild(s);
  });
  return state.razorpayLoadPromise;
}

async function startPaymentFlow() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  state.isPaymentBusy = true;
  hideAlert();
  stopKioskCashPolling();
  stopKioskUpiPolling();
  document.getElementById('kioskCashBox').classList.add('d-none');
  document.getElementById('kioskUpiBox').classList.add('d-none');
  document.getElementById('kioskUpiStatusBox').classList.add('d-none');
  clearAllPayBtnLoading();
  updateKioskPayButtons(false);
  setBtnLoading(els.btnProceedToPay, true, 'Connecting to Razorpay...');

  const restorePayButtons = () => {
    state.isPaymentBusy = false;
    clearAllPayBtnLoading();
    updateKioskPayButtons(Boolean(state.latestCalculation?.printerCompatibility?.available ?? true));
  };

  try {
    const rangeSpec = state.config.isCustomRange ? els.pageRangeInput.value.trim() || 'all' : 'all';
    const orderData = await apiFetch('/api/payment/create-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.orderUuid,
        colorMode: state.config.colorMode,
        paperSize: state.config.paperSize,
        sides: state.config.sides,
        copies: state.config.copies,
        pageRangeSpec: rangeSpec,
        customerName: document.getElementById('customerNameInput').value.trim(),
        customerPhone: document.getElementById('customerPhoneInput').value.trim(),
      }),
    });

    setActiveStep(3);
    setBtnLoading(els.btnProceedToPay, true, 'Opening Checkout...');
    await loadRazorpayScript();

    const rzp = new window.Razorpay({
      key: orderData.keyId,
      amount: orderData.amountPaise,
      currency: orderData.currency,
      name: state.settings.shop_name || 'RMSoftSpeed',
      description: `Print Order (${orderData.breakdown.totalPrintablePages} pages)`,
      order_id: orderData.razorpayOrderId,
      theme: { color: '#1d4ed8' },
      modal: {
        ondismiss: async () => {
          await apiFetch('/api/payment/failed', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              razorpay_order_id: orderData.razorpayOrderId,
              error_code: 'CHECKOUT_DISMISSED',
              error_description: 'Customer closed Razorpay checkout window',
            }),
          }).catch(() => { });
          showAlert('Payment was cancelled. You can review your print options and retry payment.', 'warning');
          setActiveStep(2);
          restorePayButtons();
        },
      },
      handler: async (response) => {
        setBtnLoading(els.btnProceedToPay, true, 'Verifying Payment & Starting Print...');
        showAlert('Payment received! Verifying and sending your PDF to the printer...', 'info');
        try {
          await apiFetch('/api/payment/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              razorpay_order_id: response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature: response.razorpay_signature,
            }),
          });
          hideAlert();
          await showCompletedOrder(state.orderUuid);
        } catch (verifyErr) {
          showAlert(`Payment verification notice: ${verifyErr.message}`, 'warning');
          setActiveStep(2);
          restorePayButtons();
        }
      },
    });

    rzp.on('payment.failed', async (resp) => {
      await apiFetch('/api/payment/failed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          razorpay_order_id: orderData.razorpayOrderId,
          razorpay_payment_id: resp?.error?.metadata?.payment_id,
          error_code: resp?.error?.code || 'PAYMENT_FAILED',
          error_description: resp?.error?.description || 'Payment failed',
        }),
      }).catch(() => { });
      showAlert(`Payment failed: ${resp?.error?.description || 'Transaction declined'}. Please try again.`, 'danger');
      setActiveStep(2);
      restorePayButtons();
    });

    setBtnLoading(els.btnProceedToPay, true, 'Waiting for Razorpay Payment...');
    rzp.open();
  } catch (err) {
    showAlert(err.message);
    setActiveStep(2);
    restorePayButtons();
  }
}

function stopKioskCashPolling() {
  if (state.cashPollTimer) {
    clearInterval(state.cashPollTimer);
    state.cashPollTimer = null;
  }
}

function cancelKioskCashSelection() {
  stopKioskCashPolling();
  state.cashOrder = null;
  document.getElementById('kioskCashBox').classList.add('d-none');
  setActiveStep(2);
  updateKioskPayButtons(Boolean(state.latestCalculation?.printerCompatibility?.available ?? true));
}

async function startKioskCashPayment() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  state.isPaymentBusy = true;
  hideAlert();
  stopKioskCashPolling();
  stopKioskUpiPolling();
  document.getElementById('kioskUpiBox').classList.add('d-none');
  document.getElementById('kioskUpiStatusBox').classList.add('d-none');
  clearAllPayBtnLoading();
  updateKioskPayButtons(false);
  setBtnLoading(els.btnProceedCash, true, 'Generating Cash Token...');

  try {
    const rangeSpec = state.config.isCustomRange ? els.pageRangeInput.value.trim() || 'all' : 'all';
    const res = await apiFetch('/api/payment/create-cash-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.orderUuid,
        colorMode: state.config.colorMode,
        paperSize: state.config.paperSize,
        sides: state.config.sides,
        copies: state.config.copies,
        pageRangeSpec: rangeSpec,
        customerName: document.getElementById('customerNameInput').value.trim(),
        customerPhone: document.getElementById('customerPhoneInput').value.trim(),
      }),
    });
    state.cashOrder = res;

    // If order was auto-printed, immediately advance to Step 4 (receipt & real-time print progress)!
    if (res.autoPrinted || res.paymentStatus === 'paid') {
      stopKioskCashPolling();
      await showCompletedOrder(state.orderUuid);
      showAlert(`Order confirmed & printing now! Please pay ₹${res.amount} (Cash Token: ${res.cashCode}) at the counter.`, 'success');
      return;
    }

    setActiveStep(3);
    state.idleSecondsLeft = Math.max(300, Number(state.settings.kiosk_idle_timeout_seconds || 90));
    els.idleCountdownBadge.classList.add('d-none');

    document.getElementById('kioskCashCode').textContent = res.cashCode || 'CASH';
    document.getElementById('kioskCashAmount').textContent = `\u20B9${res.amount}`;
    const statusBox = document.getElementById('kioskCashStatusBox');
    statusBox.className = 'alert alert-info mb-2 py-2 small d-flex align-items-center';
    statusBox.innerHTML = `<span class="spinner-border spinner-border-sm me-2 flex-shrink-0" role="status" aria-hidden="true"></span><span>Show Cash Token "<strong>${escapeHtml(res.cashCode)}</strong>" at the counter and pay &#8377;${escapeHtml(res.amount)}. Waiting for counter confirmation...</span>`;
    const kioskCashBox = document.getElementById('kioskCashBox');
    kioskCashBox.classList.remove('d-none');
    kioskCashBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    state.cashPollTimer = setInterval(async () => {
      try {
        const order = await apiFetch(`/api/orders/${encodeURIComponent(state.orderUuid)}`);
        if (order.paymentStatus === 'paid') {
          stopKioskCashPolling();
          await showCompletedOrder(state.orderUuid);
        }
      } catch {
        // retry on next tick
      }
    }, 1200);
  } catch (err) {
    showAlert(err.message);
    setActiveStep(2);
  } finally {
    state.isPaymentBusy = false;
    clearAllPayBtnLoading();
    updateKioskPayButtons(Boolean(state.latestCalculation?.printerCompatibility?.available ?? true));
  }
}

function stopKioskUpiPolling() {
  if (state.upiPollTimer) {
    clearInterval(state.upiPollTimer);
    state.upiPollTimer = null;
  }
}

async function startKioskUpiPayment() {
  if (!state.orderUuid || state.isPaymentBusy) return;
  state.isPaymentBusy = true;
  hideAlert();
  stopKioskCashPolling();
  stopKioskUpiPolling();
  document.getElementById('kioskCashBox').classList.add('d-none');
  clearAllPayBtnLoading();
  updateKioskPayButtons(false);
  setBtnLoading(els.btnProceedUpi, true, 'Generating UPI QR...');
  try {
    const rangeSpec = state.config.isCustomRange ? els.pageRangeInput.value.trim() || 'all' : 'all';
    const res = await apiFetch('/api/payment/create-upi-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.orderUuid,
        colorMode: state.config.colorMode,
        paperSize: state.config.paperSize,
        sides: state.config.sides,
        copies: state.config.copies,
        pageRangeSpec: rangeSpec,
        customerName: document.getElementById('customerNameInput').value.trim(),
        customerPhone: document.getElementById('customerPhoneInput').value.trim(),
      }),
    });
    state.upiOrder = res;
    setActiveStep(3);
    state.idleSecondsLeft = Math.max(300, Number(state.settings.kiosk_idle_timeout_seconds || 90));
    els.idleCountdownBadge.classList.add('d-none');
    const kioskUpiBox = document.getElementById('kioskUpiBox');
    kioskUpiBox.classList.remove('d-none');
    kioskUpiBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    document.getElementById('kioskUpiVpa').textContent = res.upiVpa;
    document.getElementById('kioskUpiAmount').textContent = `\u20B9${res.amount}`;
    document.getElementById('kioskUpiDeepLink').href = res.upiUri;
    document.getElementById('kioskUpiUtrInput').value = '';
    new window.QRCode(document.getElementById('kioskUpiQr'), {
      text: res.upiUri,
      width: 165,
    });
    const statusBox = document.getElementById('kioskUpiStatusBox');
    statusBox.className = 'alert alert-info mt-3 mb-0 py-2 small d-flex align-items-center';
    statusBox.innerHTML = `<span class="spinner-border spinner-border-sm me-2 flex-shrink-0" role="status" aria-hidden="true"></span><span>Pay exact amount via UPI QR, enter UTR below &amp; Notify Counter. Auto-print begins right after confirmation.</span>`;
    statusBox.classList.remove('d-none');

    state.upiPollTimer = setInterval(async () => {
      try {
        const order = await apiFetch(`/api/orders/${encodeURIComponent(state.orderUuid)}`);
        if (order.paymentStatus === 'paid') {
          stopKioskUpiPolling();
          await showCompletedOrder(state.orderUuid);
        }
      } catch {
        // retry on next tick
      }
    }, 1200);
  } catch (err) {
    showAlert(err.message);
    setActiveStep(2);
  } finally {
    state.isPaymentBusy = false;
    clearAllPayBtnLoading();
    updateKioskPayButtons(Boolean(state.latestCalculation?.printerCompatibility?.available ?? true));
  }
}

async function submitKioskUpiUtr(e) {
  e.preventDefault();
  if (!state.upiOrder) return;
  const utr = document.getElementById('kioskUpiUtrInput').value.trim();
  const btn = document.getElementById('btnKioskSubmitUtr');
  setBtnLoading(btn, true, 'Notifying...');
  try {
    await apiFetch('/api/payment/upi-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        orderUuid: state.upiOrder.orderUuid,
        gatewayOrderId: state.upiOrder.gatewayOrderId,
        utr,
      }),
    });
    const statusBox = document.getElementById('kioskUpiStatusBox');
    statusBox.className = 'alert alert-warning mt-3 mb-0 py-2 small d-flex align-items-center';
    statusBox.innerHTML = `<span class="spinner-border spinner-border-sm me-2 flex-shrink-0" role="status" aria-hidden="true"></span><span>UTR "<strong>${escapeHtml(utr)}</strong>" sent to counter! Auto-printing will begin as soon as staff confirms.</span>`;
    statusBox.classList.remove('d-none');
  } catch (err) {
    showAlert(err.message);
  } finally {
    setBtnLoading(btn, false);
    btn.disabled = false;
  }
}

async function showCompletedOrder(orderIdentifier) {
  state.isPaymentBusy = false;
  clearAllPayBtnLoading();
  stopKioskCashPolling();
  stopKioskUpiPolling();
  state.idleSecondsLeft = Number(state.settings.kiosk_idle_timeout_seconds || 90);
  els.idleCountdownBadge.classList.add('d-none');
  state.completedOrderId = orderIdentifier;
  setActiveStep(4);
  if (window.innerWidth < 992) window.scrollTo({ top: 0, behavior: 'smooth' });
  await pollOrderStatus();
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(pollOrderStatus, 800);
}

async function pollOrderStatus() {
  if (!state.completedOrderId) return;
  try {
    const order = await apiFetch(`/api/orders/${encodeURIComponent(state.completedOrderId)}`);
    const payRefDisplay =
      order.paymentMethod === 'cash_counter'
        ? `Cash at Counter (${order.razorpayPaymentId || '-'})`
        : order.paymentMethod === 'upi_counter'
          ? `UPI at Counter (${order.razorpayPaymentId || '-'})`
          : order.razorpayPaymentId || '-';
    document.getElementById('receiptOrderNumber').textContent = order.orderNumber || order.orderUuid;
    document.getElementById('receiptPaymentId').textContent = payRefDisplay;
    document.getElementById('livePrinterName').textContent = order.printerName || '-';
    document.getElementById('btnDownloadInvoice').href = `/api/orders/${encodeURIComponent(order.orderUuid)}/invoice`;

    if (order.barcode?.value) {
      window.JsBarcode('#receiptBarcodeSvg', order.barcode.value, {
        format: 'CODE128',
        lineColor: '#0f172a',
        width: 2,
        height: 64,
        displayValue: true,
      });
      new window.QRCode(document.getElementById('receiptQrContainer'), {
        text: order.barcode.qrPayload,
        width: 130,
      });
    }

    document.getElementById('receiptSummaryRows').innerHTML = `
      <div class="sp-price-row"><span>Mode / Paper / Sides</span><strong>${order.colorMode.toUpperCase()} &bull; ${order.paperSize} &bull; ${order.sides}</strong></div>
      <div class="sp-price-row"><span>Pages &times; Copies</span><strong>${order.selectedPageCount} &times; ${order.copies} (${order.physicalSheets} sheets)</strong></div>
      <div class="sp-price-row"><span>Total Paid (incl. GST)</span><strong>₹${order.totalAmount}</strong></div>
      <div class="mt-3 pt-2 border-top text-center text-muted" style="font-size: 0.78rem;">
        Developed by: <strong class="text-dark">Rupam Mandal</strong>
      </div>
    `;

    renderPrintProgress(order);

    if (order.orderStatus === 'completed' || order.orderStatus === 'failed') {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  } catch {
    // Keep polling transiently
  }
}

function renderPrintProgress(order) {
  const latestJob = order.jobs?.[0];
  const jobStatus = latestJob?.status || order.orderStatus;
  const steps = [
    { key: 'paid', label: 'Payment Verified & Barcode Issued' },
    { key: 'queued', label: 'Job Queued for Local Printer' },
    { key: 'claimed', label: 'Claimed by Windows Print Agent' },
    { key: 'printing', label: 'Sending to Printer Spooler & Printing' },
    { key: 'completed', label: 'Printing Completed — Collect Your Pages!' },
  ];

  const rankMap = {
    paid: 1,
    pending: 2,
    queued: 2,
    claimed: 3,
    downloading: 3,
    spooling: 4,
    printing: 4,
    completed: 5,
  };
  const rank = rankMap[jobStatus] || 1;
  const isErr = jobStatus === 'failed' || jobStatus === 'uncertain';

  const ul = document.getElementById('printProgressSteps');
  ul.innerHTML = steps
    .map((s, idx) => {
      const stepRank = idx + 1;
      let cls = '';
      let iconHtml = '<span class="text-muted flex-shrink-0">&bull;</span>';
      if (isErr && stepRank === 4) {
        cls = 'failed';
        iconHtml = '<span class="fw-bold flex-shrink-0">&#10005;</span>';
      } else if (stepRank < rank || (jobStatus === 'completed' && stepRank === 5)) {
        cls = 'done';
        iconHtml = '<span class="fw-bold flex-shrink-0">&#10003;</span>';
      } else if (stepRank === rank) {
        cls = 'active';
        iconHtml = '<span class="spinner-border spinner-border-sm text-primary flex-shrink-0" role="status" aria-hidden="true"></span>';
      }
      return `<li class="${cls}">${iconHtml}<span>${escapeHtml(s.label)}</span></li>`;
    })
    .join('');

  const errBox = document.getElementById('liveErrorBox');
  if (isErr) {
    errBox.textContent =
      latestJob?.error_message ||
      'Printer reported an issue or uncertain status. Please show your Order Barcode at the counter for immediate assistance.';
    errBox.classList.remove('d-none');
  } else {
    errBox.classList.add('d-none');
  }
}

async function resetKioskForNextCustomer(triggerOrEvent) {
  const triggerBtn =
    triggerOrEvent && triggerOrEvent.currentTarget instanceof HTMLElement
      ? triggerOrEvent.currentTarget
      : triggerOrEvent instanceof HTMLElement
        ? triggerOrEvent
        : null;
  if (triggerBtn) setBtnLoading(triggerBtn, true, 'Clearing...');
  stopKioskCashPolling();
  stopKioskUpiPolling();
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  state.isPaymentBusy = false;
  clearAllPayBtnLoading();
  state.orderUuid = null;
  state.documentToken = null;
  state.totalPages = 0;
  state.pdfDocProxy = null;
  state.latestCalculation = null;
  state.cashOrder = null;
  state.upiOrder = null;
  state.completedOrderId = null;

  document.getElementById('kioskCashBox').classList.add('d-none');
  document.getElementById('kioskUpiBox').classList.add('d-none');
  document.getElementById('kioskUpiStatusBox').classList.add('d-none');

  const ctx = els.pdfPreviewCanvas.getContext('2d');
  ctx.clearRect(0, 0, els.pdfPreviewCanvas.width, els.pdfPreviewCanvas.height);
  els.pdfFileInput.value = '';
  document.getElementById('customerNameInput').value = '';
  document.getElementById('customerPhoneInput').value = '';
  hideAlert();

  try {
    const res = await apiFetch('/api/customer/session/reset', { method: 'POST' });
    state.csrfToken = res.csrfToken;
  } catch {
    // Ignore
  } finally {
    if (triggerBtn) {
      setBtnLoading(triggerBtn, false);
      triggerBtn.disabled = false;
    }
  }
  setActiveStep(1);
  resetIdleTimer();
}

function resetIdleTimer() {
  const timeoutSec = Number(state.settings.kiosk_idle_timeout_seconds || 90);
  state.idleSecondsLeft = timeoutSec;
  els.idleCountdownBadge.classList.add('d-none');
  if (state.idleTimer) clearInterval(state.idleTimer);
  state.idleTimer = setInterval(() => {
    // Only count down when customer has active state or completed receipt
    if (!state.orderUuid && !state.completedOrderId) return;
    state.idleSecondsLeft -= 1;
    if (state.idleSecondsLeft <= 20) {
      els.idleCountdownBadge.classList.remove('d-none');
      els.idleCountdownSec.textContent = String(Math.max(0, state.idleSecondsLeft));
    }
    if (state.idleSecondsLeft <= 0) {
      resetKioskForNextCustomer();
    }
  }, 1000);
}

function bindEvents() {
  ['click', 'keydown', 'touchstart', 'input'].forEach((evt) => {
    document.addEventListener(evt, () => {
      if (state.idleSecondsLeft < Number(state.settings.kiosk_idle_timeout_seconds || 90)) {
        state.idleSecondsLeft = Number(state.settings.kiosk_idle_timeout_seconds || 90);
        els.idleCountdownBadge.classList.add('d-none');
      }
    });
  });

  els.dropzone.addEventListener('click', () => els.pdfFileInput.click());
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') els.pdfFileInput.click();
  });
  els.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.dropzone.classList.add('dragover');
  });
  els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('dragover'));
  els.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('dragover');
    handleFileSelected(e.dataTransfer.files[0]);
  });

  els.pdfFileInput.addEventListener('change', (e) => handleFileSelected(e.target.files[0]));
  document.getElementById('btnChangePdf').addEventListener('click', () => setActiveStep(1));
  document.getElementById('btnResetKiosk').addEventListener('click', resetKioskForNextCustomer);
  document.getElementById('btnDoneNewCustomer').addEventListener('click', resetKioskForNextCustomer);

  document.getElementById('btnPrevPage').addEventListener('click', () =>
    renderPreviewPage(state.currentPreviewPage - 1)
  );
  document.getElementById('btnNextPage').addEventListener('click', () =>
    renderPreviewPage(state.currentPreviewPage + 1)
  );

  document.querySelectorAll('.sp-option-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.config[btn.dataset.group] = btn.dataset.value;
      syncOptionButtons();
      refreshPrice();
    });
  });

  document.getElementById('btnCopiesMinus').addEventListener('click', () => {
    state.config.copies = Math.max(1, state.config.copies - 1);
    els.copiesInput.value = String(state.config.copies);
    refreshPrice();
  });
  document.getElementById('btnCopiesPlus').addEventListener('click', () => {
    state.config.copies = Math.min(200, state.config.copies + 1);
    els.copiesInput.value = String(state.config.copies);
    refreshPrice();
  });
  els.copiesInput.addEventListener('input', () => {
    const val = Math.max(1, Math.min(200, Number(els.copiesInput.value || 1)));
    state.config.copies = val;
    debouncedRefreshPrice(250);
  });

  document.getElementById('btnRangeAll').addEventListener('click', () => {
    state.config.isCustomRange = false;
    els.pageRangeInput.classList.add('d-none');
    document.getElementById('btnRangeAll').className = 'btn btn-sm btn-primary fw-semibold flex-fill';
    document.getElementById('btnRangeCustom').className = 'btn btn-sm btn-outline-primary fw-semibold flex-fill';
    refreshPrice();
  });

  document.getElementById('btnRangeCustom').addEventListener('click', () => {
    state.config.isCustomRange = true;
    els.pageRangeInput.classList.remove('d-none');
    els.pageRangeInput.focus();
    document.getElementById('btnRangeCustom').className = 'btn btn-sm btn-primary fw-semibold flex-fill';
    document.getElementById('btnRangeAll').className = 'btn btn-sm btn-outline-primary fw-semibold flex-fill';
  });

  els.pageRangeInput.addEventListener('input', () => debouncedRefreshPrice(300));
  els.btnProceedToPay.addEventListener('click', startPaymentFlow);
  if (els.btnProceedCash) els.btnProceedCash.addEventListener('click', openKioskCashConfirmModal);
  const btnConfirmKioskCash = document.getElementById('btnConfirmKioskCash');
  if (btnConfirmKioskCash) {
    btnConfirmKioskCash.addEventListener('click', () => {
      const modalEl = document.getElementById('kioskCashConfirmModal');
      if (modalEl && window.bootstrap?.Modal) {
        try {
          const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
          modal.hide();
        } catch { }
      }
      startKioskCashPayment();
    });
  }
  const btnKioskCashCancel = document.getElementById('btnKioskCashCancel');
  if (btnKioskCashCancel) btnKioskCashCancel.addEventListener('click', cancelKioskCashSelection);
  els.btnProceedUpi.addEventListener('click', startKioskUpiPayment);
  document.getElementById('kioskUtrForm').addEventListener('submit', submitKioskUpiUtr);
}

bindEvents();
initSession().catch((err) => showAlert(`Failed to initialize kiosk: ${err.message}`));

