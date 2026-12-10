// =====================================
// SUPPLIX - RFQ MANAGEMENT
// =====================================

const express = require('express');
const crypto = require('crypto');

const router = express.Router();

// Database connection assigned from app.js
router.connection = null;
const {scope,guard} = require('../middleware/transactions');
router.use(guard(router,'rfqs'));


// =====================================
// HELPER FUNCTIONS
// =====================================

// Convert submitted form values into arrays
function toArray(value) {

    if (value === undefined || value === null) {
        return [];
    }

    return Array.isArray(value) ? value : [value];
}


// Validate date format and actual calendar date
function isValidDate(value) {

    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }

    const [year, month, day] = value.split('-').map(Number);

    if (year < 1000 || year > 9999) {
        return false;
    }

    const date = new Date(Date.UTC(year, month - 1, day));

    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
}


// Validate RFQ information and materials
function validateRFQ(body, rfqIdOverride = null) {

    const rfq_id = rfqIdOverride !== null
        ? String(rfqIdOverride).trim()
        : String(body.rfq_id || '').trim();

    const project_id = String(body.project_id || '').trim();
    const created_by = String(body.created_by || '').trim();
    const deadline = String(body.deadline || '').trim();

    // RFQs are always created in draft status
    const status = 'draft';

    if (
        !rfq_id ||
        rfq_id.length > 20 ||
        !project_id ||
        project_id.length > 20 ||
        !created_by ||
        created_by.length > 20 ||
        !isValidDate(deadline)
    ) {

        return {
            error: 'Invalid RFQ information. Please check the form.'
        };
    }

    const materialIds = toArray(
        body['material_id[]'] ?? body.material_id
    );

    const quantities = toArray(
        body['quantity[]'] ?? body.quantity
    );

    const requiredDates = toArray(
        body['required_date[]'] ?? body.required_date
    );

    if (
        materialIds.length === 0 ||
        materialIds.length !== quantities.length ||
        materialIds.length !== requiredDates.length
    ) {

        return {
            error: 'Please select at least one material.'
        };
    }

    const items = [];
    const selectedMaterials = new Set();

    for (let i = 0; i < materialIds.length; i++) {

        const material_id = String(
            materialIds[i] || ''
        ).trim();

        const quantity = String(
            quantities[i] || ''
        ).trim();

        const required_date = String(
            requiredDates[i] || ''
        ).trim();

        const validQuantity = /^\d+(\.\d{1,4})?$/.test(quantity);

        if (
            !material_id ||
            material_id.length > 20 ||
            !validQuantity ||
            !Number.isFinite(Number(quantity)) ||
            Number(quantity) <= 0 ||
            Number(quantity) >= 100000000000000 ||
            (
                required_date !== '' &&
                !isValidDate(required_date)
            )
        ) {

            return {
                error:
                    'Invalid material information at row ' +
                    (i + 1) + '.'
            };
        }

        const materialKey = material_id.toLowerCase();

        if (selectedMaterials.has(materialKey)) {

            return {
                error: 'Duplicate materials are not allowed in one RFQ.'
            };
        }

        selectedMaterials.add(materialKey);

        items.push({
            material_id,
            quantity,
            required_date: required_date || null
        });
    }

    return {
        rfq_id,
        project_id,
        created_by,
        deadline,
        status,
        items
    };
}


// Convert MySQL callback into Promise
function query(connection, sql, params = []) {

    return new Promise((resolve, reject) => {

        connection.query(sql, params, (err, rows) => {

            if (err) {
                return reject(err);
            }

            resolve(rows);
        });
    });
}


// Start database transaction
function beginTransaction(connection) {

    return new Promise((resolve, reject) => {

        connection.beginTransaction(err => {

            if (err) {
                return reject(err);
            }

            resolve();
        });
    });
}


// Commit database transaction
function commitTransaction(connection) {

    return new Promise((resolve, reject) => {

        connection.commit(err => {

            if (err) {
                return reject(err);
            }

            resolve();
        });
    });
}


