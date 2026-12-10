// =====================================
// SUPPLIX - RFQ SUPPLIER INVITATIONS
// Contractors invite suppliers to an RFQ so that
// the suppliers can respond with a Quotation.
// =====================================

const express = require('express');
const router = express.Router();

router.connection = null;
const {scope,guard} = require('../middleware/transactions');
router.use(guard(router,'rfq_invitations'));

function query(connection, sql, params = []) {
    return new Promise((resolve, reject) => {
        connection.query(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve(rows);
        });
    });
}

// Loads everything the invitation page needs for one RFQ.
async function loadInvitationPage(connection, rfqId) {
    const rfqRows = await query(connection, `
        SELECT
            r.rfq_id,
            r.project_id,
            r.status,
            DATE_FORMAT(r.deadline, '%Y-%m-%d') AS deadline,
            r.deadline < CURDATE() AS is_past_deadline
        FROM RFQ r
        WHERE r.rfq_id = ?
    `, [rfqId]);

    if (rfqRows.length === 0) return null;

    const rfq = rfqRows[0];
    rfq.isClosed = rfq.status === 'closed';
    // Suppliers can respond only while the RFQ is open and before its deadline
    rfq.acceptsResponses = rfq.status === 'open' && !rfq.is_past_deadline;

    const items = await query(connection, `
        SELECT m.material_id, m.name AS material_name, m.unit, ri.quantity
        FROM RFQ_Item ri
        JOIN Material m ON ri.material_id = m.material_id
        WHERE ri.rfq_id = ?
        ORDER BY m.name ASC
    `, [rfqId]);

    // Suppliers already invited, with their quotation (if any)
    const invited = await query(connection, `
        SELECT
            rs.supplier_id,
            s.company_name,
            s.location,
            rs.status,
            DATE_FORMAT(rs.invited_at, '%Y-%m-%d %H:%i') AS invited_at,
            q.quotation_id
        FROM RFQ_Supplier rs
        JOIN Supplier s ON rs.supplier_id = s.supplier_id
        LEFT JOIN Quotation q
               ON q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id
        WHERE rs.rfq_id = ?
        ORDER BY rs.invited_at ASC
    `, [rfqId]);

    invited.forEach(row => {
        row.statusInvited   = row.status === 'invited';
        row.statusResponded = row.status === 'responded';
        row.statusDeclined  = row.status === 'declined';
        // An invitation can only be removed before the supplier responds
        row.canRemove = !row.quotation_id && !rfq.isClosed;
        // The invited supplier decides: send a quotation or decline
        row.canRespond = row.statusInvited && !row.quotation_id && rfq.acceptsResponses;
    });

    // Recommended: suppliers whose catalogue contains materials of this RFQ
    const recommended = await query(connection, `
        SELECT
            s.supplier_id,
            s.company_name,
            s.location,
            COUNT(DISTINCT sm.material_id) AS matched_materials,
            MIN(sm.unit_price) AS lowest_price
        FROM SupplierMaterial sm
        JOIN Supplier s ON sm.supplier_id = s.supplier_id
        WHERE sm.material_id IN (
                SELECT material_id FROM RFQ_Item WHERE rfq_id = ?
              )
          AND s.supplier_id NOT IN (
                SELECT supplier_id FROM RFQ_Supplier WHERE rfq_id = ?
              )
        GROUP BY s.supplier_id, s.company_name, s.location
        ORDER BY matched_materials DESC, s.company_name ASC
        LIMIT 20
    `, [rfqId, rfqId]);

    return {
        rfq,
        items,
        invited,
        recommended,
        totalItems: items.length
    };
}

async function renderInvitationPage(req, res, rfqId, message) {
    const data = await loadInvitationPage(router.connection, rfqId);
    if (!data) return res.status(404).send('RFQ not found.');
    const u=req.session.user;
    if(u.role==='Supplier')data.invited=data.invited.filter(r=>r.supplier_id===u.supplier_id);
    data.canInvite=u.role==='GC'&&data.rfq.status==='draft';
    if(!data.canInvite)data.recommended=[];
    if(data.canInvite)await require('../middleware/ratings').annotate(router.connection,u,data.recommended);
    data.invited.forEach(r=>{r.canRemove=r.canRemove&&data.canInvite;r.canRespond=r.canRespond&&u.role==='Supplier';});

    return res.render('rfq_invitations/index', {
        layout: false,
        ...data,
        message
    });
}

// =====================================
// 1. INVITATION PAGE FOR ONE RFQ
// =====================================

