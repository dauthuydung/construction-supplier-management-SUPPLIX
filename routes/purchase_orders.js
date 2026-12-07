// =====================================
// SUPPLIX - PURCHASE ORDER MANAGEMENT
// =====================================

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

router.connection = null;
const {scope,guard} = require('../middleware/transactions');
router.use(guard(router,'purchase_orders'));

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

function handleDatabaseError(res, err, action) {
    console.error('PurchaseOrder ' + action + ' error:', err);
    // Business rule rejected by a database trigger (SIGNAL SQLSTATE '45000'),
    // e.g. "PO requires accepted quote and project-owning GC"
    if (err.code === 'ER_SIGNAL_EXCEPTION') {
        return res.status(400).send('Rule check failed: ' + err.sqlMessage);
    }
    if (err.code === 'ER_DUP_ENTRY') {
        const message = String(err.sqlMessage || err.message || '');
        // PurchaseOrder.quotation_id is UNIQUE: one PO per quotation
        if (message.includes('quotation_id')) {
            return res.status(409).send('A Purchase Order already exists for this Quotation.');
        }
        return res.status(409).send('Purchase Order ID already exists.');
    }
    if (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_NO_REFERENCED_ROW') {
        return res.status(400).send('Invalid Quotation or User selection.');
    }
    if (err.code === 'ER_ROW_IS_REFERENCED_2' || err.code === 'ER_ROW_IS_REFERENCED') {
        return res.status(409).send('This record is referenced by other records and cannot be removed.');
    }
    return res.status(500).send('Unable to ' + action + ' Purchase Order. Please try again.');
}

// =====================================
// PO STATUS FLOW
// draft -> pending -> accepted -> in_progress -> fulfilled
//                  -> rejected
// =====================================

const STATUS_LABELS = {
    draft: 'Draft',
    pending: 'Pending (sent to supplier)',
    accepted: 'Accepted by supplier',
    rejected: 'Rejected by supplier',
    in_progress: 'In Progress',
    fulfilled: 'Fulfilled'
};

// After acceptance the PO follows its delivery (routes/deliveries.js):
// creating a delivery -> in_progress, delivery delivered -> fulfilled
const NEXT_STATUSES = {
    draft: ['pending'],
    pending: ['accepted', 'rejected'],
    accepted: [],
    in_progress: [],
    rejected: [],
    fulfilled: []
};

const DELIVERY_DRIVEN_STATUSES = ['accepted', 'in_progress'];

// Statuses a new PO may start with
const INITIAL_STATUSES = ['draft', 'pending'];

// A PO can be deleted only before it is sent, or after the supplier rejected it
const DELETABLE_STATUSES = ['draft', 'rejected'];

function canChangeStatus(from, to) {
    return from === to || (NEXT_STATUSES[from] || []).includes(to);
}

// Options for the status dropdown: the current status plus allowed next steps
function statusOptions(current) {
    return [current, ...(NEXT_STATUSES[current] || [])].map(value => ({
        value,
        label: STATUS_LABELS[value] || value,
        selected: value === current
    }));
}

function sendSuccess(req, res) {
    if (req.get('HX-Request')) {
        res.set('HX-Redirect', '/purchase_orders/');
        return res.sendStatus(200);
    }
    return res.redirect('/purchase_orders/');
}

// =====================================
// 1. PURCHASE ORDER LIST + SEARCH
// =====================================