// Roll back database transaction
function rollbackTransaction(connection) {

    return new Promise(resolve => {

        connection.rollback(err => {

            if (err) {
                console.error('Rollback error:', err);
            }

            resolve();
        });
    });
}


// Generate unique RFQ Item ID
function generateItemId() {

    return 'RI_' + crypto.randomBytes(8).toString('hex');
}


// Add RFQ status flags for Handlebars
function addStatusFlags(rfq) {

    rfq.isDraft = rfq.status === 'draft';
    rfq.isOpen = rfq.status === 'open';
    rfq.isClosed = rfq.status === 'closed';

    rfq.canEdit = rfq.isDraft;
    rfq.canDelete = rfq.isDraft;
    rfq.canSend = rfq.isDraft;

    rfq.isLocked = !rfq.isDraft;

    return rfq;
}


// Handle database errors
function handleDatabaseError(res, err, action) {

    console.error('RFQ ' + action + ' error:', err);

    if (err.code === 'ER_DUP_ENTRY') {

        return res.status(409).send(
            'RFQ ID or another unique record already exists.'
        );
    }

    if (
        err.code === 'ER_NO_REFERENCED_ROW_2' ||
        err.code === 'ER_NO_REFERENCED_ROW'
    ) {

        return res.status(400).send(
            'Invalid project, user, material, or supplier selection.'
        );
    }

    if (
        err.code === 'ER_ROW_IS_REFERENCED_2' ||
        err.code === 'ER_ROW_IS_REFERENCED'
    ) {

        return res.status(409).send(
            'This record is referenced by other records and cannot be removed.'
        );
    }

    return res.status(500).send(
        'Unable to ' + action + ' RFQ. Please try again.'
    );
}


// Redirect after successful operation
function sendSuccess(req, res) {

    if (req.get('HX-Request')) {

        res.set('HX-Redirect', '/rfqs/');

        return res.sendStatus(200);
    }

    return res.redirect('/rfqs/');
}


// =====================================
// SUPPLIER MATERIAL MATCHING
// =====================================

async function loadMatchingSuppliers(
    connection,
    rfqId,
    itemCount
) {

    const sql = `
        SELECT DISTINCT
            s.supplier_id,
            s.company_name,
            sm.material_id,
            m.name AS material_name,
            m.unit,
            sm.unit_price,
            sm.stock_available

        FROM RFQ_Item ri

        JOIN SupplierMaterial sm
            ON sm.material_id = ri.material_id

        JOIN Supplier s
            ON s.supplier_id = sm.supplier_id

        JOIN Material m
            ON m.material_id = sm.material_id

        WHERE ri.rfq_id = ?

        ORDER BY
            s.company_name ASC,
            s.supplier_id ASC,
            m.name ASC
    `;

    const rows = await query(
        connection,
        sql,
        [rfqId]
    );

    const groups = new Map();

    for (const row of rows) {

        if (!groups.has(row.supplier_id)) {

            groups.set(row.supplier_id, {

                supplier_id: row.supplier_id,

                company_name: row.company_name,

                materials: [],

                totalMaterials: itemCount
            });
        }

        const inStock =
            Number(row.stock_available) === 1;

        groups.get(row.supplier_id).materials.push({

            material_id: row.material_id,

            material_name: row.material_name,

            unit: row.unit,

            unit_price: row.unit_price,

            stock_available: row.stock_available,

            inStock,

            outOfStock: !inStock
        });
    }

    const matchingSuppliers = [...groups.values()]
        .map(supplier => {

            const matchedCount =
                supplier.materials.length;

            const inStockCount =
                supplier.materials.filter(
                    material => material.inStock
                ).length;

            const outOfStockCount =
                matchedCount - inStockCount;

            return {

                ...supplier,

                matchedCount,

                inStockCount,

                outOfStockCount,

                fullMatch:
                    matchedCount === itemCount,

                partialMatch:
                    matchedCount < itemCount,

                allInStock:
                    inStockCount === matchedCount,

                hasAvailableStock:
                    inStockCount > 0,

                hasOutOfStock:
                    outOfStockCount > 0,

                matchPercentage:
                    itemCount > 0
                        ? Math.round(
                            matchedCount / itemCount * 100
                        )
                        : 0
            };
        });

    // Prioritize suppliers with more matching
    // materials and available stock
    matchingSuppliers.sort((a, b) => {

        if (b.matchedCount !== a.matchedCount) {

            return b.matchedCount - a.matchedCount;
        }

        if (b.inStockCount !== a.inStockCount) {

            return b.inStockCount - a.inStockCount;
        }

        return (
            a.company_name.localeCompare(b.company_name) ||
            String(a.supplier_id).localeCompare(
                String(b.supplier_id)
            )
        );
    });

    return matchingSuppliers;
}


