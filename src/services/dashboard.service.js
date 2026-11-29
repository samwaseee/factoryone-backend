const { pool } = require('../db/pool');

async function summary(actor, asOf = new Date()) {
  const salesScope = actor.role === 'sales_officer' ? actor.id : null;
  const includeSales = ['admin', 'manager', 'sales_officer'].includes(actor.role);
  const includeWarehouse = ['admin', 'manager', 'warehouse_officer'].includes(actor.role);
  const queries = [];

  if (includeSales) {
    queries.push(pool.query(
      `WITH bounds AS (
         SELECT date_trunc('day', $2::timestamptz AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka' AS day_start,
                date_trunc('month', $2::timestamptz AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka' AS month_start
       ), sales AS (
         SELECT COUNT(*) FILTER (WHERE o.confirmed_at >= b.day_start AND o.confirmed_at < b.day_start + INTERVAL '1 day')::int AS today_orders,
                COUNT(*) FILTER (WHERE o.confirmed_at >= b.month_start AND o.confirmed_at < b.month_start + INTERVAL '1 month')::int AS month_orders,
                COALESCE(SUM(o.total_amount) FILTER (WHERE o.confirmed_at >= b.day_start AND o.confirmed_at < b.day_start + INTERVAL '1 day'), 0)::numeric(14,2)::text AS today_total,
                COALESCE(SUM(o.total_amount) FILTER (WHERE o.confirmed_at >= b.month_start AND o.confirmed_at < b.month_start + INTERVAL '1 month'), 0)::numeric(14,2)::text AS month_total
         FROM sales_orders o CROSS JOIN bounds b
         WHERE o.status = 'confirmed' AND ($1::int IS NULL OR o.created_by = $1)
       ), collections AS (
         SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.received_at >= b.day_start AND p.received_at < b.day_start + INTERVAL '1 day'), 0)::numeric(14,2)::text AS today_total,
                COALESCE(SUM(p.amount) FILTER (WHERE p.received_at >= b.month_start AND p.received_at < b.month_start + INTERVAL '1 month'), 0)::numeric(14,2)::text AS month_total
         FROM payments p JOIN sales_orders o ON o.id = p.order_id CROSS JOIN bounds b
         WHERE o.status = 'confirmed' AND ($1::int IS NULL OR o.created_by = $1)
       )
       SELECT row_to_json(sales) AS sales, row_to_json(collections) AS collections
       FROM sales CROSS JOIN collections`, [salesScope, asOf],
    ));
    queries.push(pool.query(
      `WITH balances AS (
         SELECT o.customer_id, o.total_amount - COALESCE(SUM(p.amount), 0) AS outstanding
         FROM sales_orders o LEFT JOIN payments p ON p.order_id = o.id
         WHERE o.status = 'confirmed' AND ($1::int IS NULL OR o.created_by = $1)
         GROUP BY o.id, o.customer_id, o.total_amount
         HAVING o.total_amount - COALESCE(SUM(p.amount), 0) > 0
       )
       SELECT COALESCE(SUM(outstanding), 0)::numeric(14,2)::text AS total_outstanding,
              COUNT(DISTINCT customer_id)::int AS customers_with_dues
       FROM balances`, [salesScope],
    ));
  }

  if (includeWarehouse) {
    queries.push(pool.query(
      `WITH low_stock AS (
         SELECT ws.warehouse_id, w.name AS warehouse_name, ws.product_id, p.sku, p.name AS product_name,
                ws.quantity, p.reorder_level, p.unit,
                ws.quantity / NULLIF(p.reorder_level, 0) AS ratio
         FROM warehouse_stock ws
         JOIN warehouses w ON w.id = ws.warehouse_id AND w.is_active = TRUE
         JOIN products p ON p.id = ws.product_id AND p.is_active = TRUE
         WHERE p.reorder_level > 0 AND ws.quantity <= p.reorder_level
       ), ranked AS (
         SELECT *, ROW_NUMBER() OVER (ORDER BY ratio, warehouse_id, product_id) AS position FROM low_stock
       )
       SELECT (SELECT COUNT(*)::int FROM low_stock) AS low_stock_count,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'warehouse_id', warehouse_id, 'warehouse_name', warehouse_name,
                  'product_id', product_id, 'sku', sku, 'product_name', product_name,
                  'quantity', quantity::numeric(14,3)::text,
                  'reorder_level', reorder_level::numeric(14,3)::text, 'unit', unit
                ) ORDER BY ratio, warehouse_id, product_id)
                FROM ranked WHERE position <= 10
              ), '[]'::json) AS low_stock_items`,
    ));
    queries.push(pool.query("SELECT COUNT(*)::int AS pending_count FROM stock_transfers WHERE status = 'pending'"));
  }

  const results = await Promise.all(queries);
  let index = 0;
  const sales = includeSales ? results[index++].rows[0] : null;
  const receivables = includeSales ? results[index++].rows[0] : null;
  const inventory = includeWarehouse ? results[index++].rows[0] : null;
  const transfers = includeWarehouse ? results[index].rows[0] : null;

  return {
    as_of: asOf.toISOString(),
    sales: sales?.sales ?? null,
    collections: sales?.collections ?? null,
    receivables,
    inventory,
    transfers,
  };
}

module.exports = { summary };
