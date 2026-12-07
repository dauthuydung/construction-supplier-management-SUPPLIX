// =====================================
// AUTHENTICATION AND AUTHORIZATION
// =====================================

// Check whether the user is authenticated
function requireAuth(req, res, next) {

    if (!req.session || !req.session.user) {

        // Handle HTMX requests
        if (req.get('HX-Request')) {
            return res
                .set('HX-Redirect', '/login')
                .status(401)
                .send('Please log in to continue.');
        }

        return res.redirect('/login');
    }

    next();
}

// Check whether the user has an allowed role
function requireRole(...allowedRoles) {

    return function (req, res, next) {

        if (!req.session || !req.session.user) {
            return requireAuth(req, res, next);
        }

        const userRole = req.session.user.role;

        if (!allowedRoles.includes(userRole)) {

            return res.status(403).send(
                'Access denied. You do not have permission to perform this action.'
            );
        }

        next();
    };
}

// Make authenticated user information available
// to Handlebars templates
function exposeUser(req, res, next) {

    const user = req.session?.user || null;

    res.locals.currentUser = user;
    res.locals.isAuthenticated = Boolean(user);

    res.locals.isGC = user?.role === 'GC';
    res.locals.isSupplier = user?.role === 'Supplier';
    res.locals.isPM = user?.role === 'PM';

    next();
}

// Export middleware functions
module.exports = {
    requireAuth,
    requireRole,
    exposeUser
};