# SPEED PRINT – Entity Relationship Diagram (ER Diagram)

```mermaid
erDiagram
    users ||--o{ printer_agents : "registers / revokes"
    users ||--o{ print_pricing : "updates"
    users ||--o{ reprint_logs : "requests / approves"
    users ||--o{ admin_activity_logs : "performs"
    users ||--o{ system_settings : "updates"
    users ||--o{ barcode_records : "scans"
    users ||--o{ print_jobs : "recovers"

    customers ||--o{ print_orders : "places"
    printers ||--o{ print_orders : "assigned_to"
    printers ||--o{ print_queue : "targets"
    printers ||--o{ print_jobs : "executes"
    printers ||--o{ print_logs : "logs"

    print_orders ||--|{ print_order_items : "contains"
    print_orders ||--o{ print_payments : "paid_via"
    print_orders ||--o| barcode_records : "generates"
    print_orders ||--o{ print_queue : "enqueues"
    print_orders ||--o{ print_jobs : "spawns"
    print_orders ||--o{ reprint_logs : "reprinted_in"
    print_orders ||--o{ print_logs : "audited_by"

    print_order_items ||--o{ print_queue : "scheduled_for"
    print_queue ||--|| print_jobs : "dispatches"
    printer_agents ||--o{ print_jobs : "claims_and_prints"
    printer_agents ||--o{ print_logs : "emits"
    print_jobs ||--o{ print_logs : "records"

    payment_webhook_events {
        bigint id PK
        varchar event_id UK
        varchar event_type
        varchar razorpay_order_id
        varchar razorpay_payment_id
        tinyint signature_valid
        varchar processing_status
    }

    print_pricing {
        bigint id PK
        enum color_mode
        enum sides
        enum paper_size
        enum pricing_unit
        decimal unit_price
        decimal min_order_amount
        decimal discount_percent
    }

    system_settings {
        bigint id PK
        varchar setting_key UK
        text setting_value
        enum value_type
        tinyint is_public
    }
```