// =====================================
// 1. RFQ LIST + SEARCH
// =====================================

router.get('/', async (req, res) => {

    const search = String(
        req.query.search || ''
    ).trim();

    let sql = `
        SELECT
            r.rfq_id,
            r.project_id,
            p.name AS project_name,
            r.created_by,
            u.name AS created_by_name,
            DATE_FORMAT(
                r.deadline,
                '%Y-%m-%d'
            ) AS deadline,
            r.status,
            DATE_FORMAT(
                r.created_at,
                '%Y-%m-%d %H:%i'
            ) AS created_at

        FROM RFQ r

        LEFT JOIN Project p
            ON r.project_id = p.project_id

        LEFT JOIN \`User\` u
            ON r.created_by = u.user_id
    `;

    const [condition, params] = scope(req.session.user, 'r', null);
    sql += `  WHERE (${condition})`;

    if (search !== '') {

        sql += `
            AND (r.rfq_id LIKE ?
               OR r.project_id LIKE ?
               OR p.name LIKE ?)
        `;

        params.push(
            '%' + search + '%',
            '%' + search + '%',
            '%' + search + '%'
        );
    }

    sql += `
        ORDER BY
            r.created_at DESC,
            r.rfq_id ASC

        LIMIT 100
    `;

    try {

        const rfqs = await query(
            router.connection,
            sql,
            params
        );

        rfqs.forEach(rfq => {

            addStatusFlags(rfq);
            if(req.session.user.role!=='GC'){rfq.canEdit=false;rfq.canDelete=false;}
        });

        return res.render('rfqs/index', {

            layout: false,

            rfqs,

            search
        });

    } catch (err) {

        console.error('Error loading RFQs:', err);

        return res.status(500).send('Database error');
    }
});


// =====================================
// 2. LOAD FORM OPTIONS
// =====================================

async function loadFormOptions(
    connection,
    includeInactive = false
) {

    const sqlProjects = includeInactive

        ? `
            SELECT
                project_id,
                name

            FROM Project

            ORDER BY name ASC
        `

        : `
            SELECT
                project_id,
                name

            FROM Project

            WHERE status = 'active'

            ORDER BY name ASC
        `;

    const sqlUsers = `
        SELECT
            user_id,
            name

        FROM \`User\`

        WHERE role = 'GC'

        ORDER BY name ASC
    `;

    const sqlMaterials = `
        SELECT
            material_id,
            name,
            category,
            unit,
            specification

        FROM Material

        ORDER BY name ASC
    `;

    const projects = await query(
        connection,
        sqlProjects
    );

    const users = await query(
        connection,
        sqlUsers
    );

    const materials = await query(
        connection,
        sqlMaterials
    );

    return {
        projects,
        users,
        materials
    };
}


// =====================================
// 3. CREATE RFQ - DISPLAY FORM
// =====================================

router.get('/add', async (req, res) => {

    try {

        const options = await loadFormOptions(router.connection);
        const [owned] = await router.connection.promise().execute("SELECT project_id FROM Project WHERE owner_user_id=?",[req.session.user.user_id]);
        options.projects=options.projects.filter(p=>owned.some(o=>o.project_id===p.project_id));
        options.users=options.users.filter(u=>u.user_id===req.session.user.user_id);

        return res.render('rfqs/add', {

            layout: false,

            projects: options.projects,

            users: options.users,

            materials: options.materials
        });

    } catch (err) {

        console.error(
            'Error loading Create RFQ form:',
            err
        );

        return res.status(500).send('Database error');
    }
});


