-- =====================================================================
-- SUPPLIX - DEMO DATA
-- Project: Riverside Avenue Drainage & Sidewalk Upgrade (P101)
--
-- Suppliers and materials come from the Assignment 3 ETL data.
-- Prices are based on HistoricalTransaction.price_per_unit (+/- 5-15%).
--
-- The four RFQs are at different stages so every step of the story
-- can be shown in the live demo:
--   RFQ_D01  closed  -> PO fulfilled, delivered on time   (full story)
--   RFQ_D02  closed  -> PO in progress, delivery delayed  (dashboard alert)
--   RFQ_D03  open    -> 3 quotations, 1 invited, 1 declined
--                       (Compare / Accept / Quote / Decline live)
--   RFQ_D04  draft   -> no invitations yet (recommended suppliers)
--
-- Re-runnable: the first section removes only the demo records.
-- Run: mysql SUPPLIX_A3_SUBMISSION < demo/demo_data.sql
-- =====================================================================

START TRANSACTION;

-- ---------------------------------------------------------------------
-- 0. REMOVE PREVIOUS DEMO RECORDS (children first)
-- ---------------------------------------------------------------------

DELETE FROM Delivery       WHERE po_id IN ('PO_D01', 'PO_D02');
DELETE FROM PO_Item        WHERE po_id IN ('PO_D01', 'PO_D02');
DELETE FROM PurchaseOrder  WHERE po_id IN ('PO_D01', 'PO_D02');
DELETE FROM Quotation_Item WHERE quotation_id LIKE 'QT_D0%';
DELETE FROM Quotation      WHERE quotation_id LIKE 'QT_D0%';
DELETE FROM RFQ_Supplier   WHERE rfq_id LIKE 'RFQ_D0%';
DELETE FROM RFQ_Item       WHERE rfq_id LIKE 'RFQ_D0%';
DELETE FROM RFQ            WHERE rfq_id LIKE 'RFQ_D0%';
DELETE FROM SupplierMaterial
WHERE (supplier_id, material_id) IN (
    ('08184297','70993218'), ('08184297','65181648'), ('08184297','89788677'), ('08184297','46843172'),
    ('05022605','70993218'), ('05022605','65181648'), ('05022605','01980765'), ('05022605','46843172'),
    ('41362204','89788677'), ('41362204','46843172'), ('41362204','13718431'), ('41362204','05334035'),
    ('19549147','89788677'), ('19549147','46843172'), ('19549147','01980765'),
    ('28223899','13718431'), ('28223899','05334035'), ('28223899','01980765'),
    ('91265491','13718431'), ('91265491','05334035'),
    ('25510665','13718431'), ('25510665','01980765'),
    ('72053441','89788677'), ('72053441','70993218')
);
DELETE FROM Project WHERE project_id = 'P101';

-- ---------------------------------------------------------------------
-- 1. PROJECT (owned by the general contractor U001)
-- ---------------------------------------------------------------------

INSERT INTO Project (project_id, owner_user_id, name, location, status, start_date, end_date)
VALUES ('P101', 'U001', 'Riverside Avenue Drainage & Sidewalk Upgrade',
        'Riverton, NY', 'active', '2026-10-01', '2027-03-31');

-- ---------------------------------------------------------------------
-- 2. SUPPLIER CATALOGUES (story a: suppliers post what they can provide)
-- ---------------------------------------------------------------------

INSERT INTO SupplierMaterial (supplier_id, material_id, unit_price, stock_available) VALUES
-- Ace-Concrete
('08184297', '70993218',  195.0000, TRUE),   -- PVC drainage pipe D100 (m)
('08184297', '65181648', 2150.0000, TRUE),   -- RC pipe D600 (m)
('08184297', '89788677', 1080.0000, TRUE),   -- Architectural concrete
('08184297', '46843172', 2450.0000, FALSE),  -- Asphalt surfacing (t)
-- Beacon Aggregates
('05022605', '70993218',  210.0000, TRUE),
('05022605', '65181648', 2240.0000, TRUE),
('05022605', '01980765', 1180.0000, TRUE),   -- RC pipe D300 (m)
('05022605', '46843172', 2380.0000, TRUE),
-- Horizon Masonry
('41362204', '89788677', 1050.0000, TRUE),
('41362204', '46843172', 2360.0000, TRUE),
('41362204', '13718431',  740.0000, TRUE),   -- Concrete floor tiles 60mm (m2)
('41362204', '05334035',  210.0000, TRUE),   -- Paint (m2)
-- Premier Construction
('19549147', '89788677', 1120.0000, TRUE),
('19549147', '46843172', 2420.0000, TRUE),
('19549147', '01980765', 1150.0000, TRUE),
-- Cornerstone Aggregates
('28223899', '13718431',  760.0000, TRUE),
('28223899', '05334035',  205.0000, TRUE),
('28223899', '01980765', 1220.0000, TRUE),
-- Riverbend Construction
('91265491', '13718431',  720.0000, TRUE),
('91265491', '05334035',  215.0000, TRUE),
-- Harbor Scaffolding
('25510665', '13718431',  700.0000, TRUE),
('25510665', '01980765', 1250.0000, FALSE),
-- Central Concrete
('72053441', '89788677', 1100.0000, TRUE),
('72053441', '70993218',  205.0000, TRUE);

