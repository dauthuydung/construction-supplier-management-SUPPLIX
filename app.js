
const express = require('express');
const db = require('mysql2');
const { engine } = require('express-handlebars');

const app = express();

// =====================================
// 1. HANDLEBARS CONFIGURATION
// =====================================

// Bootstrap badge colour for quotation / purchase order statuses
const STATUS_BADGES = {
    pending: 'bg-warning text-dark',
    accepted: 'bg-success',
    rejected: 'bg-danger',
    draft: 'bg-secondary',
    in_progress: 'bg-info text-dark',
    fulfilled: 'bg-primary',
    // Delivery statuses
    dispatched: 'bg-info text-dark',
    out_for_delivery: 'bg-primary',
    delivered: 'bg-success',
    delayed: 'bg-danger'
};

app.engine('hbs', engine({
    extname: '.hbs',
    defaultLayout: false,
    partialsDir: 'views',
    helpers: {
        statusBadge: status => STATUS_BADGES[status] || 'bg-secondary'
    }
}));

app.set('view engine', 'hbs');
app.set('views', './views');

// =====================================
// 2. MIDDLEWARE
// =====================================

// Read HTML form data
app.use(express.urlencoded({ extended: true }));

// Static files
app.use(express.static('public'));

app.use(express.static('node_modules/htmx.org/dist'));

app.use(express.static('node_modules/bootstrap/dist/css'));

app.use(express.static('node_modules/bootstrap/dist/js'));

app.use(express.static('node_modules/bootstrap-icons/font'));

// =====================================
// 3. MYSQL DATABASE CONNECTION
// =====================================

const configs = require('./config');

const connection = db.createConnection(configs.db);

connection.connect((err) => {
    if (err) {
        console.error('Error connecting to database:', err);
        process.exit(1);
    }

    console.log('Connected to database');
});

// =====================================
// 4. HOME PAGE - SUPPLIX DASHBOARD
// =====================================

// Procurement numbers shown on the dashboard
function loadDashboardStats(callback) {
    const sql = `
        SELECT
            (SELECT COUNT(*) FROM Supplier) AS suppliers,
            (SELECT COUNT(*) FROM Material) AS materials,
            (SELECT COUNT(*) FROM RFQ WHERE status = 'open') AS open_rfqs,
            (SELECT COUNT(*) FROM Quotation WHERE status = 'pending') AS pending_quotations,
            (SELECT COUNT(*) FROM PurchaseOrder
             WHERE status IN ('pending', 'accepted', 'in_progress')) AS active_pos,
            (SELECT COALESCE(SUM(poi.agreed_unit_price * poi.quantity), 0)
             FROM PO_Item poi
             JOIN PurchaseOrder po ON poi.po_id = po.po_id
             WHERE po.status <> 'rejected') AS po_value,
            (SELECT COUNT(*) FROM Delivery
             WHERE status <> 'delivered') AS open_deliveries
    `;

    connection.query(sql, (err, rows) => {
        if (err) {
            // The dashboard still works without the numbers
            console.error('Error loading dashboard stats:', err);
            return callback(null);
        }

        const stats = rows[0];
        // A dashboard summary only needs cents
        stats.po_value = Number(stats.po_value).toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        });
        stats.open_deliveries_label = stats.open_deliveries === 1
            ? '1 delivery'
            : stats.open_deliveries + ' deliveries';

        // Delivery alerts (MVP: shown on the dashboard, no notification table):
        // delayed deliveries and deliveries past their estimated date
        const alertSql = `
            SELECT d.delivery_id, d.po_id, d.status, d.delay_reason,
                   DATE_FORMAT(d.estimated_date, '%Y-%m-%d') AS estimated_date,
                   s.company_name,
                   d.status = 'delayed' AS is_delayed
            FROM Delivery d
            JOIN PurchaseOrder po ON d.po_id = po.po_id
            JOIN Quotation q ON po.quotation_id = q.quotation_id
            JOIN Supplier s ON q.supplier_id = s.supplier_id
            WHERE d.status = 'delayed'
               OR (d.status <> 'delivered' AND d.estimated_date < CURDATE())
            ORDER BY d.estimated_date ASC
            LIMIT 5
        `;

        connection.query(alertSql, (alertErr, alerts) => {
            if (alertErr) console.error('Error loading delivery alerts:', alertErr);
            stats.deliveryAlerts = alertErr ? [] : alerts;
            callback(stats);
        });
    });
}

