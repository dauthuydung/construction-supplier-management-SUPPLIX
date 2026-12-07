// =====================================
// SUPPLIX - QUOTATION MANAGEMENT
// =====================================

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

router.connection = null;
const {scope,guard} = require('../middleware/transactions');
router.use(guard(router,'quotations'));

// =====================================
// HELPER FUNCTIONS
// =====================================

function query(connection, sql, params = []) {
    return new Promise((resolve, reject) => {
        connection.query(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve(rows);
        });
    });
}

function beginTransaction(connection) {
    return new Promise((resolve, reject) => {
        connection.beginTransaction(err => {
            if (err) return reject(err);
            resolve();
        });
    });
}

function commitTransaction(connection) {
    return new Promise((resolve, reject) => {
        connection.commit(err => {
            if (err) return reject(err);
            resolve();
        });
    });
}

function rollbackTransaction(connection) {
    return new Promise(resolve => {
        connection.rollback(err => {
            if (err) console.error('Rollback error:', err);
            resolve();
        });
    });
}

function generateId(prefix) {
    return prefix + crypto.randomBytes(6).toString('hex');
}

function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
}

function toArray(value) {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value : [value];
}

function handleDatabaseError(res, err, action) {
    console.error('Quotation ' + action + ' error:', err);
    // Business rule rejected by a database trigger (SIGNAL SQLSTATE '45000')
    if (err.code === 'ER_SIGNAL_EXCEPTION') {
        return res.status(400).send('Rule check failed: ' + err.sqlMessage);
    }
    if (err.code === 'ER_DUP_ENTRY') {
        const message = String(err.sqlMessage || err.message || '');
        if (message.includes('uq_one_accepted_quotation')) {
            return res.status(409).send('This RFQ already has an accepted Quotation. Only one Quotation per RFQ can be accepted.');
        }
        if (message.includes('uq_quotation_rfq_supplier')) {
            return res.status(409).send('This supplier has already submitted a Quotation for this RFQ.');
        }
        if (message.includes('uq_qi_quotation_item')) {
            return res.status(409).send('The same RFQ item cannot be quoted twice in one Quotation.');
        }
        return res.status(409).send('Quotation ID already exists.');
    }
    if (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_NO_REFERENCED_ROW') {
        return res.status(400).send('Invalid RFQ or Supplier. Make sure the supplier is invited to this RFQ first.');
    }
    if (err.code === 'ER_ROW_IS_REFERENCED_2' || err.code === 'ER_ROW_IS_REFERENCED') {
        return res.status(409).send('This record is referenced by other records and cannot be removed.');
    }
    return res.status(500).send('Unable to ' + action + ' Quotation. Please try again.');
}

// Returns the PO ID linked to a quotation, or null if no PO exists yet.
// A quotation that already has a PO is locked (cannot be edited or deleted).
async function getLinkedPoId(connection, quotationId) {
    const rows = await query(connection,
        `SELECT po_id FROM PurchaseOrder WHERE quotation_id = ?`,
        [quotationId]
    );
    return rows.length > 0 ? rows[0].po_id : null;
}

function sendSuccess(req, res) {
    if (req.get('HX-Request')) {
        res.set('HX-Redirect', '/quotations/');
        return res.sendStatus(200);
    }
    return res.redirect('/quotations/');
}

// =====================================
// 1. QUOTATION LIST + SEARCH
// =====================================

