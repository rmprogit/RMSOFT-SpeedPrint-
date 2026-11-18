const PDFDocument = require('pdfkit');

function formatDateTimeDDMMYYYY(val) {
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

function generateOrderInvoicePdfBuffer({ order, items, payment, settings }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 42 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const shopName = settings?.shop_name || 'RMSoftSpeed';
    const shopAddress = settings?.shop_address || '';
    const gstin = settings?.shop_gstin || '';

    // Header
    doc.fontSize(20).fillColor('#0f172a').text(shopName, { align: 'left' });
    doc.fontSize(9.5).fillColor('#475569');
    if (shopAddress) doc.text(shopAddress);
    if (gstin) doc.text(`GSTIN: ${gstin}`);
    doc.moveDown(0.5);
    doc.moveTo(42, doc.y).lineTo(553, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.8);

    // Invoice Info
    doc.fontSize(14).fillColor('#0f172a').text('TAX INVOICE / PRINT RECEIPT');
    doc.moveDown(0.4);
    doc.fontSize(10).fillColor('#1e293b');
    doc.text(`Order / Barcode ID: ${order.order_number || order.order_uuid}`);
    doc.text(`Order Date: ${formatDateTimeDDMMYYYY(order.paid_at || order.created_at)}`);
    doc.text(`Payment Status: ${String(order.payment_status).toUpperCase()}`);
    if (payment?.method === 'cash_counter') {
      doc.text('Payment Method: Cash at Counter');
      if (payment?.razorpay_payment_id) {
        doc.text(`Counter Payment Ref: ${payment.razorpay_payment_id}`);
      }
      if (payment?.razorpay_order_id) {
        doc.text(`Order Ref: ${payment.razorpay_order_id}`);
      }
    } else if (payment?.method === 'upi_counter') {
      doc.text('Payment Method: UPI at Counter');
      if (payment?.razorpay_payment_id) {
        doc.text(`Counter Payment Ref: ${payment.razorpay_payment_id}`);
      }
      if (payment?.razorpay_order_id) {
        doc.text(`Order Ref: ${payment.razorpay_order_id}`);
      }
    } else {
      if (payment?.razorpay_payment_id) {
        doc.text(`Razorpay Payment ID: ${payment.razorpay_payment_id}`);
      }
      if (payment?.razorpay_order_id) {
        doc.text(`Razorpay Order ID: ${payment.razorpay_order_id}`);
      }
    }
    if (order.customer_name || order.customer_phone || order.customer_email) {
      doc.text(
        `Customer: ${[order.customer_name, order.customer_phone, order.customer_email].filter(Boolean).join(' | ')}`
      );
    }

    doc.moveDown(1);

    // Items table header helper (also used on page breaks)
    const drawItemsHeader = () => {
      const tableTop = doc.y;
      doc.fontSize(9.5).fillColor('#0f172a');
      doc.text('Document & Print Spec', 42, tableTop, { width: 250 });
      doc.text('Pages / Sheets', 300, tableTop, { width: 90, align: 'right' });
      doc.text('Rate', 395, tableTop, { width: 65, align: 'right' });
      doc.text('Amount', 465, tableTop, { width: 88, align: 'right' });
      doc.y = tableTop + 14;
      doc.moveTo(42, doc.y).lineTo(553, doc.y).strokeColor('#94a3b8').stroke();
      doc.moveDown(0.4);
    };

    drawItemsHeader();

    const pageBottom = doc.page.height - doc.page.margins.bottom - 20;
    for (const item of items) {
      const spec = `${item.original_filename || 'document.pdf'}\n${String(item.color_mode || 'bw').toUpperCase()} | ${item.paper_size || 'A4'} | ${item.sides || 'single'} side | ${item.copies || 1} copy(s) | Pages: ${item.page_range_spec || 'all'}`;
      doc.fontSize(9);
      const specHeight = doc.heightOfString(spec, { width: 250 });
      const rowHeight = Math.max(specHeight, 28) + 6;
      if (doc.y + rowHeight > pageBottom) {
        doc.addPage();
        drawItemsHeader();
      }
      const y = doc.y;
      doc.fontSize(9).fillColor('#334155').text(spec, 42, y, { width: 250 });
      const endY = doc.y;
      doc.text(`${item.printable_pages}p / ${item.physical_sheets}s`, 300, y, { width: 90, align: 'right' });
      doc.text(`INR ${item.unit_price}`, 395, y, { width: 65, align: 'right' });
      doc.text(`INR ${item.line_subtotal}`, 465, y, { width: 88, align: 'right' });
      doc.y = Math.max(endY, y + 28) + 6;
    }

    if (doc.y + 130 > pageBottom) {
      doc.addPage();
    }

    doc.moveTo(42, doc.y).lineTo(553, doc.y).strokeColor('#cbd5e1').stroke();
    doc.moveDown(0.6);

    // Totals
    const addTotalRow = (label, value, bold = false) => {
      const y = doc.y;
      doc.fontSize(bold ? 11 : 9.5).fillColor(bold ? '#0f172a' : '#334155');
      doc.text(label, 310, y, { width: 150, align: 'right' });
      doc.text(`INR ${value}`, 465, y, { width: 88, align: 'right' });
      doc.moveDown(0.45);
    };

    addTotalRow('Subtotal', order.subtotal_amount);
    if (Number(order.discount_amount) > 0) {
      addTotalRow('Discount', `-${order.discount_amount}`);
    }
    if (Number(order.min_order_adjustment) > 0) {
      addTotalRow('Minimum Order Adjustment', order.min_order_adjustment);
    }
    addTotalRow('Taxable Value', order.taxable_amount);
    addTotalRow(`GST (${order.gst_rate}%)`, order.gst_amount);
    addTotalRow('Total Paid', order.total_amount, true);

    doc.moveDown(1.5);
    doc.fontSize(8.5).fillColor('#64748b').text(
      'Thank you for printing with RMSoftSpeed. Retain your Order Barcode for counter support or authorized reprint checks.',
      { align: 'center' }
    );
    doc.moveDown(0.4);
    doc.fontSize(8.5).fillColor('#1d4ed8').text(
      'Developed by: Rupam Mandal',
      { align: 'center' }
    );

    doc.end();
  });
}

module.exports = {
  generateOrderInvoicePdfBuffer,
};