router.get('/:rfqId', async (req, res) => {
    const rfqId = String(req.params.rfqId || '').trim();

    try {
        return await renderInvitationPage(req, res, rfqId);
    } catch (err) {
        console.error('Error loading RFQ invitations:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 2. SEARCH SUPPLIERS TO INVITE (HTMX partial)
// =====================================

router.get('/:rfqId/search', async (req, res) => {
    const rfqId = String(req.params.rfqId || '').trim();
    const search = String(req.query.search || '').trim();

    if (search.length < 2) {
        return res.render('rfq_invitations/search_results', {
            layout: false,
            rfqId,
            hint: 'Type at least 2 characters to search suppliers.'
        });
    }

    try {
        const suppliers = await query(router.connection, `
            SELECT s.supplier_id, s.company_name, s.location
            FROM Supplier s
            WHERE (s.company_name LIKE ? OR s.supplier_id LIKE ?)
              AND s.supplier_id NOT IN (
                    SELECT supplier_id FROM RFQ_Supplier WHERE rfq_id = ?
                  )
            ORDER BY s.company_name ASC
            LIMIT 20
        `, ['%' + search + '%', '%' + search + '%', rfqId]);

        await require('../middleware/ratings').annotate(router.connection,req.session.user,suppliers);
        return res.render('rfq_invitations/search_results', {
            layout: false,
            rfqId,
            suppliers,
            hint: suppliers.length === 0 ? 'No suppliers found.' : null
        });
    } catch (err) {
        console.error('Error searching suppliers:', err);
        return res.status(500).send('Database error');
    }
});

// =====================================
// 3. INVITE A SUPPLIER
// =====================================

router.post('/:rfqId/invite', async (req, res) => {
    const rfqId = String(req.params.rfqId || '').trim();
    const supplierId = String(req.body.supplier_id || '').trim();

    if (!supplierId || supplierId.length > 20) {
        return res.status(400).send('Invalid Supplier ID.');
    }

    try {
        const rfqRows = await query(router.connection,
            `SELECT status FROM RFQ WHERE rfq_id = ?`, [rfqId]);

        if (rfqRows.length === 0) return res.status(404).send('RFQ not found.');
        if (rfqRows[0].status === 'closed') {
            return res.status(400).send('Suppliers cannot be invited to a closed RFQ.');
        }

        await query(router.connection, `
            INSERT INTO RFQ_Supplier (rfq_id, supplier_id, status)
            VALUES (?, ?, 'invited')
        `, [rfqId, supplierId]);

        return await renderInvitationPage(req, res, rfqId, {
            type: 'success',
            text: 'Supplier ' + supplierId + ' has been invited.'
        });
    } catch (err) {
        console.error('Error inviting supplier:', err);
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(409).send('This supplier is already invited to the RFQ.');
        }
        if (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_NO_REFERENCED_ROW') {
            return res.status(400).send('Supplier not found.');
        }
        return res.status(500).send('Unable to invite supplier. Please try again.');
    }
});

// =====================================
// 4. SUPPLIER DECLINES AN INVITATION
// The supplier does not want the business, so it will not send a quotation.
// =====================================

router.post('/:rfqId/:supplierId/decline', async (req, res) => {
    const rfqId = String(req.params.rfqId || '').trim();
    const supplierId = String(req.params.supplierId || '').trim();

    try {
        const rows = await query(router.connection, `
            SELECT rs.status AS invitation_status, r.status AS rfq_status,
                   (SELECT q.quotation_id FROM Quotation q
                    WHERE q.rfq_id = rs.rfq_id AND q.supplier_id = rs.supplier_id) AS quotation_id
            FROM RFQ_Supplier rs
            JOIN RFQ r ON rs.rfq_id = r.rfq_id
            WHERE rs.rfq_id = ? AND rs.supplier_id = ?
        `, [rfqId, supplierId]);

        if (rows.length === 0) return res.status(404).send('Invitation not found.');

        const invitation = rows[0];
        if (invitation.rfq_status !== 'open') {
            return res.status(400).send('Only invitations of an open RFQ can be declined.');
        }
        if (invitation.quotation_id) {
            return res.status(409).send(
                'This supplier already sent Quotation ' + invitation.quotation_id + '. Delete the quotation first.'
            );
        }
        if (invitation.invitation_status !== 'invited') {
            return res.status(409).send('This invitation is already ' + invitation.invitation_status + '.');
        }

        await query(router.connection, `
            UPDATE RFQ_Supplier SET status = 'declined'
            WHERE rfq_id = ? AND supplier_id = ?
        `, [rfqId, supplierId]);

        return await renderInvitationPage(req, res, rfqId, {
            type: 'warning',
            text: 'Supplier ' + supplierId + ' declined the RFQ.'
        });
    } catch (err) {
        console.error('Error declining invitation:', err);
        return res.status(500).send('Unable to decline the invitation. Please try again.');
    }
});

// =====================================
// 5. REMOVE AN INVITATION (only before a quotation exists)
// =====================================

router.delete('/:rfqId/:supplierId', async (req, res) => {
    const rfqId = String(req.params.rfqId || '').trim();
    const supplierId = String(req.params.supplierId || '').trim();

    try {
        const rfqRows = await query(router.connection,
            `SELECT status FROM RFQ WHERE rfq_id = ?`, [rfqId]);

        if (rfqRows.length === 0) return res.status(404).send('RFQ not found.');
        if (rfqRows[0].status === 'closed') {
            return res.status(400).send('Invitations of a closed RFQ cannot be changed.');
        }

        const quotations = await query(router.connection, `
            SELECT quotation_id FROM Quotation
            WHERE rfq_id = ? AND supplier_id = ?
        `, [rfqId, supplierId]);

        if (quotations.length > 0) {
            return res.status(409).send(
                'This supplier already sent Quotation ' + quotations[0].quotation_id +
                ', so the invitation cannot be removed.'
            );
        }

        const result = await query(router.connection, `
            DELETE FROM RFQ_Supplier
            WHERE rfq_id = ? AND supplier_id = ?
        `, [rfqId, supplierId]);

        if (result.affectedRows === 0) {
            return res.status(404).send('Invitation not found.');
        }

        return await renderInvitationPage(req, res, rfqId, {
            type: 'warning',
            text: 'Invitation for supplier ' + supplierId + ' has been removed.'
        });
    } catch (err) {
        console.error('Error removing invitation:', err);
        return res.status(500).send('Unable to remove invitation. Please try again.');
    }
});

module.exports = router;