router.get('/', async (req, res) => {
    const search = String(req.query.search || '').trim();

    let sql = `
        SELECT
            q.quotation_id,
            q.rfq_id,
            q.supplier_id,
            s.company_name AS supplier_name,
            q.delivery_terms,
            q.status,
            DATE_FORMAT(q.created_at, '%Y-%m-%d %H:%i') AS created_at,
            (SELECT po.po_id FROM PurchaseOrder po
             WHERE po.quotation_id = q.quotation_id) AS po_id,
            (SELECT COALESCE(SUM(qi.unit_price * qi.quantity), 0)
             FROM Quotation_Item qi
             WHERE qi.quotation_id = q.quotation_id) AS total_amount
        FROM Quotation q
        LEFT JOIN Supplier s ON q.supplier_id = s.supplier_id
    `;

    const [condition, params] = scope(req.session.user, 'r', 'q');
    sql += `  JOIN RFQ r ON r.rfq_id=q.rfq_id  WHERE (${condition})`;
    if (search !== '') {
        sql += `
            AND (q.quotation_id LIKE ?
               OR q.rfq_id LIKE ?
               OR s.company_name LIKE ?)
        `;
        params.push('%' + search + '%', '%' + search + '%', '%' + search + '%');
    }

    sql += ` ORDER BY q.created_at DESC LIMIT 100`;

    try {
        const quotations = await query(router.connection, sql, params);
        quotations.forEach(q => {
            q.total_amount = formatMoney(q.total_amount);
            q.canEdit = req.session.user.role==='Supplier' && q.status === 'pending' && !q.po_id;
            q.canDelete = req.session.user.role==='Supplier' && q.status !== 'accepted' && !q.po_id;
        });
        return res.render('quotations/index', {
            layout: false,
            quotations,
            search
        });
    } catch (err) {
        console.error('Error loading Quotations:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 2. CREATE QUOTATION - DISPLAY FORM
// =====================================

router.get('/add', async (req, res) => {
    try {
        let rfqSuppliers = await query(router.connection, `
            SELECT
                rs.rfq_id,
                rs.supplier_id,
                s.company_name,
                r.project_id
            FROM RFQ_Supplier rs
            JOIN Supplier s ON rs.supplier_id = s.supplier_id
            JOIN RFQ r ON rs.rfq_id = r.rfq_id
            WHERE r.status = 'open'
              AND r.deadline >= CURDATE()
              AND rs.status = 'invited'
              AND NOT EXISTS (
                  SELECT 1 FROM Quotation q
                  WHERE q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id
              )
            ORDER BY rs.rfq_id ASC
        `);

        let rfqItems = await query(router.connection, `
            SELECT
                ri.rfq_item_id,
                ri.rfq_id,
                ri.material_id,
                m.name AS material_name,
                ri.quantity,
                m.unit
            FROM RFQ_Item ri
            JOIN Material m ON ri.material_id = m.material_id
            ORDER BY ri.rfq_id ASC
        `);

        rfqSuppliers=rfqSuppliers.filter(r=>r.supplier_id===req.session.user.supplier_id);
        rfqItems=rfqItems.filter(i=>rfqSuppliers.some(r=>r.rfq_id===i.rfq_id));
        // Coming from "Quote" on the invitation page: preselect that RFQ + supplier
        const preRfq = String(req.query.rfq_id || '').trim();
        const preSupplier = String(req.query.supplier_id || '').trim();
        rfqSuppliers.forEach(rs => {
            rs.selected = rs.rfq_id === preRfq && rs.supplier_id === preSupplier;
        });

        return res.render('quotations/add', {
            layout: false,
            rfqSuppliers,
            rfqItems: JSON.stringify(rfqItems)
        });
    } catch (err) {
        console.error('Error loading Create Quotation form:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 3. CREATE QUOTATION - SAVE
// =====================================

router.post('/add', async (req, res) => {
    const quotation_id = String(req.body.quotation_id || '').trim();
    const rfq_id = String(req.body.rfq_id || '').trim();
    const supplier_id = String(req.body.supplier_id || '').trim();
    const delivery_terms = String(req.body.delivery_terms || '').trim();
    // A supplier's new quotation always waits for the contractor's decision
    const status = 'pending';

    if (!quotation_id || quotation_id.length > 20) {
        return res.status(400).send('Invalid Quotation ID.');
    }
    if (!rfq_id || !supplier_id) {
        return res.status(400).send('Please select RFQ and Supplier.');
    }

    const rfqItemIds = toArray(req.body['rfq_item_id[]'] ?? req.body.rfq_item_id);
    const unitPrices = toArray(req.body['unit_price[]'] ?? req.body.unit_price);
    const quantities = toArray(req.body['quantity[]'] ?? req.body.quantity);
    const deliveryDates = toArray(req.body['delivery_date[]'] ?? req.body.delivery_date);

    if (rfqItemIds.length === 0) {
        return res.status(400).send('Please add at least one item.');
    }

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        // Suppliers can only respond to RFQs that are open
        const rfqRows = await query(connection,
            `SELECT status, deadline < CURDATE() AS is_past_deadline
             FROM RFQ WHERE rfq_id = ?`,
            [rfq_id]
        );
        if (rfqRows.length === 0 || rfqRows[0].status !== 'open') {
            await rollbackTransaction(connection);
            return res.status(400).send('Quotations can only be submitted for RFQs with status "open".');
        }
        if (rfqRows[0].is_past_deadline) {
            await rollbackTransaction(connection);
            return res.status(400).send('The deadline of this RFQ has passed, so no more quotations can be submitted.');
        }

        await query(connection, `
            INSERT INTO Quotation (quotation_id, rfq_id, supplier_id, delivery_terms, status)
            VALUES (?, ?, ?, ?, ?)
        `, [quotation_id, rfq_id, supplier_id, delivery_terms || null, status]);

        for (let i = 0; i < rfqItemIds.length; i++) {
            const rfq_item_id = String(rfqItemIds[i] || '').trim();
            const unit_price = String(unitPrices[i] || '').trim();
            const quantity = String(quantities[i] || '').trim();
            const delivery_date = String(deliveryDates[i] || '').trim();

            if (!rfq_item_id || !unit_price || !quantity || !isValidDate(delivery_date)) {
                await rollbackTransaction(connection);
                return res.status(400).send('Invalid item data at row ' + (i + 1));
            }

            await query(connection, `
                INSERT INTO Quotation_Item
                (quotation_item_id, quotation_id, rfq_item_id, unit_price, quantity, delivery_date)
                VALUES (?, ?, ?, ?, ?, ?)
            `, [generateId('QI_'), quotation_id, rfq_item_id, unit_price, quantity, delivery_date]);
        }

        // Mark the supplier's invitation as answered
        await query(connection, `
            UPDATE RFQ_Supplier SET status = 'responded'
            WHERE rfq_id = ? AND supplier_id = ?
        `, [rfq_id, supplier_id]);

        await commitTransaction(connection);
        transactionStarted = false;
        return sendSuccess(req, res);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'create');
    }
});

// =====================================
// 4. EDIT QUOTATION - DISPLAY FORM
// =====================================

router.get('/edit/:id', async (req, res) => {
    const quotationId = String(req.params.id || '').trim();

    try {
        const rows = await query(router.connection, `
            SELECT quotation_id, rfq_id, supplier_id, delivery_terms, status
            FROM Quotation WHERE quotation_id = ?
        `, [quotationId]);

        if (rows.length === 0) return res.status(404).send('Quotation not found.');

        const quotation = rows[0];
        quotation.statusPending  = quotation.status === 'pending';
        quotation.statusAccepted = quotation.status === 'accepted';
        quotation.statusRejected = quotation.status === 'rejected';
        quotation.po_id = await getLinkedPoId(router.connection, quotationId);
        // Only a pending quotation can still be changed
        quotation.canEdit = req.session.user.role==='Supplier' && quotation.statusPending && !quotation.po_id;

        const items = await query(router.connection, `
            SELECT
                qi.quotation_item_id,
                qi.rfq_item_id,
                qi.unit_price,
                qi.quantity,
                DATE_FORMAT(qi.delivery_date, '%Y-%m-%d') AS delivery_date,
                m.name AS material_name,
                m.unit AS material_unit
            FROM Quotation_Item qi
            JOIN RFQ_Item ri ON qi.rfq_item_id = ri.rfq_item_id
            JOIN Material m ON ri.material_id = m.material_id
            WHERE qi.quotation_id = ?
            ORDER BY qi.quotation_item_id ASC
        `, [quotationId]);

        let rfqSuppliers = await query(router.connection, `
            SELECT rs.rfq_id, rs.supplier_id, s.company_name
            FROM RFQ_Supplier rs
            JOIN Supplier s ON rs.supplier_id = s.supplier_id
            ORDER BY rs.rfq_id ASC
        `);

        rfqSuppliers=rfqSuppliers.filter(r=>r.rfq_id===quotation.rfq_id&&r.supplier_id===quotation.supplier_id);
        rfqSuppliers.forEach(rs => {
            rs.selected = rs.rfq_id === quotation.rfq_id && rs.supplier_id === quotation.supplier_id;
        });

        return res.render('quotations/edit', {
            layout: false,
            quotation,
            items,
            rfqSuppliers
        });
    } catch (err) {
        console.error('Error loading Edit Quotation form:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 5. EDIT QUOTATION - SAVE
// =====================================

router.post('/edit/:id', async (req, res) => {
    const quotationId = String(req.params.id || '').trim();
    const delivery_terms = String(req.body.delivery_terms || '').trim();
    const status = String(req.body.status || '').trim();

    // "accepted" is only set through Compare -> Accept,
    // which also rejects the other quotations and closes the RFQ
    if (!['pending', 'rejected'].includes(status)) {
        return res.status(400).send('Status can only be Pending or Rejected here. Use the Compare page to accept a quotation.');
    }

    const quotation_item_ids = toArray(req.body['quotation_item_id[]'] ?? req.body.quotation_item_id);
    const unitPrices = toArray(req.body['unit_price[]'] ?? req.body.unit_price);
    const quantities = toArray(req.body['quantity[]'] ?? req.body.quantity);
    const deliveryDates = toArray(req.body['delivery_date[]'] ?? req.body.delivery_date);

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        const existing = await query(connection,
            `SELECT quotation_id, status FROM Quotation WHERE quotation_id = ? FOR UPDATE`,
            [quotationId]
        );
        if (existing.length === 0) {
            await rollbackTransaction(connection);
            return res.status(404).send('Quotation not found.');
        }

        const linkedPoId = await getLinkedPoId(connection, quotationId);
        if (linkedPoId) {
            await rollbackTransaction(connection);
            return res.status(409).send('Quotation is locked because Purchase Order ' + linkedPoId + ' was created from it.');
        }

        if (existing[0].status !== 'pending') {
            await rollbackTransaction(connection);
            return res.status(409).send('Only pending quotations can be edited. This quotation is ' + existing[0].status + '.');
        }

        await query(connection, `
            UPDATE Quotation SET delivery_terms = ?, status = ?
            WHERE quotation_id = ?
        `, [delivery_terms || null, status, quotationId]);

        for (let i = 0; i < quotation_item_ids.length; i++) {
            const qiId = String(quotation_item_ids[i] || '').trim();
            const unit_price = String(unitPrices[i] || '').trim();
            const quantity = String(quantities[i] || '').trim();
            const delivery_date = String(deliveryDates[i] || '').trim();

            if (!qiId || !unit_price || !quantity || !isValidDate(delivery_date)) {
                await rollbackTransaction(connection);
                return res.status(400).send('Invalid item data at row ' + (i + 1));
            }

            await query(connection, `
                UPDATE Quotation_Item
                SET unit_price = ?, quantity = ?, delivery_date = ?
                WHERE quotation_item_id = ? AND quotation_id = ?
            `, [unit_price, quantity, delivery_date, qiId, quotationId]);
        }

        await commitTransaction(connection);
        transactionStarted = false;
        return sendSuccess(req, res);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'update');
    }
});

// =====================================
// 6. DELETE QUOTATION
// =====================================

router.delete('/delete/:id', async (req, res) => {
    const quotationId = String(req.params.id || '').trim();
    if (!quotationId || quotationId.length > 20) {
        return res.status(400).send('Invalid Quotation ID.');
    }

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        const existing = await query(connection,
            `SELECT quotation_id, rfq_id, supplier_id, status
             FROM Quotation WHERE quotation_id = ? FOR UPDATE`,
            [quotationId]
        );
        if (existing.length === 0) {
            await rollbackTransaction(connection);
            return res.status(404).send('Quotation not found.');
        }

        const linkedPoId = await getLinkedPoId(connection, quotationId);
        if (linkedPoId) {
            await rollbackTransaction(connection);
            return res.status(409).send('Quotation cannot be deleted because Purchase Order ' + linkedPoId + ' was created from it.');
        }

        // Deleting the winning quotation would leave a closed RFQ without a supplier
        if (existing[0].status === 'accepted') {
            await rollbackTransaction(connection);
            return res.status(409).send('An accepted quotation cannot be deleted. Accept another quotation on the Compare page first.');
        }

        await query(connection,
            `DELETE FROM Quotation_Item WHERE quotation_id = ?`,
            [quotationId]
        );
        await query(connection,
            `DELETE FROM Quotation WHERE quotation_id = ?`,
            [quotationId]
        );

        // The supplier has no quotation any more, so it may respond again
        await query(connection, `
            UPDATE RFQ_Supplier SET status = 'invited'
            WHERE rfq_id = ? AND supplier_id = ?
        `, [existing[0].rfq_id, existing[0].supplier_id]);

        await commitTransaction(connection);
        transactionStarted = false;

        res.set('HX-Redirect', '/quotations/');
        return res.sendStatus(200);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'delete');
    }
});

// =====================================
// 7. COMPARE QUOTATIONS OF ONE RFQ
// Contractor compares supplier prices side by side
// to decide which quotation to accept.
// =====================================

function formatMoney(value) {
    return Number(value).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 4 // matches DECIMAL(18,4) in the schema
    });
}

router.get('/compare/:rfqId', async (req, res) => {
    const rfqId = String(req.params.rfqId || '').trim();
    const connection = router.connection;

    try {
        const rfqRows = await query(connection, `
            SELECT rfq_id, project_id, status,
                   DATE_FORMAT(deadline, '%Y-%m-%d') AS deadline
            FROM RFQ WHERE rfq_id = ?
        `, [rfqId]);

        if (rfqRows.length === 0) return res.status(404).send('RFQ not found.');

        let rfqItems = await query(connection, `
            SELECT ri.rfq_item_id, ri.quantity,
                   DATE_FORMAT(ri.required_date, '%Y-%m-%d') AS required_date,
                   m.name AS material_name, m.unit
            FROM RFQ_Item ri
            JOIN Material m ON ri.material_id = m.material_id
            WHERE ri.rfq_id = ?
            ORDER BY m.name ASC
        `, [rfqId]);

        const quotations = await query(connection, `
            SELECT q.quotation_id, q.supplier_id, s.company_name,
                   q.delivery_terms, q.status,
                   (SELECT po.po_id FROM PurchaseOrder po
                    WHERE po.quotation_id = q.quotation_id) AS po_id
            FROM Quotation q
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            WHERE q.rfq_id = ?
            ORDER BY q.created_at ASC
        `, [rfqId]);

        const quotationItems = await query(connection, `
            SELECT qi.quotation_id, qi.rfq_item_id, qi.unit_price, qi.quantity,
                   DATE_FORMAT(qi.delivery_date, '%Y-%m-%d') AS delivery_date
            FROM Quotation_Item qi
            JOIN Quotation q ON qi.quotation_id = q.quotation_id
            WHERE q.rfq_id = ?
        `, [rfqId]);

        // Lookup: priceMap[rfq_item_id][quotation_id] = quotation item
        const priceMap = {};
        quotationItems.forEach(qi => {
            priceMap[qi.rfq_item_id] = priceMap[qi.rfq_item_id] || {};
            priceMap[qi.rfq_item_id][qi.quotation_id] = qi;
        });

        // Totals per quotation
        const summary = {};
        quotations.forEach(q => {
            summary[q.quotation_id] = { total: 0, covered: 0, latestDelivery: null };
        });

        // One row per RFQ item, one cell per quotation (same column order)
        const rows = rfqItems.map(item => {
            const offers = priceMap[item.rfq_item_id] || {};
            const prices = Object.values(offers).map(o => Number(o.unit_price));
            const lowest = prices.length > 0 ? Math.min(...prices) : null;

            const cells = quotations.map(q => {
                const offer = offers[q.quotation_id];
                if (!offer) return { missing: true };

                const unitPrice = Number(offer.unit_price);
                const lineTotal = unitPrice * Number(offer.quantity);
                const s = summary[q.quotation_id];
                s.total += lineTotal;
                s.covered += 1;
                if (!s.latestDelivery || offer.delivery_date > s.latestDelivery) {
                    s.latestDelivery = offer.delivery_date;
                }

                return {
                    unitPrice: formatMoney(unitPrice),
                    quantity: Number(offer.quantity),
                    lineTotal: formatMoney(lineTotal),
                    deliveryDate: offer.delivery_date,
                    isLowest: prices.length > 1 && unitPrice === lowest,
                    isLate: item.required_date && offer.delivery_date > item.required_date
                };
            });

            return {
                material_name: item.material_name,
                unit: item.unit,
                quantity: Number(item.quantity),
                required_date: item.required_date,
                cells
            };
        });

        // Best value = lowest total among quotations that quote every item
        const complete = quotations.filter(q =>
            rfqItems.length > 0 && summary[q.quotation_id].covered === rfqItems.length
        );
        const bestTotal = complete.length > 1
            ? Math.min(...complete.map(q => summary[q.quotation_id].total))
            : null;

        quotations.forEach(q => {
            const s = summary[q.quotation_id];
            q.total = formatMoney(s.total);
            q.covered = s.covered;
            q.isComplete = s.covered === rfqItems.length;
            q.latestDelivery = s.latestDelivery;
            q.isBest = bestTotal !== null && q.isComplete && s.total === bestTotal;
        });

        // Once any quotation of this RFQ has a PO, the decision is final
        const decisionLocked = quotations.some(q => q.po_id);
        quotations.forEach(q => {
            q.canAccept = req.session.user.role==='GC' && !decisionLocked && q.status !== 'accepted' && q.covered > 0;
            q.canCreatePo = req.session.user.role==='GC' && q.status === 'accepted' && !q.po_id;
        });

        return res.render('quotations/compare', {
            layout: false,
            rfq: rfqRows[0],
            quotations,
            rows,
            totalItems: rfqItems.length,
            hasQuotations: quotations.length > 0
        });
    } catch (err) {
        console.error('Error loading quotation comparison:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 8. QUOTATION DETAIL PAGE
// =====================================

router.get('/view/:id', async (req, res) => {
    const quotationId = String(req.params.id || '').trim();
    const connection = router.connection;

    try {
        const rows = await query(connection, `
            SELECT
                q.quotation_id, q.rfq_id, q.supplier_id, q.delivery_terms, q.status,
                DATE_FORMAT(q.created_at, '%Y-%m-%d %H:%i') AS created_at,
                s.company_name, s.location, s.phone, s.email,
                r.project_id,
                r.status AS rfq_status,
                DATE_FORMAT(r.deadline, '%Y-%m-%d') AS rfq_deadline,
                (SELECT po.po_id FROM PurchaseOrder po
                 WHERE po.quotation_id = q.quotation_id) AS po_id
            FROM Quotation q
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            JOIN RFQ r ON q.rfq_id = r.rfq_id
            WHERE q.quotation_id = ?
        `, [quotationId]);

        if (rows.length === 0) return res.status(404).send('Quotation not found.');

        const quotation = rows[0];

        const items = await query(connection, `
            SELECT
                m.name AS material_name, m.unit,
                ri.quantity AS requested_quantity,
                DATE_FORMAT(ri.required_date, '%Y-%m-%d') AS required_date,
                qi.unit_price, qi.quantity,
                DATE_FORMAT(qi.delivery_date, '%Y-%m-%d') AS delivery_date
            FROM Quotation_Item qi
            JOIN RFQ_Item ri ON qi.rfq_item_id = ri.rfq_item_id
            JOIN Material m ON ri.material_id = m.material_id
            WHERE qi.quotation_id = ?
            ORDER BY m.name ASC
        `, [quotationId]);

        let total = 0;
        items.forEach(item => {
            const lineTotal = Number(item.unit_price) * Number(item.quantity);
            total += lineTotal;
            item.requested_quantity = Number(item.requested_quantity);
            item.quantity = Number(item.quantity);
            item.unit_price = formatMoney(item.unit_price);
            item.line_total = formatMoney(lineTotal);
            item.isLate = item.required_date && item.delivery_date > item.required_date;
        });

        quotation.canEdit = req.session.user.role==='Supplier' && quotation.status === 'pending' && !quotation.po_id;
        quotation.canCreatePo = req.session.user.role==='GC' && quotation.status === 'accepted' && !quotation.po_id;

        return res.render('quotations/view', {
            layout: false,
            quotation,
            items,
            total: formatMoney(total)
        });
    } catch (err) {
        console.error('Error loading Quotation detail:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 9. ACCEPT ONE QUOTATION
// Accepts the chosen quotation, rejects the other quotations
// of the same RFQ, closes the RFQ, then opens the Create PO form.
// =====================================

router.post('/accept/:id', async (req, res) => {
    const quotationId = String(req.params.id || '').trim();
    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        const rows = await query(connection,
            `SELECT quotation_id, rfq_id FROM Quotation WHERE quotation_id = ? FOR UPDATE`,
            [quotationId]
        );
        if (rows.length === 0) {
            await rollbackTransaction(connection);
            return res.status(404).send('Quotation not found.');
        }

        const rfqId = rows[0].rfq_id;

        // The decision cannot change after a PO has been created for this RFQ
        const existingPo = await query(connection, `
            SELECT po.po_id
            FROM PurchaseOrder po
            JOIN Quotation q ON po.quotation_id = q.quotation_id
            WHERE q.rfq_id = ?
        `, [rfqId]);
        if (existingPo.length > 0) {
            await rollbackTransaction(connection);
            return res.status(409).send(
                'Purchase Order ' + existingPo[0].po_id + ' already exists for RFQ ' + rfqId +
                ', so the selected supplier cannot be changed.'
            );
        }

        // Reject the others first so the "one accepted per RFQ" constraint holds
        await query(connection, `
            UPDATE Quotation SET status = 'rejected'
            WHERE rfq_id = ? AND quotation_id <> ?
        `, [rfqId, quotationId]);

        await query(connection,
            `UPDATE Quotation SET status = 'accepted' WHERE quotation_id = ?`,
            [quotationId]
        );

        // A supplier has been chosen, so the RFQ stops taking quotations
        await query(connection,
            `UPDATE RFQ SET status = 'closed' WHERE rfq_id = ?`,
            [rfqId]
        );

        await commitTransaction(connection);
        transactionStarted = false;

        const next = '/purchase_orders/add?quotation_id=' + encodeURIComponent(quotationId);
        if (req.get('HX-Request')) {
            res.set('HX-Redirect', next);
            return res.sendStatus(200);
        }
        return res.redirect(next);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'accept');
    }
});

module.exports = router;