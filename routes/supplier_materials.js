const express = require('express');

const {
    requireAuth,
    requireRole
} = require('../middleware/auth');

const router = express.Router();

router.connection = null;

// ============================================
// 1. AUTHENTICATION AND ROLE PROTECTION
// ============================================

router.use(requireAuth);

router.use(
    requireRole('GC', 'Supplier', 'PM')
);

// Check the linked supplier account

function requireSupplierAccount(req, res, next) {

    const user = req.session.user;

    if (
        user.role === 'Supplier' &&
        !user.supplier_id
    ) {
        return res.status(403).send(
            'Your account is not linked to a supplier.'
        );
    }

    next();
}

router.use(requireSupplierAccount);

// Only suppliers can create, update and delete

const requireSupplier = requireRole('Supplier');

// ============================================
// 2. DATABASE ERROR HANDLING
// ============================================

function handleDatabaseError(res, err) {

    console.error('Supplier Material Error:', err);

    if (err.code === 'ER_DUP_ENTRY') {

        if (
            res.req.get('HX-Request') === 'true' &&
            res.req.method === 'POST'
        ) {

            res.set('HX-Retarget', '#smErrorAlert');

            res.set('HX-Reswap', 'outerHTML');

            return res.status(200).send(`
                <div id="smErrorAlert"
                     class="alert alert-danger mb-4"
                     role="alert">

                    <i class="bi bi-exclamation-circle me-2"></i>

                    This supplier already provides this material.

                </div>
            `);
        }

        return res.status(409).send(
            'This supplier already provides this material.'
        );
    }

    if (err.code === 'ER_NO_REFERENCED_ROW_2') {

        return res.status(400).send(
            'Invalid supplier or material.'
        );
    }

    if (err.code === 'ER_ROW_IS_REFERENCED_2') {

        return res.status(409).send(
            'This record is referenced by other records.'
        );
    }

    return res.status(500).send('Database error.');
}

// ============================================
// 3. INPUT VALIDATION
// ============================================

function validateInput(body, sessionSupplierId) {

    // Supplier ID must come from the authenticated
    // session instead of the submitted form.

    const supplierId = String(
        sessionSupplierId || ''
    ).trim();

    const materialId = String(
        body.material_id || ''
    ).trim();

    const unitPrice = String(
        body.unit_price ?? ''
    ).trim();

    const stockAvailable = String(
        body.stock_available ?? ''
    );

    if (!supplierId || supplierId.length > 20) {

        return {
            error: 'Invalid supplier.'
        };
    }

    // Reject attempts to submit another supplier ID.

    if (
        body.supplier_id !== undefined &&
        String(body.supplier_id).trim() !== supplierId
    ) {

        return {
            error: 'You cannot manage another supplier.',
            status: 403
        };
    }

    if (!materialId || materialId.length > 20) {

        return {
            error: 'Invalid material.'
        };
    }

    if (!/^\d{1,14}(\.\d{1,4})?$/.test(unitPrice)) {

        return {
            error: 'Invalid unit price.'
        };
    }

    if (!['0', '1'].includes(stockAvailable)) {

        return {
            error: 'Invalid stock status.'
        };
    }

    return {
        supplierId,
        materialId,
        unitPrice,
        stockAvailable: Number(stockAvailable)
    };
}

// ============================================
// 4. HELPER FUNCTIONS
// ============================================

function isValidRecordId(id) {

    return /^[1-9]\d*$/.test(id);
}

function redirectToList(req, res) {

    if (req.get('HX-Request') === 'true') {

        res.set(
            'HX-Redirect',
            '/supplier_materials/'
        );

        return res.sendStatus(200);
    }

    return res.redirect('/supplier_materials/');
}

// ============================================
// 5. SUPPLIER MATERIAL LIST AND SEARCH
// ============================================

