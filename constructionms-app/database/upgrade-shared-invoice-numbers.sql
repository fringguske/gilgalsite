-- One supplier invoice letter can list several materials. Each material (purchase order) is still captured as its own
-- invoice record, so the same invoice number may now appear on several orders from the same supplier.
-- The same order still cannot take the same invoice number twice.
-- Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again. Changes no data.
BEGIN;

SET LOCAL search_path TO public;

CREATE UNIQUE INDEX IF NOT EXISTS "IX_SupplierInvoices_SupplierId_InvoiceNumber_PurchaseOrderId"
    ON "SupplierInvoices" ("SupplierId", "InvoiceNumber", "PurchaseOrderId");
DROP INDEX IF EXISTS "IX_SupplierInvoices_SupplierId_InvoiceNumber";

COMMIT;
