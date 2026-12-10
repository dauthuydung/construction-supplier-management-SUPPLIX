const express = require('express');
const bcrypt = require('bcryptjs');

const router = express.Router();

// =====================================
// 1. DISPLAY LOGIN PAGE
// =====================================

router.get('/login', (req, res) => {

    if (req.session?.user) {
        return res.redirect('/');
    }

    res.render('auth/login', {
        title: 'Login - SUPPLIX',
        layout: false
    });
});

// =====================================
// 2. PROCESS LOGIN
// =====================================

router.post('/login', async (req, res) => {

    const email = typeof req.body.email === 'string'
        ? req.body.email.trim()
        : '';

    const password = typeof req.body.password === 'string'
        ? req.body.password
        : '';

    function loginError(message, status = 401) {

        return res.status(status).render('auth/login', {
            title: 'Login - SUPPLIX',
            layout: false,
            error: message,
            email
        });
    }

    // Validate input

    if (!email || !password) {
        return loginError(
            'Please enter your email and password.',
            400
        );
    }

    if (
        email.length > 200 ||
        Buffer.byteLength(password, 'utf8') > 72
    ) {
        return loginError('Invalid email or password.');
    }

    try {

        // Find user by email

        const [users] = await router.connection
            .promise()
            .execute(
                `
                SELECT
                    user_id,
                    name,
                    email,
                    password_hash,
                    role
                FROM User
                WHERE email = ?
                LIMIT 1
                `,
                [email]
            );

        const user = users[0];

        // Use a dummy bcrypt hash when the account
        // does not exist or uses an unsupported format

        const dummyHash =
            '$2b$12$' +
            'LQv3c1yqBWVHxkd0LHAkCOYz6TtxeG7cFjvF8vBZGm4nR4JwGqD7K';

        const supportedHash = Boolean(
            user &&
            /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/
                .test(user.password_hash)
        );

        const validPassword = await bcrypt.compare(
            password,
            supportedHash ? user.password_hash : dummyHash
        );

        if (!user || !supportedHash || !validPassword) {
            return loginError('Invalid email or password.');
        }

        // Validate user role

        const allowedRoles = ['GC', 'Supplier', 'PM'];

        if (!allowedRoles.includes(user.role)) {
            return loginError(
                'Your account does not have a valid role.',
                403
            );
        }

        // =====================================
        // 3. FIND LINKED SUPPLIER ACCOUNT
        // =====================================

        let supplierId = null;

        if (user.role === 'Supplier') {

            const [suppliers] = await router.connection
                .promise()
                .execute(
                    `
                    SELECT supplier_id
                    FROM Supplier
                    WHERE user_id = ?
                    LIMIT 1
                    `,
                    [user.user_id]
                );

            if (suppliers.length === 0) {

                return loginError(
                    'Your account is not linked to a supplier.',
                    403
                );
            }

            supplierId = suppliers[0].supplier_id;
        }

        // =====================================
        // 4. CREATE AUTHENTICATED SESSION
        // =====================================

        // Regenerate session ID to prevent
        // session fixation attacks

        req.session.regenerate((err) => {

            if (err) {

                console.error('Session error:', err);

                return loginError(
                    'Unable to create a login session.',
                    500
                );
            }

            req.session.user = {
                user_id: user.user_id,
                name: user.name,
                email: user.email,
                role: user.role,
                supplier_id: supplierId
            };

            req.session.save((saveErr) => {

                if (saveErr) {

                    console.error('Session save error:', saveErr);

                    return loginError(
                        'Unable to save your login session.',
                        500
                    );
                }

                return res.redirect('/');
            });
        });

    } catch (err) {

        console.error('Login error:', err);

        return loginError(
            'Unable to log in. Please try again later.',
            500
        );
    }
});

// =====================================
// 5. LOGOUT
// =====================================

router.post('/logout', (req, res) => {

    if (!req.session) {
        return res.redirect('/login');
    }

    req.session.destroy((err) => {

        if (err) {

            console.error('Logout error:', err);

            return res.status(500).send(
                'Unable to log out. Please try again.'
            );
        }

        res.clearCookie('supplix.sid', {
            path: '/'
        });

        if (req.get('HX-Request')) {

            return res
                .set('HX-Redirect', '/login')
                .status(200)
                .send('');
        }

        return res.redirect('/login');
    });
});

// Public registration (CSRF is enforced by app.js).
const crypto = require('node:crypto');
router.get('/register', (req, res) => {
    if (req.session?.user) return res.redirect('/');
    res.render('auth/register', {layout: false});
});
router.post('/register', async (req, res) => {
    if (req.session?.user) return res.redirect('/');
    const read = key => typeof req.body[key] === 'string' ? req.body[key].trim() : '';
    const name = read('name'), email = read('email').toLowerCase(), phone = read('phone');
    const role = read('role'), company = read('company'), location = read('location'), description = read('description');
    const password = req.body.password, confirm = req.body.confirm_password;
    const form = {name,email,phone,company,location,description,gc:role==='GC',supplier:role==='Supplier',pm:role==='PM'};
    const fail = (error,status=400) => res.status(status).render('auth/register',{layout:false,error,...form});
    if (!name || name.length>100 || email.length>200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.length>100) return fail('Enter valid name, email and phone details.');
    if (!['GC','Supplier','PM'].includes(role)) return fail('Select a valid account type.');
    if (typeof password !== 'string' || password.length<8 || Buffer.byteLength(password,'utf8')>72 || password!==confirm) return fail('Passwords must match and contain at least 8 characters and at most 72 bytes.');
    if (role==='Supplier' && (!company || company.length>200 || location.length>500 || description.length>2000)) return fail('Enter valid company information.');
    // A dedicated connection isolates this transaction from other requests.
    let conn;
    try {
        const hash = await bcrypt.hash(password,12);
        conn = await require('mysql2/promise').createConnection(require('../config').db);
        await conn.beginTransaction();
        const id = 'U_'+crypto.randomBytes(9).toString('hex');
        await conn.execute('INSERT INTO User (user_id,name,email,password_hash,role,phone) VALUES (?,?,?,?,?,?)',[id,name,email,hash,role,phone||null]);
        if (role==='Supplier') {
            await conn.execute('INSERT INTO Supplier (supplier_id,user_id,company_name,description,location,phone,email,is_verified) VALUES (?,?,?,?,?,?,?,0)',['S_'+crypto.randomBytes(9).toString('hex'),id,company,description||null,location||null,phone||null,email]);
        }
        await conn.commit();
        return res.redirect('/login?registered=1');
    } catch (err) {
        if (conn) await conn.rollback().catch(()=>{});
        if (err.code==='ER_DUP_ENTRY') return fail('Email or account identifier already exists.',409);
        console.error('Registration error:',err.code || err.name);
        return fail('Unable to register. Please try again later.',500);
    } finally {
        if (conn) await conn.end().catch(()=>{});
    }
});
module.exports = router;