-- ---------------------------------------------------------------------
-- 3. RFQ_D01 - Phase 1 drainage pipes (closed, fulfilled)
-- ---------------------------------------------------------------------

INSERT INTO RFQ (rfq_id, project_id, created_by, deadline, status, created_at)
VALUES ('RFQ_D01', 'P101', 'U001', '2026-10-20', 'closed', '2026-10-06 09:15:00');

INSERT INTO RFQ_Item (rfq_item_id, rfq_id, material_id, quantity, required_date) VALUES
('RI_D01_1', 'RFQ_D01', '70993218', 420, '2026-11-25'),
('RI_D01_2', 'RFQ_D01', '65181648', 180, '2026-11-25');

INSERT INTO RFQ_Supplier (rfq_id, supplier_id, status, invited_at) VALUES
('RFQ_D01', '08184297', 'responded', '2026-10-06 09:30:00'),
('RFQ_D01', '05022605', 'responded', '2026-10-06 09:30:00');

INSERT INTO Quotation (quotation_id, rfq_id, supplier_id, delivery_terms, status, created_at) VALUES
('QT_D01_A', 'RFQ_D01', '08184297', 'Delivered to site by truck, unloading included. Net 30.', 'accepted', '2026-10-12 14:05:00'),
('QT_D01_B', 'RFQ_D01', '05022605', 'Ex-works pickup; delivery +3% of order value. Net 45.',   'rejected', '2026-10-14 10:40:00');

INSERT INTO Quotation_Item (quotation_item_id, quotation_id, rfq_item_id, unit_price, quantity, delivery_date) VALUES
('QI_D01_A1', 'QT_D01_A', 'RI_D01_1',  195, 420, '2026-11-20'),
('QI_D01_A2', 'QT_D01_A', 'RI_D01_2', 2150, 180, '2026-11-20'),
('QI_D01_B1', 'QT_D01_B', 'RI_D01_1',  210, 420, '2026-11-24'),
('QI_D01_B2', 'QT_D01_B', 'RI_D01_2', 2240, 180, '2026-11-24');

INSERT INTO PurchaseOrder (po_id, quotation_id, created_by, status, created_at)
VALUES ('PO_D01', 'QT_D01_A', 'U001', 'fulfilled', '2026-10-22 11:00:00');

INSERT INTO PO_Item (po_item_id, po_id, quotation_item_id, quantity, agreed_unit_price) VALUES
('POI_D01_1', 'PO_D01', 'QI_D01_A1', 420,  195),
('POI_D01_2', 'PO_D01', 'QI_D01_A2', 180, 2150);

INSERT INTO Delivery (delivery_id, po_id, status, estimated_date, actual_date, delay_reason)
VALUES ('DLV_D01', 'PO_D01', 'delivered', '2026-11-20', '2026-11-19', NULL);

-- ---------------------------------------------------------------------
-- 4. RFQ_D02 - Phase 2 concrete & paving (closed, delivery delayed)
-- ---------------------------------------------------------------------

INSERT INTO RFQ (rfq_id, project_id, created_by, deadline, status, created_at)
VALUES ('RFQ_D02', 'P101', 'U001', '2026-11-10', 'closed', '2026-10-27 08:45:00');

INSERT INTO RFQ_Item (rfq_item_id, rfq_id, material_id, quantity, required_date) VALUES
('RI_D02_1', 'RFQ_D02', '89788677',  95, '2026-12-05'),
('RI_D02_2', 'RFQ_D02', '46843172',  60, '2026-12-05');

INSERT INTO RFQ_Supplier (rfq_id, supplier_id, status, invited_at) VALUES
('RFQ_D02', '41362204', 'responded', '2026-10-27 09:00:00'),
('RFQ_D02', '19549147', 'responded', '2026-10-27 09:00:00');

INSERT INTO Quotation (quotation_id, rfq_id, supplier_id, delivery_terms, status, created_at) VALUES
('QT_D02_A', 'RFQ_D02', '41362204', 'Ready-mix delivered in two pours; asphalt by dump truck. Net 30.', 'accepted', '2026-11-03 16:20:00'),
('QT_D02_B', 'RFQ_D02', '19549147', 'Single delivery, site must provide crane access. Net 30.',          'rejected', '2026-11-05 09:10:00');