// =====================================
// 4. CREATE RFQ - SAVE TO DATABASE
// =====================================

router.post('/add', async (req, res) => {

    const data = validateRFQ(req.body);

    if (data.error) {

        return res.status(400).send(data.error);
    }

    const connection = router.connection;

    let transactionStarted = false;

    try {

        await beginTransaction(connection);

        transactionStarted = true;

        // Insert RFQ header
        const sqlRFQ = `
            INSERT INTO RFQ
            (
                rfq_id,
                project_id,
                created_by,
                deadline,
                status
            )

            VALUES (?, ?, ?, ?, ?)
        `;

        await query(connection, sqlRFQ, [

            data.rfq_id,

            data.project_id,

            data.created_by,

            data.deadline,

            'draft'
        ]);

        // Insert RFQ materials
        const sqlItem = `
            INSERT INTO RFQ_Item
            (
                rfq_item_id,
                rfq_id,
                material_id,
                quantity,
                required_date
            )

            VALUES (?, ?, ?, ?, ?)
        `;

        for (const item of data.items) {

            await query(connection, sqlItem, [

                generateItemId(),

                data.rfq_id,

                item.material_id,

                item.quantity,

                item.required_date
            ]);
        }

        await commitTransaction(connection);

        transactionStarted = false;

        return sendSuccess(req, res);

    } catch (err) {

        if (transactionStarted) {

            await rollbackTransaction(connection);
        }

        return handleDatabaseError(
            res,
            err,
            'create'
        );
    }
});


// =====================================
// 5. EDIT RFQ - DISPLAY FORM
// =====================================

router.get('/edit/:id', async (req, res) => {

    const rfqId = String(
        req.params.id || ''
    ).trim();

    if (!rfqId || rfqId.length > 20) {

        return res.status(400).send(
            'Invalid RFQ ID.'
        );
    }

    try {

        // Load RFQ header
        const sqlRFQ = `
            SELECT
                rfq_id,
                project_id,
                created_by,
                DATE_FORMAT(
                    deadline,
                    '%Y-%m-%d'
                ) AS deadline,
                status

            FROM RFQ

            WHERE rfq_id = ?
        `;

        const rows = await query(
            router.connection,
            sqlRFQ,
            [rfqId]
        );

        if (rows.length === 0) {

            return res.status(404).send(
                'RFQ not found.'
            );
        }

        const rfq = rows[0];

        // Only draft RFQs can be edited
        if (rfq.status !== 'draft') {

            return res.status(403).send(
                'This RFQ is locked and cannot be edited.'
            );
        }

        addStatusFlags(rfq);
            if(req.session.user.role!=='GC'){rfq.canEdit=false;rfq.canDelete=false;}

        // Load existing RFQ materials
        const sqlItems = `
            SELECT
                rfq_item_id,
                material_id,
                quantity,
                DATE_FORMAT(
                    required_date,
                    '%Y-%m-%d'
                ) AS required_date

            FROM RFQ_Item

            WHERE rfq_id = ?

            ORDER BY rfq_item_id ASC
        `;

        const items = await query(
            router.connection,
            sqlItems,
            [rfqId]
        );

        // Load dropdown options
        const options = await loadFormOptions(
            router.connection,
            true
        );

        // Include original creator if no longer GC
        if (
            !options.users.some(
                user => user.user_id === rfq.created_by
            )
        ) {

            const originalUser = await query(
                router.connection,
                `
                    SELECT
                        user_id,
                        name

                    FROM \`User\`

                    WHERE user_id = ?
                `,
                [rfq.created_by]
            );

            if (originalUser.length > 0) {

                options.users.push(
                    originalUser[0]
                );
            }
        }

        // Mark selected project
        options.projects.forEach(project => {

            project.selected =
                project.project_id === rfq.project_id;
        });

        // Mark selected user
        options.users.forEach(user => {

            user.selected =
                user.user_id === rfq.created_by;
        });

        // Mark selected material for each item
        items.forEach(item => {

            item.materialOptions =
                options.materials.map(material => ({

                    material_id:
                        material.material_id,

                    name:
                        material.name,

                    category:
                        material.category,

                    unit:
                        material.unit,

                    specification:
                        material.specification,

                    selected:
                        material.material_id === item.material_id
                }));
        });

        return res.render('rfqs/edit', {

            layout: false,

            rfq,

            items,

            rfqItems: items,

            projects: options.projects,

            users: options.users,

            materials: options.materials,

            statusDraft: rfq.isDraft,

            statusOpen: rfq.isOpen,

            statusClosed: rfq.isClosed
        });

    } catch (err) {

        console.error(
            'Error loading Edit RFQ form:',
            err
        );

        return res.status(500).send('Database error');
    }
});


