const {scope}=require('./transactions');
const from='PurchaseOrder po JOIN Quotation q ON q.quotation_id=po.quotation_id JOIN RFQ r ON r.rfq_id=q.rfq_id';
function label(score,count){return !Number(count)?'Not Yet Rated':`${Number(score).toFixed(2)}/5 (${count}) - ${Number(score)>=4?'Preferred':Number(score)>=3?'Acceptable':'Avoid'}`;}
async function annotate(connection,user,rows){
 if(!rows.length)return;
 const [condition,args]=scope(user,'r','q');
 const ids=[...new Set(rows.map(x=>x.supplier_id))];
 const [scores]=await connection.promise().execute(`SELECT q.supplier_id, AVG(sr.overall_rating) score, COUNT(*) total FROM SupplierRating sr JOIN ${from} ON sr.po_id=po.po_id WHERE po.status='fulfilled' AND (${condition}) AND q.supplier_id IN (${ids.map(()=>'?').join(',')}) GROUP BY q.supplier_id`,[...args,...ids]);
 const map=new Map(scores.map(x=>[x.supplier_id,x]));
 for(const row of rows){const x=map.get(row.supplier_id);row.ratingLabel=label(x?.score,x?.total);}
}
module.exports={from,label,annotate};
