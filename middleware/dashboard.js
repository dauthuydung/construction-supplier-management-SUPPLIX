const { scope } = require('./transactions');
async function loadDashboardStats(connection, user) {
    if (!['GC','PM','Supplier'].includes(user.role) || (user.role === 'Supplier' && !user.supplier_id)) throw new Error('Invalid dashboard role');
    const [rf, rp] = scope(user, 'r', null);
    const [tx, tp] = scope(user, 'r', 'q');
    const quote = 'Quotation q JOIN RFQ r ON r.rfq_id=q.rfq_id';
    const po = 'PurchaseOrder po JOIN ' + quote.replace('Quotation q', 'Quotation q ON q.quotation_id=po.quotation_id');
    const delivery = 'Delivery d JOIN ' + po.replace('PurchaseOrder po', 'PurchaseOrder po ON po.po_id=d.po_id');
    const own = user.role === 'Supplier';
    const catalog = own ? ' WHERE supplier_id=?' : '';
    const cp = own ? [user.supplier_id] : [];
    const sql = `SELECT
      (SELECT COUNT(*) FROM Supplier${catalog}) AS suppliers,
      (SELECT COUNT(*) FROM Material) AS materials,
      (SELECT COUNT(*) FROM SupplierMaterial${catalog}) AS supplier_materials,
      (SELECT COUNT(*) FROM RFQ r WHERE r.status='open' AND (${rf})) AS open_rfqs,
      (SELECT COUNT(*) FROM ${quote} WHERE q.status='pending' AND (${tx})) AS pending_quotations,
      (SELECT COUNT(*) FROM ${po} WHERE po.status IN ('pending','accepted','in_progress') AND (${tx})) AS active_pos,
      (SELECT COALESCE(SUM(poi.agreed_unit_price*poi.quantity),0) FROM PO_Item poi JOIN ${po.replace('PurchaseOrder po','PurchaseOrder po ON po.po_id=poi.po_id')} WHERE po.status<>'rejected' AND (${tx})) AS po_value,
      (SELECT COUNT(*) FROM ${delivery} WHERE d.status<>'delivered' AND (${tx})) AS open_deliveries`;
    const [rows] = await connection.promise().execute(sql, [...cp,...cp,...rp,...tp,...tp,...tp,...tp]);
    const stats = rows[0];
    stats.po_value = Number(stats.po_value).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
    stats.open_deliveries_label = stats.open_deliveries + (Number(stats.open_deliveries)===1 ? ' delivery' : ' deliveries');
    const [alerts] = await connection.promise().execute(`SELECT d.delivery_id,d.po_id,d.status,d.delay_reason,DATE_FORMAT(d.estimated_date,'%Y-%m-%d') AS estimated_date,s.company_name,d.status='delayed' AS is_delayed FROM ${delivery} JOIN Supplier s ON s.supplier_id=q.supplier_id WHERE (${tx}) AND (d.status='delayed' OR (d.status<>'delivered' AND d.estimated_date<CURDATE())) ORDER BY d.estimated_date,d.delivery_id LIMIT 5`,tp);
    stats.deliveryAlerts = alerts;
    return stats;
}
module.exports = { loadDashboardStats };