// =====================================
// 6. EDIT RFQ - SAVE CHANGES
// =====================================

router.post('/edit/:id', async (req, res) => {

    const rfqId = String(
        req.params.id || ''
    ).trim();

    const data = validateRFQ(
        req.body,
        rfqId
    );

    if (data.error) {

        return res.status(400).send(data.error);
    }

    const connection = router.connection;

    let transactionStarted = false;

    try {

        await beginTransaction(connection);

        transactionStarted = true;

        // Lock RFQ while updating
        const existingRFQ = await query(
            connection,
            `
                SELECT
                    rfq_id,
                    status

                FROM RFQ

                WHERE rfq_id = ?

                FOR UPDATE
            `,
            [rfqId]
        );

        if (existingRFQ.length === 0) {

            await rollbackTransaction(connection);

            transactionStarted = false;

            return res.status(404).send(
                'RFQ not found.'
            );
        }

        // Prevent editing non-draft RFQs
        if (existingRFQ[0].status !== 'draft') {

            await rollbackTransaction(connection);

            transactionStarted = false;

            return res.status(403).send(
                'This RFQ has already been sent or closed and cannot be edited.'
            );
        }

        // Update RFQ header
        const sqlUpdate = `
            UPDATE RFQ

            SET
                project_id = ?,
                created_by = ?,
                deadline = ?

            WHERE rfq_id = ?
        `;

        await query(connection, sqlUpdate, [

            data.project_id,

            data.created_by,

            data.deadline,

            rfqId
        ]);

        // Load and lock existing RFQ items
        const existingItems = await query(
            connection,
            `
                SELECT
                    rfq_item_id,
                    material_id,
                    quantity,
                    required_date

                FROM RFQ_Item

                WHERE rfq_id = ?

                FOR UPDATE
            `,
            [rfqId]
        );

        // Map existing items by material ID
        const existingByMaterial = new Map();

        for (const item of existingItems) {

            existingByMaterial.set(

                String(
                    item.material_id
                ).toLowerCase(),

                item
            );
        }

        // Collect submitted material IDs
        const submittedMaterialIds = new Set(

            data.items.map(
                item => item.material_id.toLowerCase()
            )
        );

        // Update existing items or insert new items
        for (const item of data.items) {

            const existing = existingByMaterial.get(
                item.material_id.toLowerCase()
            );

            if (existing) {

                // Preserve original rfq_item_id
                const sqlUpdateItem = `
                    UPDATE RFQ_Item

                    SET
                        quantity = ?,
                        required_date = ?

                    WHERE rfq_item_id = ?
                      AND rfq_id = ?
                `;

                await query(
                    connection,
                    sqlUpdateItem,
                    [

                        item.quantity,

                        item.required_date,

                        existing.rfq_item_id,

                        rfqId
                    ]
                );

            } else {

                // Insert newly selected material
                const sqlInsertItem = `
                    INSERT INTO RFQ_Item
                    (
                        rfq_item_id,
                        rfq_id,
                        material_id,
                        quantity,
                        required_date
                    )

                    VALUES (?, ?, ?, ?, ?)
                `;

                await query(
                    connection,
                    sqlInsertItem,
                    [

                        generateItemId(),

                        rfqId,

                        item.material_id,

                        item.quantity,

                        item.required_date
                    ]
                );
            }
        }

        // Delete removed materials
        for (const existing of existingItems) {

            if (
                !submittedMaterialIds.has(
                    String(
                        existing.material_id
                    ).toLowerCase()
                )
            ) {

                await query(
                    connection,
                    `
                        DELETE FROM RFQ_Item

                        WHERE rfq_item_id = ?
                          AND rfq_id = ?
                    `,
                    [

                        existing.rfq_item_id,

                        rfqId
                    ]
                );
            }
        }

        // Commit changes
        await commitTransaction(connection);

        transactionStarted = false;

        return sendSuccess(req, res);

    } catch (err) {

        if (transactionStarted) {

            await rollbackTransaction(connection);
        }

        return handleDatabaseError(
            res,
            err,
            'update'
        );
    }
});


