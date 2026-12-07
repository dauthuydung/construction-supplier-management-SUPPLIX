const { requireAuth } = require('./auth');
function scope(user, alias='r', supplier=null) {
 if(user.role==='GC') return [`EXISTS (SELECT 1 FROM Project px WHERE px.project_id=${alias}.project_id AND px.owner_user_id=?)`,[user.user_id]];
 if(user.role==='PM') return [`EXISTS (SELECT 1 FROM ProjectMember pm WHERE pm.project_id=${alias}.project_id AND pm.user_id=?)`,[user.user_id]];
 if(user.role==='Supplier' && user.supplier_id) return supplier ? [`${supplier}.supplier_id=?`,[user.supplier_id]] : [`${alias}.status<>'draft' AND EXISTS (SELECT 1 FROM RFQ_Supplier rsx WHERE rsx.rfq_id=${alias}.rfq_id AND rsx.supplier_id=?)`,[user.supplier_id]];
 return ['1=0',[]];
}
const sources={rfq:['RFQ r','r.rfq_id',null],quote:['Quotation q JOIN RFQ r ON r.rfq_id=q.rfq_id','q.quotation_id','q'],po:['PurchaseOrder po JOIN Quotation q ON q.quotation_id=po.quotation_id JOIN RFQ r ON r.rfq_id=q.rfq_id','po.po_id','q'],delivery:['Delivery d JOIN PurchaseOrder po ON po.po_id=d.po_id JOIN Quotation q ON q.quotation_id=po.quotation_id JOIN RFQ r ON r.rfq_id=q.rfq_id','d.delivery_id','q']};
async function exists(connection,user,type,id){
 const [from,key,supplier]=sources[type]; const [condition,args]=scope(user,'r',supplier);
 const [rows]=await connection.promise().execute(`SELECT 1 FROM ${from} WHERE ${key}=? AND (${condition}) LIMIT 1`,[id,...args]); return rows.length>0;
}
function guard(router,module){return async function(req,res,next){
 const u=req.session?.user; if(!u)return requireAuth(req,res,next);
 const role=u.role, method=req.method, path=req.path.replace(/\/$/,'')||'/';
 const parts=path.split('/').slice(1); const [action,id,third]=parts;
 const deny=()=>res.status(403).send('Access denied.'); const missing=()=>res.status(404).send('Record not found.');
 const check=(type,key)=>exists(router.connection,u,type,key);
 try {
 if(!['GC','PM','Supplier'].includes(role)||role==='Supplier'&&!u.supplier_id)return deny();
 if(module==='rfq_invitations'){
  const rfq=action; if(!rfq||!await check('rfq',rfq))return missing();
  if(method==='GET'&&parts.length===1)return next();
  if(role==='GC'&&((method==='GET'&&id==='search'&&parts.length===2)||(method==='POST'&&id==='invite'&&parts.length===2)||(method==='DELETE'&&parts.length===2))){
   const [rows]=await router.connection.promise().execute('SELECT status FROM RFQ WHERE rfq_id=?',[rfq]); if(rows[0]?.status!=='draft')return deny(); return next();
  }
  if(role==='Supplier'&&method==='POST'&&third==='decline'&&parts.length===3&&id===u.supplier_id)return next(); return deny();
 }
 if(method==='GET'&&path==='/')return next();
 const type={rfqs:'rfq',quotations:'quote',purchase_orders:'po',deliveries:'delivery'}[module];
 const writer={rfqs:'GC',quotations:'Supplier',purchase_orders:'GC',deliveries:'Supplier'}[module];
 if(action==='add'&&parts.length===1&&['GET','POST'].includes(method)){
  if(role!==writer)return deny();
  if(method==='POST'){
   if(module==='rfqs'){const [rows]=await router.connection.promise().execute('SELECT 1 FROM Project WHERE project_id=? AND owner_user_id=?',[String(req.body.project_id||''),u.user_id]);if(!rows.length)return missing();req.body.created_by=u.user_id;}
   if(module==='quotations'){if(String(req.body.supplier_id)!==u.supplier_id||!await check('rfq',String(req.body.rfq_id||'')))return deny();const [rows]=await router.connection.promise().execute("SELECT 1 FROM RFQ_Supplier WHERE rfq_id=? AND supplier_id=? AND status='invited'",[req.body.rfq_id,u.supplier_id]);if(!rows.length)return deny();const ids=[req.body['rfq_item_id[]']??req.body.rfq_item_id].flat();for(const item of ids){const [r]=await router.connection.promise().execute('SELECT 1 FROM RFQ_Item WHERE rfq_item_id=? AND rfq_id=?',[String(item||''),req.body.rfq_id]);if(!r.length)return deny();}}
   if(module==='purchase_orders'&&!await check('quote',String(req.body.quotation_id||'')))return missing();
   if(module==='deliveries'&&!await check('po',String(req.body.po_id||'')))return missing();
  } return next();
 }
 if(parts.length!==2||!id)return deny();
 if(module==='quotations'&&action==='compare'&&method==='GET'){if(role==='Supplier')return deny();return await check('rfq',id)?next():missing();}
 if(method==='GET'&&((module==='rfqs'&&action==='detail')||(['quotations','purchase_orders'].includes(module)&&action==='view')))return await check(type,id)?next():missing();
 if(module==='quotations'&&action==='accept'&&method==='POST'){if(role!=='GC')return deny();return await check(type,id)?next():missing();}
 if(!((action==='edit'&&['GET','POST'].includes(method))||(action==='delete'&&method==='DELETE')||(module==='rfqs'&&action==='send'&&method==='POST')))return deny();
 if(role!==writer&&!(module==='purchase_orders'&&action==='edit'&&role==='Supplier'))return deny();
 if(!await check(type,id))return missing();
 if(module==='rfqs'&&action==='edit'&&method==='POST'){const [rows]=await router.connection.promise().execute('SELECT project_id,created_by FROM RFQ WHERE rfq_id=?',[id]);req.body.project_id=rows[0].project_id;req.body.created_by=rows[0].created_by;}
 if(module==='purchase_orders'&&action==='edit'){const [rows]=await router.connection.promise().execute('SELECT status FROM PurchaseOrder WHERE po_id=?',[id]);const allowed=role==='GC'?['draft']:['pending'];if(!allowed.includes(rows[0]?.status))return deny();if(method==='POST'&&!(role==='GC'?['draft','pending']:['pending','accepted','rejected']).includes(req.body.status))return deny();}
 return next();
 }catch(e){console.error('Transaction authorization:',e);return res.status(500).send('Unable to verify access.');}
};}
module.exports={scope,guard};
