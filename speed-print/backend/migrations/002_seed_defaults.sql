-- ============================================================================
-- SPEED PRINT - Default Seed Data (Printers, Pricing, System Settings)
-- Safe idempotent inserts via INSERT IGNORE / ON DUPLICATE KEY UPDATE
-- ============================================================================

-- Default Printers matching SPEED PRINT hardware specification
-- Note: windows_printer_name must match exact Windows Print Spooler queue name
-- and can be updated from Admin Dashboard -> Printer Management.
INSERT INTO printers (
  printer_code, display_name, windows_printer_name, driver_name,
  printer_type, supports_color, supports_duplex, supported_paper_sizes,
  status, status_message, is_enabled, is_default
) VALUES
(
  'BW-IR2870',
  'Canon imageRUNNER 2870',
  'Canon imageRUNNER 2870',
  'Canon Generic Plus PCL6',
  'bw',
  0,
  1,
  JSON_ARRAY('A4', 'A3', 'Letter'),
  'unknown',
  'Awaiting Windows Print Agent capability verification',
  1,
  1
),
(
  'COLOR-G3730',
  'Canon PIXMA G3730',
  'Canon PIXMA G3730',
  'Canon G3070 series',
  'color',
  1,
  0,
  JSON_ARRAY('A4', 'Letter'),
  'unknown',
  'Awaiting Windows Print Agent capability verification',
  1,
  1
)
ON DUPLICATE KEY UPDATE
  display_name = VALUES(display_name);

-- Default Pricing Rules (editable from Admin Dashboard)
INSERT INTO print_pricing (
  color_mode, sides, paper_size, pricing_unit, unit_price, min_order_amount, discount_percent, is_active
) VALUES
-- A4 Rates (Initial spec: B&W single ₹2/page, Color single ₹10/page, B&W double ₹3/sheet, Color double ₹15/sheet)
('bw',    'single', 'A4',     'per_page',  2.00,  0.00, 0.00, 1),
('color', 'single', 'A4',     'per_page',  10.00, 0.00, 0.00, 1),
('bw',    'double', 'A4',     'per_sheet', 3.00,  0.00, 0.00, 1),
('color', 'double', 'A4',     'per_sheet', 15.00, 0.00, 0.00, 1),
-- Letter Rates
('bw',    'single', 'Letter', 'per_page',  2.00,  0.00, 0.00, 1),
('color', 'single', 'Letter', 'per_page',  10.00, 0.00, 0.00, 1),
('bw',    'double', 'Letter', 'per_sheet', 3.00,  0.00, 0.00, 1),
('color', 'double', 'Letter', 'per_sheet', 15.00, 0.00, 0.00, 1),
-- A3 Rates
('bw',    'single', 'A3',     'per_page',  4.00,  0.00, 0.00, 1),
('color', 'single', 'A3',     'per_page',  20.00, 0.00, 0.00, 1),
('bw',    'double', 'A3',     'per_sheet', 6.00,  0.00, 0.00, 1),
('color', 'double', 'A3',     'per_sheet', 30.00, 0.00, 0.00, 1)
ON DUPLICATE KEY UPDATE
  color_mode = VALUES(color_mode);

-- System Settings
INSERT INTO system_settings (setting_key, setting_value, value_type, description, is_public) VALUES
('shop_name', 'RMSoftSpeed', 'string', 'Display name on kiosk and receipts', 1),
('shop_tagline', 'Automated Self-Service PDF Printing', 'string', 'Subtitle on customer kiosk', 1),
('shop_gstin', '', 'string', 'Shop GSTIN printed on tax invoices', 1),
('shop_address', 'RMSoftSpeed Kiosk Center', 'string', 'Shop address for receipts and invoices', 1),
('gst_enabled', 'true', 'boolean', 'Apply GST on taxable print order total', 1),
('gst_rate_percent', '18.00', 'number', 'GST percentage rate', 1),
('global_min_order_amount', '0.00', 'number', 'Shop-wide minimum order subtotal before GST (INR)', 1),
('global_discount_percent', '0.00', 'number', 'Shop-wide promotional discount percentage', 1),
('kiosk_idle_timeout_seconds', '90', 'number', 'Seconds of inactivity before kiosk clears session', 1),
('max_pdf_size_mb', '50', 'number', 'Maximum uploaded PDF size in MB', 1),
('max_copies', '200', 'number', 'Maximum copies per order', 1),
('unpaid_retention_minutes', '30', 'number', 'Delete unpaid temporary PDFs after N minutes', 0),
('paid_retention_hours', '24', 'number', 'Delete printed customer PDFs after N hours', 0)
ON DUPLICATE KEY UPDATE
  setting_key = VALUES(setting_key);