// =====================================
// 7. DELETE RFQ
// =====================================

router.delete('/delete/:id', async (req, res) => {

    const rfqId = String(
        req.params.id || ''
    ).trim();

    if (!rfqId || rfqId.length > 20) {

        return res.status(400).send(
            'Invalid RFQ ID.'
        );
    }

    const connection = router.connection;

    let transactionStarted = false;

    try {

        await beginTransaction(connection);

        transactionStarted = true;

        // Check and lock RFQ
        const existingRFQ = await query(
            connection,
            `
                SELECT
                    rfq_id,
                    status

                FROM RFQ

                WHERE rfq_id = ?

                FOR UPDATE
            `,
            [rfqId]
        );

        if (existingRFQ.length === 0) {

            await rollbackTransaction(connection);

            transactionStarted = false;

            return res.status(404).send(
                'RFQ not found.'
            );
        }

        // Prevent deleting non-draft RFQs
        if (existingRFQ[0].status !== 'draft') {

            await rollbackTransaction(connection);

            transactionStarted = false;

            return res.status(403).send(
                'This RFQ has already been sent or closed and cannot be deleted.'
            );
        }

        // Delete RFQ materials first
        await query(
            connection,
            `
                DELETE FROM RFQ_Item

                WHERE rfq_id = ?
            `,
            [rfqId]
        );

        // Delete RFQ header
        await query(
            connection,
            `
                DELETE FROM RFQ

                WHERE rfq_id = ?
            `,
            [rfqId]
        );

        // Commit transaction
        await commitTransaction(connection);

        transactionStarted = false;

        return sendSuccess(req, res);

    } catch (err) {

        if (transactionStarted) {

            await rollbackTransaction(connection);
        }

        return handleDatabaseError(
            res,
            err,
            'delete'
        );
    }
});


// =====================================
// 8. VIEW RFQ DETAILS
// =====================================

