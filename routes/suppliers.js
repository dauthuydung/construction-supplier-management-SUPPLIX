
const express = require('express');
const router = express.Router();
const { requireRole } = require('../middleware/auth');
router.use(requireRole('GC', 'Supplier', 'PM'));
const gcOnly = requireRole('GC');
function ownOrGC(req,res,next) {
    const u = req.session.user;
    if (u.role === 'GC' || (u.role === 'Supplier' && u.supplier_id === req.params.id)) return next();
    return res.status(404).send('Supplier not found.');
}


router.get('/', (req, res) => {

    const search = (req.query.search || '').trim();

    const SQL = `
        SELECT supplier_id, company_name, description,
               location, phone, email, is_verified
        FROM Supplier
        WHERE company_name LIKE ?
        ${req.session.user.role === 'Supplier' ? 'AND supplier_id = ?' : ''}
        ORDER BY company_name
        LIMIT 100
    `;

    const values = [`%${search}%`];
    if (req.session.user.role === 'Supplier') values.push(req.session.user.supplier_id);

    router.connection.query(SQL, values, async (err, data) => {
        if (err) {
            console.error(err);
            return res.status(500).send('Database error');
        }

        try { await require('../middleware/ratings').annotate(router.connection,req.session.user,data); } catch(e) { console.error(e); return res.status(500).send('Unable to load ratings.'); }
        res.render('suppliers/index', {
            suppliers: data,
            search: search
        });
    });
});


const crypto = require('crypto');

// Display Add Supplier form
router.get('/add', gcOnly, (req, res) => {
    res.render('suppliers/add');
});

// Save new supplier to MySQL
router.post('/add', gcOnly, (req, res) => {
    const {
        company_name,
        description,
        location,
        phone,
        email
    } = req.body;

    if (!company_name || !company_name.trim()) {
        return res.status(400).send('Company name is required.');
    }

    const supplier_id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);

    const SQL = `
        INSERT INTO Supplier
        (supplier_id, company_name, description,
         location, phone, email, is_verified)
        VALUES (?, ?, ?, ?, ?, ?, 0)
    `;

    const values = [
        supplier_id,
        company_name.trim(),
        description || null,
        location || null,
        phone || null,
        email || null
    ];

    router.connection.query(SQL, values, (err) => {
        if (err) {
            console.error(err);
            return res.status(500).send('Database error');
        }

        res.redirect('/suppliers');
    });
});


/* =====================================
   EDIT SUPPLIER - DISPLAY FORM
===================================== */

router.get('/edit/:id', ownOrGC, (req, res) => {

    const supplierId = req.params.id;

    const SQL = `
        SELECT supplier_id, company_name, description,
               location, phone, email, is_verified
        FROM Supplier
        WHERE supplier_id = ?
    `;

    router.connection.query(SQL, [supplierId], (err, data) => {
        if (err) {
            console.error(err);
            return res.status(500).send('Database error');
        }

        if (data.length === 0) {
            return res.status(404).send('Supplier not found.');
        }

        res.render('suppliers/edit', {
            supplier: data[0]
        });
    });
});


/* =====================================
   EDIT SUPPLIER - SAVE CHANGES
===================================== */

router.post('/edit/:id', ownOrGC, (req, res) => {

    const supplierId = req.params.id;

    const {
        company_name,
        description,
        location,
        phone,
        email,
        is_verified
    } = req.body;

    if (!company_name || !company_name.trim()) {
        return res.status(400).send('Company name is required.');
    }

    const SQL = `
        UPDATE Supplier
        SET company_name = ?,
            description = ?,
            location = ?,
            phone = ?,
            email = ?,
            is_verified = CASE WHEN ? THEN ? ELSE is_verified END
        WHERE supplier_id = ?
    `;

    const values = [
        company_name.trim(),
        description || null,
        location || null,
        phone || null,
        email || null,
        req.session.user.role === 'GC',
        is_verified === '1' ? 1 : 0,
        supplierId
    ];

    router.connection.query(SQL, values, (err, result) => {
        if (err) {
            console.error(err);
            return res.status(500).send('Database error');
        }

        if (result.affectedRows === 0) {
            return res.status(404).send('Supplier not found.');
        }

        res.redirect('/suppliers?search=' +
            encodeURIComponent(company_name.trim()));
    });
});


/* =====================================
   DELETE SUPPLIER
===================================== */

router.post('/delete/:id', gcOnly, (req, res) => {

    const supplierId = req.params.id;

    const SQL = `
        DELETE FROM Supplier
        WHERE supplier_id = ?
    `;

    router.connection.query(SQL, [supplierId], (err, result) => {

        if (err) {
            console.error(err);

            if (err.code === 'ER_ROW_IS_REFERENCED_2' ||
                err.code === 'ER_ROW_IS_REFERENCED') {
                return res.status(409).send(
                    'Cannot delete this supplier because it is linked to other records.'
                );
            }

            return res.status(500).send(
                'Database error'
            );
        }

        if (result.affectedRows === 0) {
            return res.status(404).send(
                'Supplier not found.'
            );
        }

        res.redirect('/suppliers');
    });
});

module.exports = router;