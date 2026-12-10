const express=require('express');
const crypto=require('node:crypto');
const {requireRole}=require('../middleware/auth');
const {scope}=require('../middleware/transactions');
const {from,annotate}=require('../middleware/ratings');
const router=express.Router();
router.use(requireRole('GC','Supplier','PM'));
const fields=['quality_rating','price_rating','delivery_rating','communication_rating'];
const gc=requireRole('GC');
async function rows(req,id){
 const u=req.session.user; const [condition,args]=scope(u,'r','q');
 const [data]=await router.connection.promise().execute(`SELECT po.po_id,q.supplier_id,s.company_name,r.project_id,sr.rating_id,sr.quality_rating,sr.price_rating,sr.delivery_rating,sr.communication_rating,sr.overall_rating,sr.comments FROM ${from} JOIN Supplier s ON s.supplier_id=q.supplier_id LEFT JOIN SupplierRating sr ON sr.po_id=po.po_id WHERE po.status='fulfilled' AND (${condition}) ${u.role==='GC'?'':'AND sr.rating_id IS NOT NULL'} ${id?'AND po.po_id=?':''} ORDER BY po.created_at DESC`,[...args,...(id?[id]:[])]);
 return data;
}
router.get('/',async(req,res)=>{const data=await rows(req);await annotate(router.connection,req.session.user,data);res.render('supplier_ratings/index',{rows:data});});
router.get('/edit/:id',gc,async(req,res)=>{const [row]=await rows(req,req.params.id);if(!row)return res.status(404).send('Eligible order not found.');res.render('supplier_ratings/edit',{row});});
router.post('/edit/:id',gc,async(req,res)=>{
 const values=fields.map(f=>req.body[f]);
 if(values.some(v=>typeof v!=='string'||! /^[1-5]$/.test(v)))return res.status(400).send('All ratings must be integers from 1 to 5.');
 const comments=req.body.comments??'';if(typeof comments!=='string'||comments.length>2000)return res.status(400).send('Comments must be at most 2000 characters.');
 const [condition,args]=scope(req.session.user,'r','q');
 const [result]=await router.connection.promise().execute(`INSERT INTO SupplierRating (rating_id,po_id,quality_rating,price_rating,delivery_rating,communication_rating,comments) SELECT ?,po.po_id,?,?,?,?,? FROM ${from} WHERE po.po_id=? AND po.status='fulfilled' AND (${condition}) ON DUPLICATE KEY UPDATE quality_rating=?,price_rating=?,delivery_rating=?,communication_rating=?,comments=?`,['SR_'+crypto.randomBytes(8).toString('hex'),...values,comments,req.params.id,...args,...values,comments]);
 if(!result.affectedRows && !(await rows(req,req.params.id)).length)return res.status(404).send('Eligible order not found.');
 if(req.get('HX-Request'))return res.set('HX-Redirect','/supplier_ratings/').send('');return res.redirect('/supplier_ratings/');
});
module.exports=router;
