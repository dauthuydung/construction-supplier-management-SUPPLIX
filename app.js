const express = require('express');
const db = require('mysql2');
const { engine } = require('express-handlebars');
const session = require('express-session');
const crypto = require('node:crypto');

const {
    requireAuth,
    requireRole,
    exposeUser
} = require('./middleware/auth');
const {
    generateCsrfToken,
    verifyCsrfToken
} = require('./middleware/csrf');
const app = express();

// =====================================
// 1. HANDLEBARS CONFIGURATION
// =====================================

// Bootstrap badge colour for quotation,
// purchase order and delivery statuses

const STATUS_BADGES = {
    pending: 'bg-warning text-dark',
    accepted: 'bg-success',
    rejected: 'bg-danger',
    draft: 'bg-secondary',
    in_progress: 'bg-info text-dark',
    fulfilled: 'bg-primary',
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
        statusBadge: status =>
            STATUS_BADGES[status] || 'bg-secondary'
    }
}));

app.set('view engine', 'hbs');
app.set('views', './views');

// =====================================
// 2. GENERAL MIDDLEWARE
// =====================================

// Read HTML form data

app.use(express.urlencoded({
    extended: true
}));

// =====================================
// 3. STATIC FILES
// =====================================

app.use(express.static('public'));

app.use(express.static(
    'node_modules/htmx.org/dist'
));

app.use(express.static(
    'node_modules/bootstrap/dist/css'
));

app.use(express.static(
    'node_modules/bootstrap/dist/js'
));

app.use(express.static(
    'node_modules/bootstrap-icons/font'
));

// =====================================
// 4. SESSION MANAGEMENT
// =====================================

// Use an environment variable when available.
// Generate a temporary secret for local development.

const sessionSecret =
    process.env.SESSION_SECRET ||
    crypto.randomBytes(32).toString('hex');

app.use(session({

    name: 'supplix.sid',

    secret: sessionSecret,

    resave: false,

    saveUninitialized: false,

    rolling: true,

    cookie: {

        httpOnly: true,

        secure: false,

        sameSite: 'lax',

        maxAge: 15 * 60 * 1000,

        path: '/'

    }

}));

// Make authenticated user information
// available to Handlebars templates.

// ============================================
// AUTHENTICATION AND SECURITY MIDDLEWARE
// ============================================

// Prevent caching of authenticated pages.

app.use((req, res, next) => {

    res.set('Cache-Control', 'no-store');

    next();
});

// Generate CSRF token for the current session.

app.use(generateCsrfToken);

// Validate CSRF token for unsafe HTTP methods.

app.use(verifyCsrfToken);

// Expose authenticated user information.

app.use(exposeUser);

// =====================================
// 5. MYSQL DATABASE CONNECTION
// =====================================

const configs = require('./config');

const connection = db.createConnection(configs.db);

connection.connect((err) => {

    if (err) {

        console.error(
            'Error connecting to database:',
            err
        );

        process.exit(1);
    }

    console.log('Connected to database');

});

// =====================================
// 6. AUTHENTICATION ROUTES
// =====================================

// Login and logout must be registered
// before global authentication protection.

const authRoutes = require('./routes/auth');

authRoutes.connection = connection;

app.use('/', authRoutes);

// =====================================
// 7. GLOBAL AUTHENTICATION PROTECTION
// =====================================

// All subsequent application routes
// require an authenticated user.

app.use(requireAuth);

// Dashboard uses the same ownership predicates as transaction routes.
const { loadDashboardStats } = require('./middleware/dashboard');
app.get('/', async (req, res) => {
    try {
        const stats = await loadDashboardStats(connection, req.session.user);
        const data = { title: 'SUPPLIX - Construction Supplier Management System', stats };
        return res.render(req.get('HX-Request') ? 'dashboard' : 'index', data);
    } catch (err) {
        console.error('Dashboard error:', err);
        return res.status(500).send('Unable to load dashboard.');
    }
});

// =====================================
// 9. PAGE LAYOUT HANDLING
// =====================================

// Normal request:
// Render the main dashboard layout.