router.get('/', async (req, res) => {

    try {

        const db = router.connection.promise();

        const user = req.session.user;

        const search = String(
            req.query.search || ''
        ).trim();

        let sql = `
            SELECT
                sm.supplier_material_id,
                sm.supplier_id,
                s.company_name,
                sm.material_id,
                m.name AS material_name,
                m.category,
                m.unit,
                sm.unit_price,
                sm.stock_available

            FROM SupplierMaterial sm

            INNER JOIN Supplier s
                ON sm.supplier_id = s.supplier_id

            INNER JOIN Material m
                ON sm.material_id = m.material_id
        `;

        const conditions = [];

        const params = [];

        // Suppliers can only see their own records.

        if (user.role === 'Supplier') {

            conditions.push(
                'sm.supplier_id = ?'
            );

            params.push(
                user.supplier_id
            );
        }

        // Search functionality

        if (search) {

            conditions.push(`
                (
                    sm.supplier_id LIKE ?
                    OR s.company_name LIKE ?
                    OR sm.material_id LIKE ?
                    OR m.name LIKE ?
                )
            `);

            const keyword = '%' + search + '%';

            params.push(
                keyword,
                keyword,
                keyword,
                keyword
            );
        }

        if (conditions.length > 0) {

            sql += ' WHERE ' +
                conditions.join(' AND ');
        }

        sql += `
            ORDER BY
                s.company_name ASC,
                m.name ASC
        `;

        const [records] = await db.query(
            sql,
            params
        );

        records.forEach(record => {

            record.inStock =
                Number(record.stock_available) === 1;

            record.canManage =
                user.role === 'Supplier' &&
                record.supplier_id === user.supplier_id;
        });

        return res.render(
            'supplier_materials/index',
            {
                layout: false,

                supplierMaterials: records,

                search,

                canManage:
                    user.role === 'Supplier'
            }
        );

    } catch (err) {

        return handleDatabaseError(res, err);
    }
});

// ============================================
// 6. CREATE SUPPLIER MATERIAL FORM
// ============================================

router.get('/add', requireSupplier, async (req, res) => {

    try {

        const db = router.connection.promise();

        const supplierId =
            req.session.user.supplier_id;

        // Only load the authenticated supplier.

        const [suppliers] = await db.query(`
            SELECT
                supplier_id,
                company_name

            FROM Supplier

            WHERE supplier_id = ?
        `, [supplierId]);

        if (suppliers.length === 0) {

            return res.status(403).send(
                'Supplier account not found.'
            );
        }

        suppliers.forEach(supplier => {

            supplier.selected = true;
        });

        const [materials] = await db.query(`
            SELECT
                material_id,
                name,
                category,
                unit

            FROM Material

            ORDER BY name ASC
        `);

        return res.render(
            'supplier_materials/add',
            {
                layout: false,

                suppliers,

                materials,

                supplier: suppliers[0],

                canManage: true
            }
        );

    } catch (err) {

        return handleDatabaseError(res, err);
    }
});

// ============================================
// 7. CREATE SUPPLIER MATERIAL
// ============================================

router.post('/add', requireSupplier, async (req, res) => {

    try {

        const supplierId =
            req.session.user.supplier_id;

        const data = validateInput(
            req.body,
            supplierId
        );

        if (data.error) {

            return res
                .status(data.status || 400)
                .send(data.error);
        }

        const db = router.connection.promise();

        const sql = `
            INSERT INTO SupplierMaterial (
                supplier_id,
                material_id,
                unit_price,
                stock_available
            )
            VALUES (?, ?, ?, ?)
        `;

        await db.query(sql, [
            data.supplierId,
            data.materialId,
            data.unitPrice,
            data.stockAvailable
        ]);

        return redirectToList(req, res);

    } catch (err) {

        return handleDatabaseError(res, err);
    }
});

// ============================================
// 8. EDIT SUPPLIER MATERIAL FORM
// ============================================

