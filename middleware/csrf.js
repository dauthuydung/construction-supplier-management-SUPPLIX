const crypto = require('node:crypto');

// ============================================
// 1. GENERATE AND EXPOSE CSRF TOKEN
// ============================================

function generateCsrfToken(req, res, next) {

    if (!req.session) {

        return res.status(500).send(
            'Session is unavailable.'
        );
    }

    if (!req.session.csrfToken) {

        req.session.csrfToken = crypto
            .randomBytes(32)
            .toString('hex');
    }

    res.locals.csrfToken = req.session.csrfToken;

    next();
}

// ============================================
// 2. VALIDATE CSRF TOKEN
// ============================================

function verifyCsrfToken(req, res, next) {

    const safeMethods = [
        'GET',
        'HEAD',
        'OPTIONS'
    ];

    if (safeMethods.includes(req.method)) {

        return next();
    }

    const expectedToken =
        req.session?.csrfToken;

    const submittedToken =
        req.get('X-CSRF-Token') ||
        req.body?._csrf;

    if (
        typeof expectedToken !== 'string' ||
        typeof submittedToken !== 'string'
    ) {

        return res.status(403).send(
            'Invalid or missing CSRF token.'
        );
    }

    const expectedBuffer = Buffer.from(
        expectedToken,
        'utf8'
    );

    const submittedBuffer = Buffer.from(
        submittedToken,
        'utf8'
    );

    if (
        expectedBuffer.length !== submittedBuffer.length ||
        !crypto.timingSafeEqual(
            expectedBuffer,
            submittedBuffer
        )
    ) {

        return res.status(403).send(
            'Invalid CSRF token. Please refresh the page.'
        );
    }

    next();
}

// ============================================
// 3. EXPORT MIDDLEWARE
// ============================================

module.exports = {
    generateCsrfToken,
    verifyCsrfToken
};