router.get('/detail/:id', async (req, res) => {

    const rfqId = String(
        req.params.id || ''
    ).trim();

    if (!rfqId || rfqId.length > 20) {

        return res.status(400).send(
            'Invalid RFQ ID.'
        );
    }

    try {

        const connection = router.connection;

        // Load RFQ information
        const sqlRFQ = `
            SELECT
                r.rfq_id,
                r.project_id,
                p.name AS project_name,
                r.created_by,
                u.name AS created_by_name,
                DATE_FORMAT(
                    r.deadline,
                    '%Y-%m-%d'
                ) AS deadline,
                r.status,
                DATE_FORMAT(
                    r.created_at,
                    '%Y-%m-%d %H:%i'
                ) AS created_at

            FROM RFQ r

            LEFT JOIN Project p
                ON r.project_id = p.project_id

            LEFT JOIN \`User\` u
                ON r.created_by = u.user_id

            WHERE r.rfq_id = ?
        `;

        const rows = await query(
            connection,
            sqlRFQ,
            [rfqId]
        );

        if (rows.length === 0) {

            return res.status(404).send(
                'RFQ not found.'
            );
        }

        const rfq = addStatusFlags(rows[0]);
        if(req.session.user.role!=='GC'){rfq.canEdit=false;rfq.canDelete=false;}

        // Load RFQ materials
        const sqlItems = `
            SELECT
                ri.rfq_item_id,
                ri.material_id,
                m.name AS material_name,
                m.category,
                m.unit,
                m.specification,
                ri.quantity,
                DATE_FORMAT(
                    ri.required_date,
                    '%Y-%m-%d'
                ) AS required_date

            FROM RFQ_Item ri

            LEFT JOIN Material m
                ON ri.material_id = m.material_id

            WHERE ri.rfq_id = ?

            ORDER BY m.name ASC
        `;

        const items = await query(
            connection,
            sqlItems,
            [rfqId]
        );

        // Load invited suppliers
        const sqlSuppliers = `
            SELECT
                rs.supplier_id,
                s.company_name,
                rs.status,
                DATE_FORMAT(
                    rs.invited_at,
                    '%Y-%m-%d %H:%i'
                ) AS invited_at

            FROM RFQ_Supplier rs

            LEFT JOIN Supplier s
                ON rs.supplier_id = s.supplier_id

            WHERE rs.rfq_id = ?

            ORDER BY
                s.company_name ASC,
                rs.supplier_id ASC
        `;

        let suppliers = await query(
            connection,
            sqlSuppliers,
            [rfqId]
        );

        if(req.session.user.role==='Supplier') suppliers=suppliers.filter(s=>s.supplier_id===req.session.user.supplier_id);
        // Add status flags for invited suppliers
        suppliers.forEach(supplier => {

            supplier.isInvited =
                supplier.status === 'invited';

            supplier.isResponded =
                supplier.status === 'responded';

            supplier.isDeclined =
                supplier.status === 'declined';
        });

        // Load matching suppliers only for draft RFQs
        const matchingSuppliers = req.session.user.role==='GC' && rfq.isDraft

            ? await loadMatchingSuppliers(
                connection,
                rfqId,
                items.length
            )

            : [];

        await require('../middleware/ratings').annotate(connection, req.session.user, matchingSuppliers);

        // Calculate supplier matching statistics
        const matchingSupplierCount =
            matchingSuppliers.length;

        const fullMatchCount =
            matchingSuppliers.filter(
                supplier => supplier.fullMatch
            ).length;

        const partialMatchCount =
            matchingSuppliers.filter(
                supplier => supplier.partialMatch
            ).length;

        const inStockSupplierCount =
            matchingSuppliers.filter(
                supplier => supplier.hasAvailableStock
            ).length;

        const outOfStockSupplierCount =
            matchingSuppliers.filter(
                supplier => !supplier.hasAvailableStock
            ).length;

        // Determine whether RFQ can be sent
        rfq.canSend =
            req.session.user.role==='GC' && rfq.isDraft &&
            items.length > 0 &&
            matchingSupplierCount > 0;

        // Render RFQ detail page
        return res.render('rfqs/detail', {

            layout: false,

            rfq,

            items,

            suppliers,

            itemCount: items.length,

            supplierCount: suppliers.length,

            matchingSuppliers,

            matchingSupplierCount,

            fullMatchCount,

            partialMatchCount,

            inStockSupplierCount,

            outOfStockSupplierCount,

            hasMatchingSuppliers:
                matchingSupplierCount > 0
        });

    } catch (err) {

        console.error(
            'Error loading RFQ details:',
            err
        );

        return res.status(500).send(
            'Unable to load RFQ details.'
        );
    }
});


// =====================================
// 9. SEND RFQ TO SELECTED SUPPLIERS
// =====================================