router.get(
    '/edit/:id',
    requireSupplier,
    async (req, res) => {

        try {

            const id = String(
                req.params.id || ''
            ).trim();

            if (!isValidRecordId(id)) {

                return res.status(400).send(
                    'Invalid record ID.'
                );
            }

            const supplierId =
                req.session.user.supplier_id;

            const db = router.connection.promise();

            // Check record ownership.

            const [records] = await db.query(`
                SELECT
                    supplier_material_id,
                    supplier_id,
                    material_id,
                    unit_price,
                    stock_available

                FROM SupplierMaterial

                WHERE supplier_material_id = ?

                AND supplier_id = ?
            `, [
                id,
                supplierId
            ]);

            if (records.length === 0) {

                return res.status(404).send(
                    'Supplier material not found.'
                );
            }

            const record = records[0];

            record.inStock =
                Number(record.stock_available) === 1;

            const [suppliers] = await db.query(`
                SELECT
                    supplier_id,
                    company_name

                FROM Supplier

                WHERE supplier_id = ?
            `, [supplierId]);

            const [materials] = await db.query(`
                SELECT
                    material_id,
                    name,
                    category,
                    unit

                FROM Material

                ORDER BY name ASC
            `);

            suppliers.forEach(supplier => {

                supplier.selected =
                    supplier.supplier_id ===
                    record.supplier_id;
            });

            materials.forEach(material => {

                material.selected =
                    material.material_id ===
                    record.material_id;
            });

            return res.render(
                'supplier_materials/edit',
                {
                    layout: false,

                    record,

                    suppliers,

                    materials,

                    supplier: suppliers[0],

                    canManage: true
                }
            );

        } catch (err) {

            return handleDatabaseError(res, err);
        }
    }
);

// ============================================
// 9. UPDATE SUPPLIER MATERIAL
// ============================================

router.post(
    '/edit/:id',
    requireSupplier,
    async (req, res) => {

        try {

            const id = String(
                req.params.id || ''
            ).trim();

            if (!isValidRecordId(id)) {

                return res.status(400).send(
                    'Invalid record ID.'
                );
            }

            const supplierId =
                req.session.user.supplier_id;

            const data = validateInput(
                req.body,
                supplierId
            );

            if (data.error) {

                return res
                    .status(data.status || 400)
                    .send(data.error);
            }

            const db = router.connection.promise();

            // Supplier ownership cannot be changed.
            // Only update records owned by this supplier.

            const sql = `
                UPDATE SupplierMaterial

                SET
                    material_id = ?,
                    unit_price = ?,
                    stock_available = ?

                WHERE supplier_material_id = ?

                AND supplier_id = ?
            `;

            const [result] = await db.query(sql, [
                data.materialId,
                data.unitPrice,
                data.stockAvailable,
                id,
                supplierId
            ]);

            if (result.affectedRows === 0) {

                return res.status(404).send(
                    'Supplier material not found.'
                );
            }

            return redirectToList(req, res);

        } catch (err) {

            return handleDatabaseError(res, err);
        }
    }
);

// ============================================
// 10. DELETE SUPPLIER MATERIAL
// ============================================

router.delete(
    '/delete/:id',
    requireSupplier,
    async (req, res) => {

        try {

            const id = String(
                req.params.id || ''
            ).trim();

            if (!isValidRecordId(id)) {

                return res.status(400).send(
                    'Invalid record ID.'
                );
            }

            const supplierId =
                req.session.user.supplier_id;

            const db = router.connection.promise();

            // Delete only records owned by
            // the authenticated supplier.

            const [result] = await db.query(`
                DELETE FROM SupplierMaterial

                WHERE supplier_material_id = ?

                AND supplier_id = ?
            `, [
                id,
                supplierId
            ]);

            if (result.affectedRows === 0) {

                return res.status(404).send(
                    'Supplier material not found.'
                );
            }

            return redirectToList(req, res);

        } catch (err) {

            return handleDatabaseError(res, err);
        }
    }
);

// ============================================
// 11. EXPORT ROUTER
// ============================================

module.exports = router;