// HTMX request:
// Continue to the appropriate router.

app.get(/.*/, (req, res, next) => {

    if (req.get('HX-Request')) {

        return next();

    }

    res.render('index', {

        title:
            'SUPPLIX - Construction Supplier Management System',

        where: req.url

    });

});

// =====================================
// 10. HTMX ERROR ALERTS
// =====================================

// Display HTMX errors as Bootstrap alerts
// without replacing the current form.

function escapeHtml(text) {

    return String(text)

        .replace(/&/g, '&amp;')

        .replace(/</g, '&lt;')

        .replace(/>/g, '&gt;')

        .replace(/"/g, '&quot;');

}

function htmxErrorAlerts(req, res, next) {

    if (!req.get('HX-Request')) {

        return next();

    }

    const originalSend = res.send.bind(res);

    res.send = function (body) {

        if (
            res.statusCode >= 400 &&
            typeof body === 'string'
        ) {

            res.set('HX-Retarget', '#toast');

            res.set('HX-Reswap', 'innerHTML');

            body = `
                <div class="alert alert-danger alert-dismissible fade show"
                     role="alert">

                    <i class="bi bi-exclamation-octagon-fill me-2"></i>

                    ${escapeHtml(body)}

                    <button type="button"
                            class="btn-close"
                            data-bs-dismiss="alert">
                    </button>

                </div>
            `;

        }

        return originalSend(body);

    };

    next();

}

// =====================================
// 11. SUPPLIER MANAGEMENT ROUTES
// =====================================

const suppliers = require('./routes/suppliers');

suppliers.connection = connection;

app.use('/suppliers', suppliers);

// =====================================
// 12. MATERIAL MANAGEMENT ROUTES
// =====================================

const materials = require('./routes/materials');

materials.connection = connection;

app.use('/materials', materials);

// =====================================
// 13. RFQ MANAGEMENT ROUTES
// =====================================

const rfqs = require('./routes/rfqs');

rfqs.connection = connection;

app.use('/rfqs', rfqs);

// =====================================
// 14. QUOTATION MANAGEMENT ROUTES
// =====================================

const quotations = require('./routes/quotations');

quotations.connection = connection;

app.use(
    '/quotations',
    htmxErrorAlerts,
    quotations
);

// =====================================
// 15. PURCHASE ORDER MANAGEMENT ROUTES
// =====================================

const purchaseOrders =
    require('./routes/purchase_orders');

purchaseOrders.connection = connection;

app.use(
    '/purchase_orders',
    htmxErrorAlerts,
    purchaseOrders
);

// =====================================
// 16. SUPPLIER MATERIAL MANAGEMENT ROUTES
// =====================================

const supplierMaterials =
    require('./routes/supplier_materials');

supplierMaterials.connection = connection;

app.use(
    '/supplier_materials',
    supplierMaterials
);

// =====================================
// 17. RFQ SUPPLIER INVITATION ROUTES
// =====================================

const rfqInvitations =
    require('./routes/rfq_invitations');

rfqInvitations.connection = connection;

app.use(
    '/rfq_invitations',
    htmxErrorAlerts,
    rfqInvitations
);

// =====================================
// 18. DELIVERY TRACKING ROUTES
// =====================================

const deliveries = require('./routes/deliveries');

deliveries.connection = connection;

app.use(
    '/deliveries',
    htmxErrorAlerts,
    deliveries
);

// =====================================
// 19. START WEB SERVER
// =====================================

const supplierRatings = require('./routes/supplier_ratings');
supplierRatings.connection = connection;
app.use('/supplier_ratings', htmxErrorAlerts, supplierRatings);

const projects = require('./routes/projects');
projects.connection = connection;
app.use('/projects', htmxErrorAlerts, projects);

const account = require('./routes/account');
account.connection = connection;
app.use('/account', htmxErrorAlerts, account);

const PORT = 80;

app.listen(PORT, () => {

    console.log(
        `SUPPLIX web server listening on port ${PORT}!`
    );

    console.log(
        'Authentication and session middleware enabled.'
    );

});