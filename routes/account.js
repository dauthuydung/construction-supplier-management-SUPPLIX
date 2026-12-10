const express = require('express');
const bcrypt = require('bcryptjs');
const { requireRole } = require('../middleware/auth');
const router = express.Router();
router.use(requireRole('GC', 'Supplier', 'PM'));
const read = (req, key) => typeof req.body[key] === 'string' ? req.body[key].trim() : '';
const redirect = (req, res, path) => req.get('HX-Request') ? res.set('HX-Redirect', path).send('') : res.redirect(path);
router.get('/', async (req, res) => {
    const [rows] = await router.connection.promise().execute(
        'SELECT u.user_id,u.name,u.email,u.role,u.phone,s.company_name,s.location,s.description,s.is_verified FROM User u LEFT JOIN Supplier s ON s.user_id=u.user_id WHERE u.user_id=?', [req.session.user.user_id]);
    if (!rows.length) return res.status(404).send('Account not found.');
    res.render('account/profile', {row: rows[0], saved: req.query.saved === '1'});
});
router.post('/profile', async (req, res) => {
    const name = read(req,'name'), phone = read(req,'phone');
    const company = read(req,'company_name'), location = read(req,'location'), description = read(req,'description');
    const user = req.session.user;
    if (!name || name.length > 100 || phone.length > 100) return res.status(400).send('Enter a valid name and phone number.');
    if (user.role === 'Supplier' && (!company || company.length > 200 || location.length > 500 || description.length > 2000)) return res.status(400).send('Enter valid company information.');
    let conn;
    try {
        conn = await require('mysql2/promise').createConnection(require('../config').db);
        await conn.beginTransaction();
        const [rows] = await conn.execute('SELECT user_id FROM User WHERE user_id=? FOR UPDATE',[user.user_id]);
        if (!rows.length) { await conn.rollback(); return res.status(404).send('Account not found.'); }
        await conn.execute('UPDATE User SET name=?,phone=? WHERE user_id=?',[name,phone||null,user.user_id]);
        if (user.role === 'Supplier') {
            const [suppliers] = await conn.execute('SELECT supplier_id FROM Supplier WHERE user_id=? FOR UPDATE',[user.user_id]);
            if (!suppliers.length) { await conn.rollback(); return res.status(404).send('Supplier profile not found.'); }
            await conn.execute('UPDATE Supplier SET company_name=?,location=?,description=?,phone=? WHERE user_id=?',[company,location||null,description||null,phone||null,user.user_id]);
        }
        await conn.commit();
        req.session.user.name = name;
        return redirect(req,res,'/account/?saved=1');
    } catch (err) {
        if (conn) await conn.rollback().catch(()=>{});
        console.error('Profile update error:',err.code || err.name);
        return res.status(500).send('Unable to update profile.');
    } finally { if (conn) await conn.end().catch(()=>{}); }
});
router.get('/password', (req,res) => res.render('account/password'));
router.post('/password', async (req,res) => {
    const {current_password, new_password, confirm_password} = req.body;
    if (typeof current_password !== 'string' || !current_password || Buffer.byteLength(current_password,'utf8') > 72 || typeof new_password !== 'string' || new_password.length < 8 || Buffer.byteLength(new_password,'utf8') > 72 || new_password !== confirm_password || new_password === current_password) return res.status(400).send('Enter a different new password of at least 8 characters and at most 72 bytes, and confirm it.');
    const id = req.session.user.user_id;
    const db = router.connection.promise();
    const [rows] = await db.execute('SELECT password_hash FROM User WHERE user_id=?',[id]);
    if (!rows.length || !await bcrypt.compare(current_password,rows[0].password_hash)) return res.status(403).send('Current password is incorrect.');
    const hash = await bcrypt.hash(new_password,12);
    const [result] = await db.execute('UPDATE User SET password_hash=? WHERE user_id=? AND BINARY password_hash=?',[hash,id,rows[0].password_hash]);
    if (!result.affectedRows) return res.status(409).send('Password changed concurrently. Please sign in again.');
    req.session.destroy(err => {
        if (err) return res.status(500).send('Password changed. Please sign out and sign in again.');
        res.clearCookie('supplix.sid',{path:'/'});
        return redirect(req,res,'/login');
    });
});
module.exports = router;
