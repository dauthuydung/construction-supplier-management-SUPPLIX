CREATE TABLE IF NOT EXISTS SupplierRating (
 rating_id VARCHAR(20) NOT NULL PRIMARY KEY,
 po_id VARCHAR(20) NOT NULL,
 quality_rating TINYINT NOT NULL CHECK (quality_rating BETWEEN 1 AND 5),
 price_rating TINYINT NOT NULL CHECK (price_rating BETWEEN 1 AND 5),
 delivery_rating TINYINT NOT NULL CHECK (delivery_rating BETWEEN 1 AND 5),
 communication_rating TINYINT NOT NULL CHECK (communication_rating BETWEEN 1 AND 5),
 overall_rating DECIMAL(3,2) GENERATED ALWAYS AS ((quality_rating+price_rating+delivery_rating+communication_rating)/4.0) STORED,
 comments TEXT,
 created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
 UNIQUE KEY uq_rating_po (po_id),
 CONSTRAINT fk_rating_po FOREIGN KEY (po_id) REFERENCES PurchaseOrder(po_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