app.get('/', (req, res) => {
    loadDashboardStats(stats => {

        // HTMX request (sidebar "Dashboard" link): only the main content
        if (req.get('HX-Request')) {
            return res.render('dashboard', { stats });
        }

        // Normal browser request: full layout with the dashboard
        res.render('index', {
            title: 'SUPPLIX - Construction Supplier Management System',
            stats
        });
    });
});

// =====================================
// 5. PAGE LAYOUT HANDLING
// =====================================

// Normal request: render the main dashboard layout.
// HTMX request: continue to the appropriate router.

app.get(/.*/, (req, res, next) => {

    if (req.get('HX-Request')) {
        return next();
    }

    res.render('index', {
        title: 'SUPPLIX - Construction Supplier Management System',
        where: req.url
    });

});

// =====================================
// 6. SUPPLIER MANAGEMENT ROUTES
// =====================================

const suppliers = require('./routes/suppliers');

suppliers.connection = connection;

app.use('/suppliers', suppliers);

// =====================================
// 7. MATERIAL MANAGEMENT ROUTES
// =====================================

const materials = require('./routes/materials');

materials.connection = connection;

app.use('/materials', materials);

// =====================================
// 8. RFQ MANAGEMENT ROUTES
// =====================================
const rfqs = require('./routes/rfqs');
rfqs.connection = connection;
app.use('/rfqs', rfqs);

// =====================================
// 9. START WEB SERVER
// =====================================

const PORT = 80;

// =====================================
// HTMX ERROR ALERTS
// htmx 4 swaps error responses into the target, which replaced the whole
// form with a line of text. For HTMX requests, show the error message as
// a Bootstrap alert in #toast instead and keep the current page.
// =====================================

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function htmxErrorAlerts(req, res, next) {
    if (!req.get('HX-Request')) return next();

    const originalSend = res.send.bind(res);
    res.send = function (body) {
        if (res.statusCode >= 400 && typeof body === 'string') {
            res.set('HX-Retarget', '#toast');
            res.set('HX-Reswap', 'innerHTML');
            body = `
                <div class="alert alert-danger alert-dismissible fade show" role="alert">
                    <i class="bi bi-exclamation-octagon-fill me-2"></i>${escapeHtml(body)}
                    <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
                </div>`;
        }
        return originalSend(body);
    };
    next();
}

// =====================================
// 9. QUOTATION MANAGEMENT ROUTES
// =====================================

const quotations = require('./routes/quotations');
quotations.connection = connection;
app.use('/quotations', htmxErrorAlerts, quotations);

// =====================================
// 10. PURCHASE ORDER MANAGEMENT ROUTES
// =====================================

const purchaseOrders = require('./routes/purchase_orders');
purchaseOrders.connection = connection;
app.use('/purchase_orders', htmxErrorAlerts, purchaseOrders);
// =====================================
// 11. SUPPLIER MATERIAL MANAGEMENT ROUTES
// =====================================

const supplierMaterials = require('./routes/supplier_materials');
supplierMaterials.connection = connection;
app.use('/supplier_materials', supplierMaterials);

// =====================================
// 12. RFQ SUPPLIER INVITATION ROUTES
// =====================================

const rfqInvitations = require('./routes/rfq_invitations');
rfqInvitations.connection = connection;
app.use('/rfq_invitations', htmxErrorAlerts, rfqInvitations);

// =====================================
// 13. DELIVERY TRACKING ROUTES
// =====================================

const deliveries = require('./routes/deliveries');
deliveries.connection = connection;
app.use('/deliveries', htmxErrorAlerts, deliveries);

app.listen(PORT, () => {
    console.log(`SUPPLIX web server listening on port ${PORT}!`);
});