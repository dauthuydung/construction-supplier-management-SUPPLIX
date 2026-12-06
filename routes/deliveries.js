// =====================================
// SUPPLIX - DELIVERY TRACKING
// One delivery per purchase order (Delivery.po_id is UNIQUE).
// Flow: dispatched -> out_for_delivery -> delivered
//       any step before delivered may become delayed (with a reason)
// =====================================

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

router.connection = null;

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

function handleDatabaseError(res, err, action) {
    console.error('Delivery ' + action + ' error:', err);
    if (err.code === 'ER_SIGNAL_EXCEPTION') {
        return res.status(400).send('Rule check failed: ' + err.sqlMessage);
    }
    if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).send('This Purchase Order already has a delivery.');
    }
    if (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_NO_REFERENCED_ROW') {
        return res.status(400).send('Purchase Order not found.');
    }
    return res.status(500).send('Unable to ' + action + ' delivery. Please try again.');
}

function sendSuccess(req, res, path) {
    if (req.get('HX-Request')) {
        res.set('HX-Redirect', path);
        return res.sendStatus(200);
    }
    return res.redirect(path);
}

// =====================================
// 1. DELIVERY LIST + SEARCH
// =====================================

router.get('/', async (req, res) => {
    const search = String(req.query.search || '').trim();

    let sql = `
        SELECT
            d.delivery_id,
            d.po_id,
            d.status,
            DATE_FORMAT(d.estimated_date, '%Y-%m-%d') AS estimated_date,
            DATE_FORMAT(d.actual_date, '%Y-%m-%d') AS actual_date,
            d.delay_reason,
            DATE_FORMAT(d.updated_at, '%Y-%m-%d %H:%i') AS updated_at,
            s.company_name AS supplier_name,
            q.supplier_id,
            r.project_id,
            (d.status <> 'delivered' AND d.estimated_date < CURDATE()) AS is_overdue
        FROM Delivery d
        JOIN PurchaseOrder po ON d.po_id = po.po_id
        JOIN Quotation q ON po.quotation_id = q.quotation_id
        JOIN Supplier s ON q.supplier_id = s.supplier_id
        JOIN RFQ r ON q.rfq_id = r.rfq_id
    `;

    const params = [];
    if (search !== '') {
        sql += `
            WHERE d.delivery_id LIKE ?
               OR d.po_id LIKE ?
               OR s.company_name LIKE ?
        `;
        params.push('%' + search + '%', '%' + search + '%', '%' + search + '%');
    }

    sql += ` ORDER BY d.estimated_date ASC LIMIT 100`;

    try {
        const deliveries = await query(router.connection, sql, params);
        return res.render('deliveries/index', {
            layout: false,
            deliveries,
            search
        });
    } catch (err) {
        console.error('Error loading deliveries:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 2. CREATE DELIVERY - DISPLAY FORM
// =====================================

router.get('/add', async (req, res) => {
    try {
        // Accepted POs that do not have a delivery yet
        const purchaseOrders = await query(router.connection, `
            SELECT
                po.po_id,
                s.company_name,
                (SELECT DATE_FORMAT(MAX(qi.delivery_date), '%Y-%m-%d')
                 FROM Quotation_Item qi
                 WHERE qi.quotation_id = po.quotation_id) AS promised_date
            FROM PurchaseOrder po
            JOIN Quotation q ON po.quotation_id = q.quotation_id
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            WHERE po.status = 'accepted'
              AND po.po_id NOT IN (SELECT po_id FROM Delivery)
            ORDER BY po.po_id ASC
        `);

        // Coming from "Create Delivery" on a PO page: preselect that PO
        const preselected = String(req.query.po_id || '').trim();
        purchaseOrders.forEach(po => { po.selected = po.po_id === preselected; });
        const selectedPo = purchaseOrders.find(po => po.selected);

        return res.render('deliveries/add', {
            layout: false,
            purchaseOrders,
            defaultDate: selectedPo ? selectedPo.promised_date : ''
        });
    } catch (err) {
        console.error('Error loading Create Delivery form:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 3. CREATE DELIVERY - SAVE
// The supplier dispatches the order: the PO moves to in_progress.
// =====================================

router.post('/add', async (req, res) => {
    const po_id = String(req.body.po_id || '').trim();
    const estimated_date = String(req.body.estimated_date || '').trim();

    if (!po_id) return res.status(400).send('Please select a Purchase Order.');
    if (!isValidDate(estimated_date)) {
        return res.status(400).send('Please enter a valid estimated delivery date.');
    }

    const connection = router.connection;
    let transactionStarted = false;

    try {
        await beginTransaction(connection);
        transactionStarted = true;

        const poRows = await query(connection,
            `SELECT status FROM PurchaseOrder WHERE po_id = ? FOR UPDATE`,
            [po_id]
        );
        if (poRows.length === 0) {
            await rollbackTransaction(connection);
            return res.status(404).send('Purchase Order not found.');
        }
        if (poRows[0].status !== 'accepted') {
            await rollbackTransaction(connection);
            return res.status(400).send(
                'Only a Purchase Order accepted by the supplier can be dispatched. This PO is "' +
                poRows[0].status + '".'
            );
        }

        const deliveryId = generateId('DLV_');

        await query(connection, `
            INSERT INTO Delivery (delivery_id, po_id, status, estimated_date)
            VALUES (?, ?, 'dispatched', ?)
        `, [deliveryId, po_id, estimated_date]);

        // Fulfilment has started
        await query(connection,
            `UPDATE PurchaseOrder SET status = 'in_progress' WHERE po_id = ?`,
            [po_id]
        );

        await commitTransaction(connection);
        transactionStarted = false;
        return sendSuccess(req, res, '/deliveries/');
    } catch (err) {
        if (transactionStarted) await rollbackTransaction(connection);
        return handleDatabaseError(res, err, 'create');
    }
});

module.exports = router;