router.get('/', async (req, res) => {
    const search = String(req.query.search || '').trim();

    let sql = `
        SELECT
            po.po_id,
            po.quotation_id,
            po.created_by,
            u.name AS created_by_name,
            q.rfq_id,
            q.supplier_id,
            s.company_name AS supplier_name,
            po.status,
            DATE_FORMAT(po.created_at, '%Y-%m-%d %H:%i') AS created_at,
            (SELECT COALESCE(SUM(poi.agreed_unit_price * poi.quantity), 0)
             FROM PO_Item poi
             WHERE poi.po_id = po.po_id) AS total_amount
        FROM PurchaseOrder po
        LEFT JOIN ` + '`User`' + ` u ON po.created_by = u.user_id
        LEFT JOIN Quotation q ON po.quotation_id = q.quotation_id
        LEFT JOIN Supplier s ON q.supplier_id = s.supplier_id
    `;

    const [condition, params] = scope(req.session.user, 'r', 'q');
    sql += `  JOIN RFQ r ON r.rfq_id=q.rfq_id  WHERE (${condition})`;
    if (search !== '') {
        sql += `
            AND (po.po_id LIKE ?
               OR po.quotation_id LIKE ?
               OR s.company_name LIKE ?)
        `;
        params.push('%' + search + '%', '%' + search + '%', '%' + search + '%');
    }

    sql += ` ORDER BY po.created_at DESC LIMIT 100`;

    try {
        const purchase_orders = await query(router.connection, sql, params);
        purchase_orders.forEach(po => {
            po.total_amount = formatMoney(po.total_amount);
            po.canEdit = req.session.user.role==='GC' ? po.status==='draft' : req.session.user.role==='Supplier' && po.status==='pending';
            po.canDelete = req.session.user.role==='GC' && DELETABLE_STATUSES.includes(po.status);
        });
        return res.render('purchase_orders/index', {
            layout: false,
            purchase_orders,
            search
        });
    } catch (err) {
        console.error('Error loading Purchase Orders:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 2. CREATE PO - DISPLAY FORM
// =====================================

router.get('/add', async (req, res) => {
    try {
        // The PO is issued by the GC who owns the RFQ's project
        let quotations = await query(router.connection, `
            SELECT q.quotation_id, q.rfq_id, q.supplier_id, s.company_name,
                   r.project_id, u.user_id AS owner_id, u.name AS owner_name
            FROM Quotation q
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            JOIN RFQ r ON q.rfq_id = r.rfq_id
            JOIN Project p ON r.project_id = p.project_id
            JOIN ` + '`User`' + ` u ON p.owner_user_id = u.user_id
            WHERE q.status = 'accepted'
            AND q.quotation_id NOT IN (SELECT quotation_id FROM PurchaseOrder)
            ORDER BY q.quotation_id ASC
        `);

        quotations=quotations.filter(q=>q.owner_id===req.session.user.user_id);
        // Coming from "Accept" on the comparison page: preselect that quotation
        const preselected = String(req.query.quotation_id || '').trim();
        quotations.forEach(q => { q.selected = q.quotation_id === preselected; });

        return res.render('purchase_orders/add', {
            layout: false,
            quotations,
            preselected: quotations.some(q => q.selected) ? preselected : null
        });
    } catch (err) {
        console.error('Error loading Create PO form:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 3. CREATE PO - SAVE
// =====================================

router.post('/add', async (req, res) => {
    const po_id = String(req.body.po_id || '').trim();
    const quotation_id = String(req.body.quotation_id || '').trim();
    const status = String(req.body.status || '').trim();

    if (!po_id || po_id.length > 20) return res.status(400).send('Invalid PO ID.');
    if (!quotation_id) return res.status(400).send('Please select a Quotation.');
    if (!INITIAL_STATUSES.includes(status)) {
        return res.status(400).send('A new Purchase Order must start as Draft or Pending.');
    }

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        // Only an accepted quotation can become a purchase order
        const quotationRows = await query(connection, `
            SELECT q.status, p.owner_user_id
            FROM Quotation q
            JOIN RFQ r ON q.rfq_id = r.rfq_id
            JOIN Project p ON r.project_id = p.project_id
            WHERE q.quotation_id = ?
            FOR UPDATE
        `, [quotation_id]);
        if (quotationRows.length === 0 || quotationRows[0].status !== 'accepted') {
            await rollbackTransaction(connection);
            return res.status(400).send('Only an accepted Quotation can be turned into a Purchase Order.');
        }

        // The GC who owns the project issues the PO (also required by trg_po_owner)
        const created_by = quotationRows[0].owner_user_id;

        const quotationItems = await query(connection, `
            SELECT quotation_item_id, quantity, unit_price
            FROM Quotation_Item
            WHERE quotation_id = ?
        `, [quotation_id]);

        if (quotationItems.length === 0) {
            await rollbackTransaction(connection);
            return res.status(400).send('The selected Quotation has no items.');
        }

        await query(connection, `
            INSERT INTO PurchaseOrder (po_id, quotation_id, created_by, status)
            VALUES (?, ?, ?, ?)
        `, [po_id, quotation_id, created_by, status]);

        // Copy every quotation item into the PO with the agreed price
        for (const item of quotationItems) {
            await query(connection, `
                INSERT INTO PO_Item (po_item_id, po_id, quotation_item_id, quantity, agreed_unit_price)
                VALUES (?, ?, ?, ?, ?)
            `, [generateId('POI_'), po_id, item.quotation_item_id, item.quantity, item.unit_price]);
        }

        await commitTransaction(connection);
        transactionStarted = false;
        return sendSuccess(req, res);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'create');
    }
});

// =====================================
// 4. EDIT PO - DISPLAY FORM
// =====================================

router.get('/edit/:id', async (req, res) => {
    const poId = String(req.params.id || '').trim();

    try {
        const rows = await query(router.connection, `
            SELECT po_id, quotation_id, created_by, status,
                   DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at
            FROM PurchaseOrder WHERE po_id = ?
        `, [poId]);

        if (rows.length === 0) return res.status(404).send('Purchase Order not found.');

        const po = rows[0];
        po.statusOptions = statusOptions(po.status);
        po.isFinal = (NEXT_STATUSES[po.status] || []).length === 0;
        po.isDeliveryDriven = DELIVERY_DRIVEN_STATUSES.includes(po.status);

        let quotations = await query(router.connection, `
            SELECT q.quotation_id, q.rfq_id, q.supplier_id, s.company_name
            FROM Quotation q
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            WHERE q.status = 'accepted'
            ORDER BY q.quotation_id ASC
        `);

        let users = await query(router.connection,
            'SELECT user_id, name FROM `User` WHERE role = \'GC\' ORDER BY name ASC'
        );

        quotations=quotations.filter(q=>q.quotation_id===po.quotation_id);
        users=users.filter(u=>u.user_id===po.created_by);
        quotations.forEach(q => { q.selected = q.quotation_id === po.quotation_id; });
        users.forEach(u => { u.selected = u.user_id === po.created_by; });

        const poItems = await query(router.connection, `
            SELECT
                poi.po_item_id,
                poi.quotation_item_id,
                poi.quantity,
                poi.agreed_unit_price,
                m.name AS material_name,
                m.unit AS material_unit
            FROM PO_Item poi
            JOIN Quotation_Item qi ON poi.quotation_item_id = qi.quotation_item_id
            JOIN RFQ_Item ri ON qi.rfq_item_id = ri.rfq_item_id
            JOIN Material m ON ri.material_id = m.material_id
            WHERE poi.po_id = ?
        `, [poId]);

        return res.render('purchase_orders/edit', {
            layout: false,
            po,
            poItems,
            quotations,
            users
        });
    } catch (err) {
        console.error('Error loading Edit PO form:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 5. EDIT PO - SAVE
// =====================================

router.post('/edit/:id', async (req, res) => {
    const poId = String(req.params.id || '').trim();
    const status = String(req.body.status || '').trim();

    if (!STATUS_LABELS[status]) {
        return res.status(400).send('Invalid status.');
    }

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        const existing = await query(connection,
            `SELECT po_id, status FROM PurchaseOrder WHERE po_id = ? FOR UPDATE`,
            [poId]
        );
        if (existing.length === 0) {
            await rollbackTransaction(connection);
            return res.status(404).send('Purchase Order not found.');
        }

        const currentStatus = existing[0].status;
        if (!canChangeStatus(currentStatus, status)) {
            await rollbackTransaction(connection);
            return res.status(400).send(
                'Status cannot change from "' + currentStatus + '" to "' + status + '".'
            );
        }

        await query(connection,
            `UPDATE PurchaseOrder SET status = ? WHERE po_id = ?`,
            [status, poId]
        );

        await commitTransaction(connection);
        transactionStarted = false;
        return sendSuccess(req, res);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'update');
    }
});

// =====================================
// 6. DELETE PO
// =====================================

router.delete('/delete/:id', async (req, res) => {
    const poId = String(req.params.id || '').trim();
    if (!poId || poId.length > 20) return res.status(400).send('Invalid PO ID.');

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        const existing = await query(connection,
            `SELECT po_id, status FROM PurchaseOrder WHERE po_id = ? FOR UPDATE`,
            [poId]
        );
        if (existing.length === 0) {
            await rollbackTransaction(connection);
            return res.status(404).send('Purchase Order not found.');
        }

        if (!DELETABLE_STATUSES.includes(existing[0].status)) {
            await rollbackTransaction(connection);
            return res.status(409).send(
                'Purchase Order ' + poId + ' is "' + existing[0].status +
                '" and has already been sent to the supplier, so it cannot be deleted.'
            );
        }

        await query(connection, `DELETE FROM PO_Item WHERE po_id = ?`, [poId]);
        await query(connection, `DELETE FROM PurchaseOrder WHERE po_id = ?`, [poId]);

        await commitTransaction(connection);
        transactionStarted = false;

        res.set('HX-Redirect', '/purchase_orders/');
        return res.sendStatus(200);
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'delete');
    }
});

// =====================================
// 7. PURCHASE ORDER DETAIL PAGE
// =====================================

function formatMoney(value) {
    return Number(value).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 4 // matches DECIMAL(18,4) in the schema
    });
}

router.get('/view/:id', async (req, res) => {
    const poId = String(req.params.id || '').trim();
    const connection = router.connection;

    try {
        const rows = await query(connection, `
            SELECT
                po.po_id, po.quotation_id, po.created_by, po.status,
                DATE_FORMAT(po.created_at, '%Y-%m-%d %H:%i') AS created_at,
                u.name AS created_by_name,
                q.rfq_id, q.delivery_terms,
                r.project_id,
                s.supplier_id, s.company_name, s.location, s.phone, s.email
            FROM PurchaseOrder po
            JOIN Quotation q ON po.quotation_id = q.quotation_id
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            JOIN RFQ r ON q.rfq_id = r.rfq_id
            LEFT JOIN ` + '`User`' + ` u ON po.created_by = u.user_id
            WHERE po.po_id = ?
        `, [poId]);

        if (rows.length === 0) return res.status(404).send('Purchase Order not found.');

        const po = rows[0];

        const items = await query(connection, `
            SELECT
                m.name AS material_name, m.unit,
                poi.quantity, poi.agreed_unit_price,
                DATE_FORMAT(qi.delivery_date, '%Y-%m-%d') AS delivery_date
            FROM PO_Item poi
            JOIN Quotation_Item qi ON poi.quotation_item_id = qi.quotation_item_id
            JOIN RFQ_Item ri ON qi.rfq_item_id = ri.rfq_item_id
            JOIN Material m ON ri.material_id = m.material_id
            WHERE poi.po_id = ?
            ORDER BY m.name ASC
        `, [poId]);

        let total = 0;
        items.forEach(item => {
            const lineTotal = Number(item.agreed_unit_price) * Number(item.quantity);
            total += lineTotal;
            item.quantity = Number(item.quantity);
            item.agreed_unit_price = formatMoney(item.agreed_unit_price);
            item.line_total = formatMoney(lineTotal);
        });

        const deliveryRows = await query(connection, `
            SELECT delivery_id, status, delay_reason,
                   DATE_FORMAT(estimated_date, '%Y-%m-%d') AS estimated_date,
                   DATE_FORMAT(actual_date, '%Y-%m-%d') AS actual_date,
                   (status <> 'delivered' AND estimated_date < CURDATE()) AS is_overdue
            FROM Delivery WHERE po_id = ?
        `, [poId]);

        return res.render('purchase_orders/view', {
            layout: false,
            po,
            items,
            total: formatMoney(total),
            delivery: deliveryRows[0] || null,
            canCreateDelivery: req.session.user.role==='Supplier' && deliveryRows.length === 0 && po.status === 'accepted'
        });
    } catch (err) {
        console.error('Error loading Purchase Order detail:', err);
        return res.status(500).send('Database error');
    }
});

module.exports = router;