const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.FORCE_DB_DOC_STORAGE = 'true';

const db = require('../../src/config/database');
const documentStorageService = require('../../src/services/documentStorageService');
const retentionService = require('../../src/services/retentionService');

test('retentionService.purgeOrderDocuments purges stored_documents and files while preserving line items', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'retention-test-'));
  const origPdfFile = path.join(tmpDir, 'uploaded_orig.pdf');
  const procPdfFile = path.join(tmpDir, 'processed_job.pdf');
  await fsp.writeFile(origPdfFile, Buffer.from('%PDF-1.4 sample'));
  await fsp.writeFile(procPdfFile, Buffer.from('%PDF-1.4 processed'));

  const deletedDocKeys = [];
  const executedSqls = [];

  const originalDeleteStored = documentStorageService.deleteStoredDocument;
  documentStorageService.deleteStoredDocument = async (key) => {
    deletedDocKeys.push(key);
    return true;
  };

  const originalPool = db.getPool();
  db.setPool({
    execute: async (sql, params) => {
      executedSqls.push({ sql: String(sql), params });
      if (String(sql).includes('FROM print_orders o')) {
        return [
          [
            {
              order_id: 101,
              order_uuid: 'uuid-101',
              item_id: 501,
              document_token: 'doc-token-101',
              original_pdf_path: origPdfFile,
              processed_pdf_path: procPdfFile,
              // Line item preserved attributes
              original_filename: 'Customer_Report.pdf',
              total_pages: 5,
              printable_pages: 5,
              copies: 2,
              subtotal: '20.00',
              color_mode: 'bw',
              sides: 'single',
            },
          ],
          [],
        ];
      }
      return [{ affectedRows: 1 }, []];
    },
  });

  try {
    const result = await retentionService.purgeOrderDocuments(101);
    assert.equal(result.purged, true);

    // Verify physical files were safely unlinked
    assert.equal(fs.existsSync(origPdfFile), false, 'Original PDF file should be deleted');
    assert.equal(fs.existsSync(procPdfFile), false, 'Processed PDF file should be deleted');

    // Verify stored_documents table keys were purged
    assert.ok(deletedDocKeys.includes('upload:doc-token-101'), 'upload document blob should be purged from stored_documents');
    assert.ok(deletedDocKeys.includes('processed:uuid-101'), 'processed document blob should be purged from stored_documents');

    // Verify database updates were executed
    const orderItemsUpdate = executedSqls.find((s) => s.sql.includes('UPDATE print_order_items SET original_pdf_path = NULL'));
    assert.ok(orderItemsUpdate, 'print_order_items paths should be cleared');
    assert.deepEqual(orderItemsUpdate.params, [501]);

    const orderPurgedUpdate = executedSqls.find((s) => s.sql.includes('UPDATE print_orders SET document_purged_at = NOW()'));
    assert.ok(orderPurgedUpdate, 'print_orders.document_purged_at should be stamped');
    assert.deepEqual(orderPurgedUpdate.params, [101]);
  } finally {
    documentStorageService.deleteStoredDocument = originalDeleteStored;
    db.setPool(originalPool);
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => { });
  }
});