INSERT INTO Quotation_Item (quotation_item_id, quotation_id, rfq_item_id, unit_price, quantity, delivery_date) VALUES
('QI_D02_A1', 'QT_D02_A', 'RI_D02_1', 1050, 95, '2026-12-03'),
('QI_D02_A2', 'QT_D02_A', 'RI_D02_2', 2360, 60, '2026-12-03'),
('QI_D02_B1', 'QT_D02_B', 'RI_D02_1', 1120, 95, '2026-12-04'),
('QI_D02_B2', 'QT_D02_B', 'RI_D02_2', 2420, 60, '2026-12-04');

INSERT INTO PurchaseOrder (po_id, quotation_id, created_by, status, created_at)
VALUES ('PO_D02', 'QT_D02_A', 'U001', 'in_progress', '2026-11-12 10:30:00');

INSERT INTO PO_Item (po_item_id, po_id, quotation_item_id, quantity, agreed_unit_price) VALUES
('POI_D02_1', 'PO_D02', 'QI_D02_A1', 95, 1050),
('POI_D02_2', 'PO_D02', 'QI_D02_A2', 60, 2360);

INSERT INTO Delivery (delivery_id, po_id, status, estimated_date, actual_date, delay_reason)
VALUES ('DLV_D02', 'PO_D02', 'delayed', '2026-12-03', NULL,
        'Asphalt plant under maintenance; supplier will confirm a new date this week.');

-- ---------------------------------------------------------------------
-- 5. RFQ_D03 - Phase 3 sidewalk tiles & painting (open: decide live)
-- ---------------------------------------------------------------------

INSERT INTO RFQ (rfq_id, project_id, created_by, deadline, status, created_at)
VALUES ('RFQ_D03', 'P101', 'U001', '2026-12-20', 'open', '2026-11-28 13:00:00');

INSERT INTO RFQ_Item (rfq_item_id, rfq_id, material_id, quantity, required_date) VALUES
('RI_D03_1', 'RFQ_D03', '13718431',  650, '2027-01-05'),
('RI_D03_2', 'RFQ_D03', '05334035', 1200, '2027-01-05');

INSERT INTO RFQ_Supplier (rfq_id, supplier_id, status, invited_at) VALUES
('RFQ_D03', '28223899', 'responded', '2026-11-28 13:20:00'),  -- Cornerstone Aggregates
('RFQ_D03', '91265491', 'responded', '2026-11-28 13:20:00'),  -- Riverbend Construction
('RFQ_D03', '25510665', 'responded', '2026-11-28 13:20:00'),  -- Harbor Scaffolding
('RFQ_D03', '41362204', 'invited',   '2026-11-28 13:20:00'),  -- Horizon Masonry: respond live
('RFQ_D03', '72053441', 'declined',  '2026-11-28 13:20:00');  -- Central Concrete: no capacity

INSERT INTO Quotation (quotation_id, rfq_id, supplier_id, delivery_terms, status, created_at) VALUES
('QT_D03_A', 'RFQ_D03', '28223899', 'Tiles on pallets, forklift unloading included. Net 30.',      'pending', '2026-12-01 10:15:00'),
('QT_D03_B', 'RFQ_D03', '91265491', 'Two deliveries (tiles first, paint second). Net 30.',         'pending', '2026-12-02 15:40:00'),
('QT_D03_C', 'RFQ_D03', '25510665', 'Tiles only - paint not in our catalogue. Net 15.',           'pending', '2026-12-03 09:05:00');

INSERT INTO Quotation_Item (quotation_item_id, quotation_id, rfq_item_id, unit_price, quantity, delivery_date) VALUES
-- Cornerstone: lowest paint price
('QI_D03_A1', 'QT_D03_A', 'RI_D03_1', 760,  650, '2026-12-28'),
('QI_D03_A2', 'QT_D03_A', 'RI_D03_2', 205, 1200, '2026-12-28'),
-- Riverbend: lowest total, but paint arrives after the required date
('QI_D03_B1', 'QT_D03_B', 'RI_D03_1', 720,  650, '2026-12-30'),
('QI_D03_B2', 'QT_D03_B', 'RI_D03_2', 215, 1200, '2027-01-08'),
-- Harbor Scaffolding: cheapest tiles, but quotes only one item
('QI_D03_C1', 'QT_D03_C', 'RI_D03_1', 700,  650, '2026-12-22');

-- ---------------------------------------------------------------------
-- 6. RFQ_D04 - Phase 4 drainage extension (draft, nobody invited yet)
-- ---------------------------------------------------------------------

INSERT INTO RFQ (rfq_id, project_id, created_by, deadline, status, created_at)
VALUES ('RFQ_D04', 'P101', 'U001', '2027-01-15', 'draft', '2026-12-05 17:30:00');

INSERT INTO RFQ_Item (rfq_item_id, rfq_id, material_id, quantity, required_date) VALUES
('RI_D04_1', 'RFQ_D04', '01980765', 240, '2027-02-15');

COMMIT;
