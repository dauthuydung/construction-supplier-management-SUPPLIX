const express = require('express');
const router = express.Router();

router.connection = null;

// ============================================
// 1. DATABASE ERROR HANDLING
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
// 2. INPUT VALIDATION
// ============================================

function validateInput(body) {
    const supplierId = String(
        body.supplier_id || ''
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
        return { error: 'Invalid supplier.' };
    }

    if (!materialId || materialId.length > 20) {
        return { error: 'Invalid material.' };
    }

    if (!/^\d{1,14}(\.\d{1,4})?$/.test(unitPrice)) {
        return { error: 'Invalid unit price.' };
    }

    if (!['0', '1'].includes(stockAvailable)) {
        return { error: 'Invalid stock status.' };
    }

    return {
        supplierId,
        materialId,
        unitPrice,
        stockAvailable: Number(stockAvailable)
    };
}

// ============================================
// 3. SUPPLIER MATERIAL LIST AND SEARCH
// ============================================

router.get('/', async (req, res) => {
    try {
        const db = router.connection.promise();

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

        const params = [];

        if (search) {
            sql += `
                WHERE
                    sm.supplier_id LIKE ?
                    OR s.company_name LIKE ?
                    OR sm.material_id LIKE ?
                    OR m.name LIKE ?
            `;

            const keyword = '%' + search + '%';

            params.push(
                keyword,
                keyword,
                keyword,
                keyword
            );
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
        });

        return res.render(
            'supplier_materials/index',
            {
                layout: false,
                supplierMaterials: records,
                search
            }
        );

    } catch (err) {
        return handleDatabaseError(res, err);
    }
});

// ============================================
// 4. CREATE SUPPLIER MATERIAL FORM
// ============================================

router.get('/add', async (req, res) => {
    try {
        const db = router.connection.promise();

        const [suppliers] = await db.query(`
            SELECT
                supplier_id,
                company_name
            FROM Supplier
            ORDER BY company_name ASC
        `);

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
                materials
            }
        );

    } catch (err) {
        return handleDatabaseError(res, err);
    }
});

// ============================================
// 5. CREATE SUPPLIER MATERIAL
// ============================================

router.post('/add', async (req, res) => {
    try {
        const data = validateInput(req.body);

        if (data.error) {
            return res.status(400).send(data.error);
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

        if (req.get('HX-Request') === 'true') {
            res.set(
                'HX-Redirect',
                '/supplier_materials/'
            );

            return res.sendStatus(200);
        }

        return res.redirect('/supplier_materials/');

    } catch (err) {
        return handleDatabaseError(res, err);
    }
});

// ============================================
// 6. EDIT SUPPLIER MATERIAL FORM
// ============================================

router.get('/edit/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();

        if (!/^[1-9]\d*$/.test(id)) {
            return res.status(400).send(
                'Invalid record ID.'
            );
        }

        const db = router.connection.promise();

        const [records] = await db.query(`
            SELECT
                supplier_material_id,
                supplier_id,
                material_id,
                unit_price,
                stock_available
            FROM SupplierMaterial
            WHERE supplier_material_id = ?
        `, [id]);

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
            ORDER BY company_name ASC
        `);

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
                materials
            }
        );

    } catch (err) {
        return handleDatabaseError(res, err);
    }
});

// ============================================
// 7. UPDATE SUPPLIER MATERIAL
// ============================================

router.post('/edit/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();

        if (!/^[1-9]\d*$/.test(id)) {
            return res.status(400).send(
                'Invalid record ID.'
            );
        }

        const data = validateInput(req.body);

        if (data.error) {
            return res.status(400).send(data.error);
        }

        const db = router.connection.promise();

        const sql = `
            UPDATE SupplierMaterial
            SET
                supplier_id = ?,
                material_id = ?,
                unit_price = ?,
                stock_available = ?
            WHERE supplier_material_id = ?
        `;

        const [result] = await db.query(sql, [
            data.supplierId,
            data.materialId,
            data.unitPrice,
            data.stockAvailable,
            id
        ]);

        if (result.affectedRows === 0) {
            return res.status(404).send(
                'Supplier material not found.'
            );
        }

        if (req.get('HX-Request') === 'true') {
            res.set(
                'HX-Redirect',
                '/supplier_materials/'
            );

            return res.sendStatus(200);
        }

        return res.redirect('/supplier_materials/');

    } catch (err) {
        return handleDatabaseError(res, err);
    }
});

// ============================================
// 8. DELETE SUPPLIER MATERIAL
// ============================================

router.delete('/delete/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();

        if (!/^[1-9]\d*$/.test(id)) {
            return res.status(400).send(
                'Invalid record ID.'
            );
        }

        const db = router.connection.promise();

        const [result] = await db.query(`
            DELETE FROM SupplierMaterial
            WHERE supplier_material_id = ?
        `, [id]);

        if (result.affectedRows === 0) {
            return res.status(404).send(
                'Supplier material not found.'
            );
        }

        if (req.get('HX-Request') === 'true') {
            res.set(
                'HX-Redirect',
                '/supplier_materials/'
            );

            return res.sendStatus(200);
        }

        return res.redirect('/supplier_materials/');

    } catch (err) {
        return handleDatabaseError(res, err);
    }
});

// ============================================
// 9. EXPORT ROUTER
// ============================================

module.exports = router;