router.post('/send/:id', async (req, res) => {

    const rfqId = String(
        req.params.id || ''
    ).trim();

    // Get selected supplier IDs
    const selectedSuppliers = [

        ...new Set(

            toArray(

                req.body['supplier_id[]'] ??
                req.body.supplier_id

            ).map(id => String(id).trim())
        )
    ];

    // Validate RFQ ID
    if (!rfqId || rfqId.length > 20) {

        return res.status(400).send(
            'Invalid RFQ ID.'
        );
    }

    // Validate supplier selection
    if (
        selectedSuppliers.length === 0 ||
        selectedSuppliers.some(
            id => !id || id.length > 20
        )
    ) {

        return res.status(400).send(
            'Please select at least one valid supplier.'
        );
    }

    const connection = router.connection;

    let transactionStarted = false;

    try {

        // Start transaction
        await beginTransaction(connection);

        transactionStarted = true;

        // Rollback and return validation error
        const rejectRequest = async (
            status,
            message
        ) => {

            await rollbackTransaction(connection);

            transactionStarted = false;

            return res.status(status).send(message);
        };

        // Check and lock RFQ
        const existingRFQ = await query(
            connection,
            `
                SELECT
                    rfq_id,
                    status

                FROM RFQ

                WHERE rfq_id = ?

                FOR UPDATE
            `,
            [rfqId]
        );

        // Check whether RFQ exists
        if (existingRFQ.length === 0) {

            return await rejectRequest(

                404,

                'RFQ not found.'
            );
        }

        // Only draft RFQs can be sent
        if (existingRFQ[0].status !== 'draft') {

            return await rejectRequest(

                403,

                'This RFQ has already been sent or closed.'
            );
        }

        // Load requested materials
        const items = await query(
            connection,
            `
                SELECT
                    rfq_item_id,
                    material_id

                FROM RFQ_Item

                WHERE rfq_id = ?

                FOR UPDATE
            `,
            [rfqId]
        );

        // RFQ must contain at least one material
        if (items.length === 0) {

            return await rejectRequest(

                400,

                'RFQ must contain at least one material.'
            );
        }

        // Find matching suppliers
        const matchingSuppliers =
            await loadMatchingSuppliers(

                connection,

                rfqId,

                items.length
            );

        // Create a set of eligible supplier IDs
        const allowedSupplierIds = new Set(

            matchingSuppliers.map(

                supplier =>
                    String(supplier.supplier_id)
            )
        );

        // Prevent inviting unmatched suppliers
        const invalidSuppliers =
            selectedSuppliers.filter(

                supplierId =>
                    !allowedSupplierIds.has(supplierId)
            );

        if (invalidSuppliers.length > 0) {

            return await rejectRequest(

                400,

                'One or more selected suppliers do not match the requested materials.'
            );
        }

        // Check existing supplier invitations
        const existingInvitations = await query(
            connection,
            `
                SELECT
                    supplier_id

                FROM RFQ_Supplier

                WHERE rfq_id = ?

                FOR UPDATE
            `,
            [rfqId]
        );

        // Prevent duplicate invitations
        if (existingInvitations.length > 0) {

            return await rejectRequest(

                409,

                'Supplier invitations already exist for this RFQ.'
            );
        }

        // Insert selected suppliers
        const sqlInsertSupplier = `
            INSERT INTO RFQ_Supplier
            (
                rfq_id,
                supplier_id,
                status
            )

            VALUES (?, ?, 'invited')
        `;

        for (const supplierId of selectedSuppliers) {

            await query(
                connection,
                sqlInsertSupplier,
                [

                    rfqId,

                    supplierId
                ]
            );
        }

        // Change RFQ status from Draft to Open
        const updateResult = await query(
            connection,
            `
                UPDATE RFQ

                SET status = 'open'

                WHERE rfq_id = ?
                  AND status = 'draft'
            `,
            [rfqId]
        );

        // Ensure status was updated successfully
        if (updateResult.affectedRows !== 1) {

            return await rejectRequest(

                409,

                'Unable to update RFQ status.'
            );
        }

        // Commit supplier invitations and RFQ status
        await commitTransaction(connection);

        transactionStarted = false;

        console.log(

            'RFQ sent successfully:',

            rfqId,

            'Suppliers:',

            selectedSuppliers.length
        );

        // Redirect to RFQ List
        return sendSuccess(req, res);

    } catch (err) {

        if (transactionStarted) {

            await rollbackTransaction(connection);
        }

        return handleDatabaseError(
            res,
            err,
            'send'
        );
    }
});


// =====================================
// 10. EXPORT ROUTER
// =====================================

module.exports = router;