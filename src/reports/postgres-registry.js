'use strict';

const permissions=require('../actions/permissions');
const currency=require('../domain/currency');
const supplierCostScale=`CASE v.currency ${[...new Set([...Intl.supportedValuesOf('currency'),'CLF','UYW'])]
  .filter(code=>currency.exponent(code)!==2).map(code=>`WHEN '${code}' THEN ${10**currency.exponent(code)}`).join(' ')} ELSE 100 END`;
// Apply workspace, posted-state and profit-account scope before aggregation.
// Re-aggregating the general daily view first processes asset/equity history
// that cannot contribute to a profit report.
const profitActivityProjection={aggregates:['sum'],filterFields:['posting_date','currency'],groupFields:['posting_date','currency'],fields:['posting_date','currency','revenue_minor','cogs_minor','expenses_minor','stock_count_minor','net_profit_minor'],source:`WITH profit_accounts AS MATERIALIZED (
 SELECT id,workspace_id,account_type,subtype FROM accounting_accounts WHERE workspace_id=$1 AND account_type IN('INCOME','COGS','EXPENSE')
 ) SELECT e.posting_date,l.currency,
 sum(CASE WHEN a.account_type='INCOME' THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS revenue_minor,
 sum(CASE WHEN a.account_type='COGS' THEN l.debit_minor-l.credit_minor ELSE 0 END)::bigint AS cogs_minor,
 sum(CASE WHEN a.account_type='EXPENSE' AND a.subtype IS DISTINCT FROM 'INVENTORY_ADJUSTMENTS' THEN l.debit_minor-l.credit_minor ELSE 0 END)::bigint AS expenses_minor,
 sum(CASE WHEN a.subtype='INVENTORY_ADJUSTMENTS' THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS stock_count_minor,
 sum(l.credit_minor-l.debit_minor)::bigint AS net_profit_minor
 FROM profit_accounts a
 -- Resolve the relevant account identities before their indexed line lookup.
 -- Opening asset/equity lines never enter this report's input population.
 CROSS JOIN LATERAL (SELECT l.* FROM accounting_journal_lines l
  WHERE l.workspace_id=$1 AND l.account_id=a.id /*profit-account-scope*/ OFFSET 0) l
 JOIN accounting_journal_entries e ON e.workspace_id=l.workspace_id AND e.id=l.entry_id
 WHERE e.workspace_id=$1 AND e.status='POSTED' GROUP BY e.posting_date,l.currency`};
// The same totals read the other way round: each posted entry in the period,
// then its profit lines by the entry key. Chosen per request only when the
// period holds few entries (postgres-profit-scope.byEntry): a quiet month on a
// business with a large history drops from 0.4 s to 0.03 s, while a period full
// of opening entries keeps the account-first read above.
const profitActivityByEntry={...profitActivityProjection,source:profitActivityProjection.source
  .replace(/ FROM profit_accounts a\n[\s\S]*?JOIN accounting_journal_entries e ON e\.workspace_id=l\.workspace_id AND e\.id=l\.entry_id\n/,
    ` FROM accounting_journal_entries e
 CROSS JOIN LATERAL (SELECT l.* FROM accounting_journal_lines l
  WHERE l.workspace_id=$1 AND l.entry_id=e.id /*profit-account-scope*/ OFFSET 0) l
 JOIN profit_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id
`)};
if(profitActivityByEntry.source===profitActivityProjection.source)throw new Error('The entry-first profit read could not be derived.');

// A dataset is a reviewed projection of canonical PostgreSQL records. The
// builder never accepts SQL, table names, expressions, or joins from a user or
// model. Adding a field here is a deliberate product/permission decision.
const datasets=Object.freeze({
  profit_activity:{aggregateProjection:profitActivityProjection,entryProjection:profitActivityByEntry,label:'Recorded sales, product cost and operating expenses',permission:permissions.VIEW_ACCOUNTING,commercialCapability:'accounting.reports',source:`SELECT e.id AS record_id,e.posting_date,l.currency,SUM(CASE WHEN a.account_type='INCOME' THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS revenue_minor,SUM(CASE WHEN a.account_type='COGS' THEN l.debit_minor-l.credit_minor ELSE 0 END)::bigint AS cogs_minor,SUM(CASE WHEN a.account_type='EXPENSE' AND a.subtype IS DISTINCT FROM 'INVENTORY_ADJUSTMENTS' THEN l.debit_minor-l.credit_minor ELSE 0 END)::bigint AS expenses_minor,SUM(CASE WHEN a.subtype='INVENTORY_ADJUSTMENTS' THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS stock_count_minor,SUM(CASE WHEN a.account_type='INCOME' THEN l.credit_minor-l.debit_minor WHEN a.account_type IN ('COGS','EXPENSE') THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS net_profit_minor FROM accounting_journal_entries e JOIN accounting_journal_lines l ON l.entry_id=e.id AND l.workspace_id=e.workspace_id JOIN accounting_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id WHERE e.workspace_id=$1 AND e.status='POSTED' /*profit-account-scope*/ AND a.account_type IN ('INCOME','COGS','EXPENSE') GROUP BY e.id,e.posting_date,l.currency`,recordHref:r=>'/accounting/entries/'+r.record_id,fields:{posting_date:'date',currency:'text',revenue_minor:'money_minor',cogs_minor:'money_minor',expenses_minor:'money_minor',stock_count_minor:'money_minor',net_profit_minor:'money_minor'}},
  tax_activity:{label:'Recorded sales tax collected and recoverable',permission:permissions.VIEW_ACCOUNTING,commercialCapability:'accounting.reports',source:`SELECT e.id AS record_id,e.posting_date,l.currency,a.name AS tax_account,COALESCE(c.name,s.name,'') AS counterparty,(l.credit_minor-l.debit_minor)::bigint AS net_tax_minor FROM accounting_journal_entries e JOIN accounting_journal_lines l ON l.entry_id=e.id AND l.workspace_id=e.workspace_id JOIN accounting_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id LEFT JOIN customers c ON c.id=l.customer_id AND c.workspace_id=l.workspace_id LEFT JOIN suppliers s ON s.id=l.supplier_id AND s.workspace_id=l.workspace_id WHERE e.workspace_id=$1 AND e.status='POSTED' /*ledger-account-scope*/ AND a.subtype='TAX'`,recordHref:r=>'/accounting/entries/'+r.record_id,fields:{posting_date:'date',currency:'text',tax_account:'text',counterparty:'text',net_tax_minor:'money_minor'}},
  expenses:{label:'Recorded operating expenses',permission:permissions.VIEW_ACCOUNTING,commercialCapability:'accounting.reports',
    source:`SELECT e.id AS record_id,e.posting_date,a.name AS category,e.description,l.currency,
      (l.debit_minor-l.credit_minor)::bigint AS amount_minor,
      COALESCE(c.name,s.name,'') AS counterparty
      FROM accounting_journal_entries e
      JOIN accounting_journal_lines l ON l.entry_id=e.id AND l.workspace_id=e.workspace_id
      JOIN accounting_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id
      LEFT JOIN customers c ON c.id=l.customer_id AND c.workspace_id=l.workspace_id
      LEFT JOIN suppliers s ON s.id=l.supplier_id AND s.workspace_id=l.workspace_id
      WHERE e.workspace_id=$1 AND e.status='POSTED' /*ledger-account-scope*/ AND a.account_type='EXPENSE'`,
    recordHref:r=>'/accounting/entries/'+r.record_id,
    fields:{posting_date:'date',category:'text',description:'text',counterparty:'text',currency:'text',amount_minor:'money_minor'}},
  catalogue:{label:'Product and SKU catalogue, including inactive records and current saved selling prices',permission:permissions.VIEW,
    // Counts retain the exact catalogue population without looking up every
    // SKU's latest price. Price/currency filters still use the full source.
    aggregateProjections:[{aggregates:['count','count_distinct'],fields:['product','sku','variant','barcode','unit','tracking','status','product_status','variant_status'],source:`SELECT i.name AS product,s.code AS sku,COALESCE(s.variant_label,'') AS variant,COALESCE(s.barcode,'') AS barcode,i.unit_label AS unit,i.tracking_mode AS tracking,
      CASE WHEN i.is_active=1 AND s.is_active=1 THEN 'active' ELSE 'inactive' END AS status,
      CASE WHEN i.is_active=1 THEN 'active' ELSE 'inactive' END AS product_status,
      CASE WHEN s.is_active=1 THEN 'active' ELSE 'inactive' END AS variant_status
      FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id WHERE s.workspace_id=$1`}],
    source:`SELECT i.id AS record_id,i.name AS product,COALESCE(f.category,'Uncategorized') AS category,s.code AS sku,
      COALESCE(s.variant_label,'') AS variant,COALESCE(s.barcode,'') AS barcode,
      i.unit_label AS unit,i.tracking_mode AS tracking,
      CASE WHEN i.is_active=1 AND s.is_active=1 THEN 'active' ELSE 'inactive' END AS status,
      CASE WHEN i.is_active=1 THEN 'active' ELSE 'inactive' END AS product_status,
      CASE WHEN s.is_active=1 THEN 'active' ELSE 'inactive' END AS variant_status,
      p.amount_minor AS selling_price_minor,p.currency,
      CASE WHEN p.amount_minor IS NOT NULL THEN 'yes' ELSE 'no' END AS selling_price_recorded,
      to_char(i.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS created_on
      FROM skus s JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      LEFT JOIN catalogue_item_facts f ON f.item_id=i.id AND f.workspace_id=i.workspace_id
      LEFT JOIN LATERAL (SELECT amount_minor,currency FROM sku_prices
        WHERE workspace_id=s.workspace_id AND sku_id=s.id ORDER BY created_at DESC,id DESC LIMIT 1) p ON true
      WHERE s.workspace_id=$1`,recordHref:(row)=>`/inventory/${row.record_id}`,
    moneyCompleteness:{selling_price_minor:{field:'selling_price_recorded',value:'yes'}},
    enumFields:['status','product_status','variant_status','selling_price_recorded'],filterValues:{status:['active','inactive'],product_status:['active','inactive'],variant_status:['active','inactive'],selling_price_recorded:['yes','no']},fields:{product:'text',category:'text',sku:'text',variant:'text',barcode:'text',unit:'text',tracking:'text',
      status:'text',product_status:'text',variant_status:'text',selling_price_minor:'money_minor',currency:'text',selling_price_recorded:'text',created_on:'date'}},
  stock:{label:'Stock by product, variant and location, with recorded inventory cost',permission:permissions.VIEW,
    // Counting positions needs neither cost history nor accounting settings.
    // Cost/category/date filters fall back to the canonical detailed source.
    // Materialize each inventory-scoped population once: repeated workspace
    // join estimates otherwise turn a full count into one index probe per row.
    aggregateProjections:[{aggregates:['count','count_distinct'],fields:['product','sku','variant','location','stock_unit','on_hand'],source:`WITH counted_skus AS MATERIALIZED(SELECT id,item_id,code,variant_label FROM skus WHERE workspace_id=$1),
      counted_items AS MATERIALIZED(SELECT id,name,unit_label FROM items WHERE workspace_id=$1),
      counted_locations AS MATERIALIZED(SELECT id,name FROM locations WHERE workspace_id=$1),
      counted_positions AS MATERIALIZED(SELECT sku_id,location_id,on_hand FROM balances WHERE workspace_id=$1)
      SELECT i.name AS product,s.code AS sku,COALESCE(s.variant_label,'') AS variant,l.name AS location,i.unit_label AS stock_unit,b.on_hand::numeric AS on_hand
      FROM counted_positions b JOIN counted_skus s ON s.id=b.sku_id
      JOIN counted_items i ON i.id=s.item_id JOIN counted_locations l ON l.id=b.location_id`}],
    source:`SELECT i.id AS record_id,i.name AS product,COALESCE(f.category,'Uncategorized') AS category,s.code AS sku,COALESCE(s.variant_label,'') AS variant,l.name AS location,i.unit_label AS stock_unit,
      b.on_hand::numeric AS on_hand,cost.quantity_units::numeric AS costed_units,
      CASE WHEN settings.enabled=1 THEN cost.total_cost_minor::bigint END AS recorded_cost_minor,
      CASE WHEN settings.enabled=1 THEN settings.base_currency END AS currency,
      CASE WHEN settings.enabled IS DISTINCT FROM 1 OR cost.sku_id IS NULL THEN 'missing'
        WHEN cost.quantity_units=b.on_hand AND cost.secondary_quantity_units IS NOT DISTINCT FROM b.secondary_on_hand THEN 'complete' ELSE 'partial' END AS cost_status,
      to_char(b.updated_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS as_of
      FROM balances b JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=b.workspace_id
      LEFT JOIN catalogue_item_facts f ON f.item_id=i.id AND f.workspace_id=i.workspace_id
      JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
      LEFT JOIN accounting_inventory_cost_balances cost ON cost.workspace_id=b.workspace_id AND cost.sku_id=b.sku_id AND cost.location_id=b.location_id
      LEFT JOIN accounting_settings settings ON settings.workspace_id=b.workspace_id
      WHERE b.workspace_id=$1`,recordHref:(row)=>`/inventory/${row.record_id}`,
    moneyCompleteness:{recorded_cost_minor:{field:'cost_status',value:'complete'}},
    enumFields:['cost_status'],filterValues:{cost_status:['complete','partial','missing']},
    fields:{product:'text',category:'text',sku:'text',variant:'text',location:'text',on_hand:'number',
      costed_units:'number',recorded_cost_minor:'money_minor',currency:'text',cost_status:'text',as_of:'date',stock_unit:'text'}},
  stock_recency:{label:'Stock positions and recorded sales recency',permission:permissions.VIEW_SALES,
    source:`WITH recorded_sales AS (
      SELECT jl.workspace_id,jl.sku_id,MAX(e.posting_date) AS last_sold_on
      FROM accounting_journal_lines jl
      JOIN accounting_journal_entries e ON e.id=jl.entry_id AND e.workspace_id=jl.workspace_id AND e.status='POSTED'
      JOIN accounting_accounts a ON a.id=jl.account_id AND a.workspace_id=jl.workspace_id
      WHERE jl.workspace_id=$1 AND a.system_key='SALES_REVENUE' AND jl.sku_id IS NOT NULL
      GROUP BY jl.workspace_id,jl.sku_id)
      SELECT i.id AS record_id,i.name AS product,s.code AS sku,l.name AS location,b.on_hand::numeric AS on_hand,
        to_char(rs.last_sold_on::date,'YYYY-MM-DD') AS last_sold_on,
        GREATEST(0,((now() AT TIME ZONE coalesce(w.time_zone,owner.time_zone,'UTC'))::date-
          coalesce(rs.last_sold_on::date,(i.created_at::timestamptz AT TIME ZONE coalesce(w.time_zone,owner.time_zone,'UTC'))::date)))::bigint AS days_since_sale
      FROM balances b JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=b.workspace_id
      JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
      JOIN workspaces w ON w.id=b.workspace_id JOIN accounts owner ON owner.id=w.owner_account_id
      LEFT JOIN recorded_sales rs ON rs.workspace_id=b.workspace_id AND rs.sku_id=b.sku_id
      WHERE b.workspace_id=$1 AND b.on_hand>0`,recordHref:row=>`/inventory/${row.record_id}`,
    fields:{product:'text',sku:'text',location:'text',on_hand:'number',last_sold_on:'date',days_since_sale:'number'}},
  movements:{label:'Inventory movements',permission:permissions.VIEW,
    sourceTransform:require('./postgres-movement-time').bound,
    filterAtSource:require('./postgres-movement-time').applied,
    aggregateProjections:[
      {aggregates:['sum'],filterFields:['occurred_on'],groupFields:[],fields:['occurred_on','quantity_delta'],source:require('./postgres-movement-time').additiveTotalSource},
      {aggregates:['sum'],filterFields:['occurred_on'],groupFields:['occurred_on'],fields:['occurred_on','quantity_delta'],source:require('./postgres-movement-time').additiveSource}],
    source:`SELECT m.item_id AS record_id,to_char(stockchief_movement_instant(m.occurred_at) AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS occurred_on,
      i.name AS product,s.code AS sku,l.name AS location,m.operation,
      m.quantity_delta::numeric AS quantity_delta,COALESCE(m.reference,'') AS reference
      FROM movements m JOIN items i ON i.id=m.item_id AND i.workspace_id=m.workspace_id
      JOIN skus s ON s.id=m.sku_id AND s.workspace_id=m.workspace_id
      JOIN locations l ON l.id=m.location_id AND l.workspace_id=m.workspace_id
      WHERE m.workspace_id=$1`,recordHref:(row)=>`/inventory/${row.record_id}`,
    fields:{occurred_on:'date',product:'text',sku:'text',location:'text',operation:'text',quantity_delta:'number',reference:'text'}},
  inventory_valuation:{label:'Recorded inventory book value',permission:permissions.VIEW_ACCOUNTING,
    aggregateProjections:[{aggregates:['sum'],filterFields:['currency','sku'],groupFields:['sku','currency'],fields:['sku','costed_units','book_cost_minor','currency'],source:`WITH costs_by_sku AS MATERIALIZED(${require('../projections/postgres-cost-summaries').source()})
      SELECT s.code AS sku,b.quantity_units AS costed_units,b.total_cost_minor AS book_cost_minor,a.base_currency AS currency FROM costs_by_sku b JOIN skus s ON s.workspace_id=$1 AND s.id=b.sku_id JOIN accounting_settings a ON a.workspace_id=s.workspace_id AND a.enabled=1`,
      // One row per SKU, so the largest values per SKU need only the SKUs whose value reaches
      // the n-th largest, ties included (postgres-service.js queryFor). Labelling and grouping
      // every SKU took 2-4 s for the Stock value report at a million SKUs.
      ranked:{group:'sku',measure:'book_cost_minor',source:n=>`WITH edge AS MATERIALIZED (
       SELECT c.total_cost_minor FROM (${require('../projections/postgres-cost-summaries').source()}) c ORDER BY c.total_cost_minor DESC LIMIT 1 OFFSET ${n-1}
      ), reaching AS MATERIALIZED (
       SELECT c.sku_id,c.quantity_units,c.total_cost_minor FROM (${require('../projections/postgres-cost-summaries').source()}) c
       WHERE c.total_cost_minor>=coalesce((SELECT total_cost_minor FROM edge),'-Infinity'::numeric)
      ) SELECT s.code AS sku,b.quantity_units AS costed_units,b.total_cost_minor AS book_cost_minor,a.base_currency AS currency FROM reaching b
      CROSS JOIN LATERAL(SELECT code FROM skus WHERE workspace_id=$1 AND id=b.sku_id LIMIT 1) s JOIN accounting_settings a ON a.workspace_id=$1 AND a.enabled=1`}},
      {fields:['sku','costed_units','book_cost_minor','currency'],source:`SELECT s.code AS sku,b.quantity_units::numeric AS costed_units,b.total_cost_minor::bigint AS book_cost_minor,a.base_currency AS currency FROM accounting_inventory_cost_balances b JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id JOIN accounting_settings a ON a.workspace_id=b.workspace_id AND a.enabled=1 WHERE b.workspace_id=$1`}],
      aggregateProjection:{aggregates:['sum'],filterFields:['currency'],groupFields:['currency'],fields:['costed_units','book_cost_minor','currency'],source:`SELECT b.costed_units,b.book_cost_minor,a.base_currency AS currency FROM inventory_cost_coverage_totals b JOIN accounting_settings a ON a.workspace_id=b.workspace_id AND a.enabled=1 WHERE b.workspace_id=$1 AND EXISTS(SELECT 1 FROM accounting_inventory_cost_balances c WHERE c.workspace_id=b.workspace_id)`},
    source:`SELECT i.id AS record_id,i.name AS product,coalesce(s.variant_label,'') AS variant,concat_ws(' — ',i.name,nullif(s.variant_label,'')) AS product_variant,s.code AS sku,l.name AS location,
      b.quantity_units::numeric AS costed_units,b.total_cost_minor::bigint AS book_cost_minor,
      a.base_currency AS currency,to_char(b.updated_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS as_of
      FROM accounting_inventory_cost_balances b
      JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=b.workspace_id
      JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
      JOIN accounting_settings a ON a.workspace_id=b.workspace_id AND a.enabled=1
      WHERE b.workspace_id=$1`,recordHref:(row)=>`/inventory/${row.record_id}`,
    fields:{product:'text',variant:'text',product_variant:'text',sku:'text',location:'text',costed_units:'number',
      book_cost_minor:'money_minor',currency:'text',as_of:'date'}},
  inventory_receipt_age:{label:'Recorded inventory value and receipt recency',permission:permissions.VIEW_ACCOUNTING,
    source:`WITH receipts AS (SELECT workspace_id,sku_id,location_id,MAX(created_at) AS last_received_at
      FROM accounting_inventory_cost_events WHERE workspace_id=$1 AND physical_quantity_delta>0
      GROUP BY workspace_id,sku_id,location_id)
      SELECT i.id AS record_id,i.name AS product,s.code AS sku,l.name AS location,
        b.quantity_units::numeric AS costed_units,b.total_cost_minor::bigint AS book_cost_minor,
        settings.base_currency AS currency,
        to_char(r.last_received_at::timestamptz AT TIME ZONE coalesce(w.time_zone,owner.time_zone,'UTC'),'YYYY-MM-DD') AS last_received_on,
        CASE WHEN r.last_received_at IS NULL THEN NULL ELSE
          GREATEST(0,((now() AT TIME ZONE coalesce(w.time_zone,owner.time_zone,'UTC'))::date-
          (r.last_received_at::timestamptz AT TIME ZONE coalesce(w.time_zone,owner.time_zone,'UTC'))::date))::bigint END AS days_since_last_receipt
      FROM accounting_inventory_cost_balances b
      JOIN skus s ON s.id=b.sku_id AND s.workspace_id=b.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=b.workspace_id
      JOIN locations l ON l.id=b.location_id AND l.workspace_id=b.workspace_id
      JOIN accounting_settings settings ON settings.workspace_id=b.workspace_id AND settings.enabled=1
      JOIN workspaces w ON w.id=b.workspace_id JOIN accounts owner ON owner.id=w.owner_account_id
      LEFT JOIN receipts r ON r.workspace_id=b.workspace_id AND r.sku_id=b.sku_id AND r.location_id=b.location_id
      WHERE b.workspace_id=$1 AND b.quantity_units>0`,recordHref:row=>`/inventory/${row.record_id}`,
    fields:{product:'text',sku:'text',location:'text',costed_units:'number',book_cost_minor:'money_minor',currency:'text',last_received_on:'date',days_since_last_receipt:'number'}},
  inventory_cost_movements:{label:'Recorded inventory cost changes',permission:permissions.VIEW_ACCOUNTING,
    source:`SELECT i.id AS record_id,i.name AS product,s.code AS sku,l.name AS location,
      cm.quantity_delta::numeric AS quantity_delta,cm.physical_quantity_delta::numeric AS physical_quantity_delta,cm.cost_delta_minor::bigint AS book_cost_change_minor,
      cm.cost_source_type AS source_kind,a.base_currency AS currency,
      to_char(cm.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS recorded_on,COALESCE(cm.source_reference,m.reference,'') AS reference
      FROM accounting_inventory_cost_events cm
      JOIN skus s ON s.id=cm.sku_id AND s.workspace_id=cm.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=cm.workspace_id
      JOIN locations l ON l.id=cm.location_id AND l.workspace_id=cm.workspace_id
      LEFT JOIN movements m ON m.id=cm.inventory_movement_id AND m.workspace_id=cm.workspace_id
      JOIN accounting_settings a ON a.workspace_id=cm.workspace_id AND a.enabled=1
      WHERE cm.workspace_id=$1`,recordHref:(row)=>`/inventory/${row.record_id}`,
    enumFields:['source_kind'],fields:{product:'text',sku:'text',location:'text',quantity_delta:'number',physical_quantity_delta:'number',
      book_cost_change_minor:'money_minor',source_kind:'text',currency:'text',
      recorded_on:'date',reference:'text'}},
  customers:{label:'Customer directory',permission:permissions.VIEW_SALES,
    source:`SELECT c.id AS record_id,c.name AS customer,COALESCE(c.company,'') AS company,
      COALESCE(c.email,'') AS email,c.record_state,to_char(c.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS created_on
      FROM customers c WHERE c.workspace_id=$1`,
    recordHref:(row)=>`/sales/customers/${row.record_id}`,
    enumFields:['record_state'],filterValues:{record_state:['ACTIVE','PROVISIONAL','ARCHIVED']},
    fields:{customer:'text',company:'text',email:'text',record_state:'text',created_on:'date'}},
  sales_orders:{label:'Customer orders',permission:permissions.VIEW_SALES,
    source:`SELECT o.id AS record_id,o.order_number,c.name AS customer,o.status,o.currency,
      o.order_date,o.needed_by,COALESCE(lines.units,0)::numeric AS ordered_units,
      CASE WHEN COALESCE(lines.unpriced,0)=0 THEN COALESCE(o.priced_subtotal_minor,lines.quoted_minor,0)::bigint
        ELSE NULL END AS quoted_line_total_minor,
      o.discount_minor AS quoted_discount_minor,o.tax_minor AS quoted_tax_minor,o.charges_minor AS quoted_charges_minor,
      CASE WHEN COALESCE(lines.unpriced,0)=0 THEN COALESCE(o.pricing_total_minor,COALESCE(lines.quoted_minor,0)-o.discount_minor+o.tax_minor+COALESCE(o.charges_minor,0))::bigint ELSE NULL END AS quoted_total_minor,
      CASE WHEN COALESCE(lines.unpriced,0)=0 THEN 'yes' ELSE 'no' END AS pricing_complete
      FROM sales_orders o JOIN customers c ON c.id=o.customer_id AND c.workspace_id=o.workspace_id
      LEFT JOIN LATERAL (SELECT SUM(quantity_ordered) AS units,
        SUM(quantity_ordered*unit_price_minor) AS quoted_minor,
        COUNT(*) FILTER (WHERE unit_price_minor IS NULL) AS unpriced
        FROM sales_order_lines WHERE workspace_id=o.workspace_id AND sales_order_id=o.id) lines ON TRUE
      WHERE o.workspace_id=$1`,recordHref:(row)=>`/orders/${row.record_id}`,
    moneyCompleteness:{quoted_line_total_minor:{field:'pricing_complete',value:'yes'},quoted_total_minor:{field:'pricing_complete',value:'yes'}},
    filterValues:{status:['DRAFT','CONFIRMED','BACKORDERED','PARTIALLY_FULFILLED','FULFILLED','CANCELLED']},
    fields:{order_number:'text',customer:'text',status:'text',currency:'text',order_date:'date',needed_by:'date',
      ordered_units:'number',quoted_line_total_minor:'money_minor',quoted_discount_minor:'money_minor',quoted_tax_minor:'money_minor',quoted_total_minor:'money_minor',pricing_complete:'text',quoted_charges_minor:'money_minor'}},
  sales_order_lines:{label:'Customer order lines by product',permission:permissions.VIEW_SALES,
    source:`SELECT o.id AS record_id,o.order_number,c.name AS customer,o.status,
      o.order_date,o.needed_by,i.name AS product,coalesce(i.base_code,i.id) AS item_code,coalesce(s.variant_label,'') AS variant,concat_ws(' — ',i.name,nullif(s.variant_label,'')) AS product_variant,s.code AS sku,COALESCE(f.category,'Uncategorized') AS category,
      l.quantity_ordered::numeric AS ordered_units,l.quantity_fulfilled::numeric AS fulfilled_units,
      (l.quantity_ordered-l.quantity_fulfilled)::bigint AS open_units
      FROM sales_order_lines l JOIN sales_orders o ON o.id=l.sales_order_id AND o.workspace_id=l.workspace_id
      JOIN customers c ON c.id=o.customer_id AND c.workspace_id=l.workspace_id
      JOIN skus s ON s.id=l.sku_id AND s.workspace_id=l.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=l.workspace_id
      LEFT JOIN catalogue_item_facts f ON f.item_id=i.id AND f.workspace_id=i.workspace_id
    WHERE l.workspace_id=$1`,recordHref:(row)=>`/orders/${row.record_id}`,
    metrics:{fulfillment_percent:{label:'Fulfilled units %',kind:'ratio',numerator:'fulfilled_units',
      denominator:'ordered_units'}},
    fields:{order_number:'text',customer:'text',status:'text',order_date:'date',needed_by:'date',
      product:'text',item_code:'text',variant:'text',product_variant:'text',sku:'text',category:'text',ordered_units:'number',fulfilled_units:'number',open_units:'number'}},
  suppliers:{label:'Supplier directory',permission:permissions.VIEW_PURCHASING,
    source:`SELECT s.id AS record_id,s.name AS supplier,COALESCE(s.code,'') AS supplier_code,
      COALESCE(s.email,'') AS email,s.status,s.currency,
      s.default_lead_time_days::bigint AS lead_time_days,
      (SELECT COUNT(*)::bigint FROM supplier_items link JOIN skus sku ON sku.id=link.sku_id AND sku.workspace_id=link.workspace_id
        JOIN items product ON product.id=sku.item_id AND product.workspace_id=link.workspace_id
        WHERE link.workspace_id=s.workspace_id AND link.supplier_id=s.id) AS product_links,
      (SELECT COUNT(*)::bigint FROM supplier_items link JOIN skus sku ON sku.id=link.sku_id AND sku.workspace_id=link.workspace_id
        JOIN items product ON product.id=sku.item_id AND product.workspace_id=link.workspace_id
        WHERE link.workspace_id=s.workspace_id AND link.supplier_id=s.id AND link.is_active=1) AS active_product_links,
      to_char(s.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS created_on
      FROM suppliers s WHERE s.workspace_id=$1`,
    recordHref:(row)=>`/suppliers/${row.record_id}`,
    enumFields:['status'],filterValues:{status:['active','inactive']},fields:{supplier:'text',supplier_code:'text',email:'text',
      status:'text',currency:'text',lead_time_days:'number',product_links:'number',active_product_links:'number',created_on:'date'}},
  // One row per supplier and the item it sells us, so "suppliers and their items" lists real names, not a count.
  supplier_items:{label:'Items each supplier sells: supplier, product, their code, pack, last cost and lead time',permission:permissions.VIEW_PURCHASING,
    source:`SELECT v.id AS record_id,v.name AS supplier,COALESCE(v.code,'') AS supplier_code,
      i.name AS product,COALESCE(f.category,'Uncategorized') AS category,s.code AS sku,COALESCE(s.variant_label,'') AS variant,
      COALESCE(link.supplier_sku,'') AS supplier_sku,COALESCE(link.supplier_description,'') AS supplier_description,
      link.purchase_unit,link.units_per_purchase_unit::numeric AS units_per_purchase_unit,
      CASE WHEN link.last_unit_cost IS NULL THEN NULL ELSE ROUND(link.last_unit_cost::numeric*(${supplierCostScale}))::bigint END AS unit_cost_minor,v.currency,
      CASE WHEN link.last_unit_cost IS NULL THEN 'no' ELSE 'yes' END AS unit_cost_recorded,
      NULLIF(left(COALESCE(link.last_cost_at,''),10),'') AS last_cost_on,
      COALESCE(link.lead_time_days,v.default_lead_time_days)::bigint AS lead_time_days,
      link.minimum_order_quantity::numeric AS minimum_order_quantity,
      CASE WHEN link.is_preferred=1 THEN 'yes' ELSE 'no' END AS preferred,
      CASE WHEN link.is_active=1 AND i.is_active=1 AND s.is_active=1 THEN 'active' ELSE 'inactive' END AS status,
      v.status AS supplier_status
      FROM supplier_items link JOIN suppliers v ON v.id=link.supplier_id AND v.workspace_id=link.workspace_id
      JOIN skus s ON s.id=link.sku_id AND s.workspace_id=link.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=link.workspace_id
      LEFT JOIN catalogue_item_facts f ON f.item_id=i.id AND f.workspace_id=i.workspace_id
      WHERE link.workspace_id=$1`,
    recordHref:(row)=>`/suppliers/${row.record_id}`,
    moneyCompleteness:{unit_cost_minor:{field:'unit_cost_recorded',value:'yes'}},
    enumFields:['status','supplier_status','preferred','unit_cost_recorded'],filterValues:{status:['active','inactive'],supplier_status:['active','inactive'],preferred:['yes','no'],unit_cost_recorded:['yes','no']},
    fields:{supplier:'text',supplier_code:'text',product:'text',category:'text',sku:'text',variant:'text',supplier_sku:'text',supplier_description:'text',
      purchase_unit:'text',units_per_purchase_unit:'number',unit_cost_minor:'money_minor',currency:'text',unit_cost_recorded:'text',last_cost_on:'date',
      lead_time_days:'number',minimum_order_quantity:'number',preferred:'text',status:'text',supplier_status:'text'}},
  purchase_orders:{label:'Supplier purchase orders',permission:permissions.VIEW_PURCHASING,
    source:`SELECT o.id AS record_id,o.po_number,s.name AS supplier,o.status,
      o.order_date,o.expected_date,(COALESCE(lines.units,0)-COALESCE(lines.received,0))::numeric AS outstanding_units,CASE WHEN o.status NOT IN ('DRAFT','CANCELLED') AND COALESCE(lines.units,0)>COALESCE(lines.received,0) THEN 'yes' ELSE 'no' END AS is_open,COALESCE(lines.units,0)::numeric AS ordered_units,
      COALESCE(lines.received,0)::numeric AS received_units
      FROM purchase_orders o JOIN suppliers s ON s.id=o.supplier_id AND s.workspace_id=o.workspace_id
      LEFT JOIN LATERAL (SELECT SUM(quantity_units) AS units,SUM(quantity_received_units) AS received
        FROM purchase_order_lines WHERE workspace_id=o.workspace_id AND purchase_order_id=o.id) lines ON TRUE
      WHERE o.workspace_id=$1`,recordHref:(row)=>`/purchasing/orders/${row.record_id}`,
    fields:{po_number:'text',supplier:'text',status:'text',order_date:'date',expected_date:'date',
      ordered_units:'number',received_units:'number',outstanding_units:'number',is_open:'text'}},
  purchase_order_lines:{label:'Supplier purchase order lines by product',permission:permissions.VIEW_PURCHASING,
    source:`SELECT o.id AS record_id,o.po_number,v.name AS supplier,o.status,
      o.order_date,o.expected_date,i.name AS product,s.code AS sku,
      l.quantity_units::numeric AS ordered_units,l.quantity_received_units::numeric AS received_units,
      (l.quantity_units-l.quantity_received_units)::numeric AS outstanding_units
      FROM purchase_order_lines l JOIN purchase_orders o ON o.id=l.purchase_order_id AND o.workspace_id=l.workspace_id
      JOIN suppliers v ON v.id=o.supplier_id AND v.workspace_id=l.workspace_id
      JOIN skus s ON s.id=l.sku_id AND s.workspace_id=l.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=l.workspace_id
    WHERE l.workspace_id=$1`,recordHref:(row)=>`/purchasing/orders/${row.record_id}`,
    metrics:{receipt_percent:{label:'Received units %',kind:'ratio',numerator:'received_units',
      denominator:'ordered_units'}},
    fields:{po_number:'text',supplier:'text',status:'text',order_date:'date',expected_date:'date',
      product:'text',sku:'text',ordered_units:'number',received_units:'number',outstanding_units:'number'}},
  customer_invoices:{label:'Customer invoices',permission:permissions.VIEW_ACCOUNTING,
    commercialCapability:'accounting.reports',
    source:`SELECT v.id AS record_id,v.invoice_number,c.name AS customer,v.status,v.currency,
      v.issue_date,v.due_date,v.total_minor::bigint AS total_minor,
      v.balance_minor::bigint AS balance_minor,
      CASE WHEN v.status IN ('OPEN','PARTIALLY_PAID') AND v.balance_minor>0 THEN 'yes' ELSE 'no' END AS is_open
      FROM accounting_customer_invoices v JOIN customers c ON c.id=v.customer_id AND c.workspace_id=v.workspace_id
      WHERE v.workspace_id=$1`,recordHref:r=>'/money/invoices/'+r.record_id,
    fields:{invoice_number:'text',customer:'text',status:'text',currency:'text',issue_date:'date',due_date:'date',
      total_minor:'money_minor',balance_minor:'money_minor',is_open:'text'}},
  supplier_bills:{label:'Supplier bills',permission:permissions.VIEW_ACCOUNTING,
    commercialCapability:'accounting.reports',
    source:`SELECT v.id AS record_id,v.bill_number,s.name AS supplier,v.status,v.currency,CASE WHEN v.journal_entry_id IS NOT NULL AND v.status IN ('OPEN','PARTIALLY_PAID','PAID') THEN 'yes' ELSE 'no' END AS is_posted,
      v.issue_date,v.due_date,v.total_minor::bigint AS total_minor,
      v.balance_minor::bigint AS balance_minor
      FROM accounting_supplier_bills v JOIN suppliers s ON s.id=v.supplier_id AND s.workspace_id=v.workspace_id
      WHERE v.workspace_id=$1`,recordHref:r=>'/money/bills/'+r.record_id,
    fields:{bill_number:'text',supplier:'text',status:'text',currency:'text',is_posted:'text',issue_date:'date',due_date:'date',
      total_minor:'money_minor',balance_minor:'money_minor'}},
  payments:{label:'Recorded payments',permission:permissions.VIEW_ACCOUNTING,
    commercialCapability:'accounting.reports',
    source:`SELECT p.id AS record_id,p.payment_number,p.direction,p.status,p.payment_date,p.currency,
      p.amount_minor::bigint AS amount_minor,COALESCE(c.name,s.name,'') AS counterparty
      FROM accounting_payments p LEFT JOIN customers c ON c.id=p.customer_id AND c.workspace_id=p.workspace_id
      LEFT JOIN suppliers s ON s.id=p.supplier_id AND s.workspace_id=p.workspace_id
      WHERE p.workspace_id=$1`,recordHref:()=>'/accounting/transactions',
    fields:{payment_number:'text',direction:'text',status:'text',payment_date:'date',currency:'text',amount_minor:'money_minor',counterparty:'text'}},
  payment_requests:{label:'Customer payment requests',permission:permissions.VIEW_ACCOUNTING,
    commercialCapability:'accounting.reports',
    source:`SELECT p.id AS record_id,COALESCE(v.invoice_number,'') AS invoice_number,
      COALESCE(o.order_number,'') AS order_number,COALESCE(c.name,'') AS customer,
      p.provider,p.purpose,p.status,p.currency,p.amount_minor::bigint AS requested_minor,
      p.paid_minor::bigint AS confirmed_paid_minor,to_char(p.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS created_on,
      LEFT(p.paid_at,10) AS paid_on
      FROM payment_requests p
      LEFT JOIN accounting_customer_invoices v ON v.id=p.invoice_id AND v.workspace_id=p.workspace_id
      LEFT JOIN sales_orders o ON o.id=p.sales_order_id AND o.workspace_id=p.workspace_id
      LEFT JOIN customers c ON c.id=p.customer_id AND c.workspace_id=p.workspace_id
      WHERE p.workspace_id=$1`,recordHref:()=>'/accounting/receivables',
    fields:{invoice_number:'text',order_number:'text',customer:'text',provider:'text',purpose:'text',
      status:'text',currency:'text',requested_minor:'money_minor',confirmed_paid_minor:'money_minor',
      created_on:'date',paid_on:'date'}},
  mail:{label:'Business messages',permission:permissions.VIEW,
    source:`SELECT m.id AS record_id,m.sender,COALESCE(m.subject,'') AS subject,
      to_char(m.received_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS received_on,m.trust_status,m.classification,
      m.processing_status,m.reply_state
      FROM connection_email_messages m WHERE m.workspace_id=$1`,
    recordHref:(row)=>`/mail/${row.record_id}`,
    fields:{sender:'text',subject:'text',received_on:'date',trust_status:'text',classification:'text',
      processing_status:'text',reply_state:'text'}},
  shipments:{label:'Shipment progress',permission:permissions.VIEW_SALES,
    source:`SELECT s.id AS record_id,s.shipment_number,o.order_number,s.status,s.currency,s.handover,
      CASE WHEN s.status IN ('SHIPPED','DELIVERED') THEN 'yes' ELSE 'no' END AS handed_over,
      COALESCE(s.carrier,'') AS carrier,COALESCE(s.tracking_number,'') AS tracking_number,
      s.shipping_cost_minor::bigint AS shipping_cost_minor,
      CASE WHEN s.shipping_cost_minor IS NULL THEN 'no' ELSE 'yes' END AS cost_recorded,
      to_char(s.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS created_on
      FROM sales_shipments s JOIN sales_orders o ON o.id=s.sales_order_id AND o.workspace_id=s.workspace_id
      WHERE s.workspace_id=$1`,recordHref:(row)=>`/fulfilment/${row.record_id}`,
    moneyCompleteness:{shipping_cost_minor:{field:'cost_recorded',value:'yes'}},
    fields:{shipment_number:'text',order_number:'text',status:'text',currency:'text',handover:'text',handed_over:'text',carrier:'text',tracking_number:'text',
      shipping_cost_minor:'money_minor',cost_recorded:'text',created_on:'date'}},
  shipment_rates:{label:'Recorded carrier rate quotes',permission:permissions.VIEW_SALES,
    source:`SELECT r.shipment_id AS record_id,s.shipment_number,o.order_number,
      r.provider,r.carrier,r.service,r.amount_minor::bigint AS quoted_charge_minor,
      r.currency,r.delivery_days,LEFT(r.delivery_date,10) AS estimated_delivery_on,
      LEFT(r.quoted_at,10) AS quoted_on
      FROM shipment_rates r
      JOIN sales_shipments s ON s.id=r.shipment_id AND s.workspace_id=r.workspace_id
      JOIN sales_orders o ON o.id=s.sales_order_id AND o.workspace_id=s.workspace_id
      WHERE r.workspace_id=$1`,recordHref:(row)=>`/fulfilment/${row.record_id}`,
    fields:{shipment_number:'text',order_number:'text',provider:'text',carrier:'text',service:'text',
      quoted_charge_minor:'money_minor',currency:'text',delivery_days:'number',
      estimated_delivery_on:'date',quoted_on:'date'}},
  shipping_label_activity:{label:'Shipping label purchases and adjustments',permission:permissions.VIEW_SALES,
    source:`SELECT t.shipment_id AS record_id,s.shipment_number,t.provider,t.operation,t.status,t.refund_status AS provider_refund_status,
      t.amount_minor::bigint AS recorded_charge_minor,CASE WHEN rate.currency=t.currency THEN t.approved_amount_minor::bigint END AS original_approved_quote_minor,t.currency,
      CASE WHEN t.amount_minor IS NULL THEN 'no' ELSE 'yes' END AS charge_recorded,
      CASE WHEN t.approved_amount_minor IS NOT NULL AND rate.currency=t.currency THEN 'yes' ELSE 'no' END AS quote_recorded,
      COALESCE(t.error_message,'') AS review_reason,
      CASE WHEN EXISTS(SELECT 1 FROM shipping_receipt_reviews review WHERE review.workspace_id=t.workspace_id AND review.transaction_id=t.id) THEN 'yes' ELSE 'no' END AS owner_charge_review_saved,
      LEFT(t.requested_at,10) AS requested_on,LEFT(t.completed_at,10) AS completed_on
      FROM shipping_label_transactions t
      JOIN sales_shipments s ON s.id=t.shipment_id AND s.workspace_id=t.workspace_id
      LEFT JOIN stockchief_runtime.provider_effects effect ON effect.workspace_id=t.workspace_id AND effect.kind='shipping.label.purchase' AND effect.payload->>'transactionId'=t.id
      LEFT JOIN shipment_rates rate ON rate.workspace_id=t.workspace_id AND rate.id=effect.payload->>'rateId'
      WHERE t.workspace_id=$1`,recordHref:(row)=>`/fulfilment/${row.record_id}`,
    moneyCompleteness:{recorded_charge_minor:{field:'charge_recorded',value:'yes'},original_approved_quote_minor:{field:'quote_recorded',value:'yes'}},
    filterValues:{provider_refund_status:['NOT_REQUESTED','PENDING','CONFIRMED','REJECTED','UNKNOWN']},
    fields:{shipment_number:'text',provider:'text',operation:'text',status:'text',provider_refund_status:'text',
      recorded_charge_minor:'money_minor',original_approved_quote_minor:'money_minor',currency:'text',charge_recorded:'text',quote_recorded:'text',review_reason:'text',owner_charge_review_saved:'text',
      requested_on:'date',completed_on:'date'}},
  shipment_tracking:{label:'Carrier tracking events',permission:permissions.VIEW_SALES,
    source:`SELECT t.shipment_id AS record_id,s.shipment_number,o.order_number,
      t.provider,COALESCE(s.carrier,'') AS carrier,t.status,
      COALESCE(t.location,'') AS location,COALESCE(t.detail,'') AS detail,
      to_char(t.occurred_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS occurred_on
      FROM shipment_tracking_events t
      JOIN sales_shipments s ON s.id=t.shipment_id AND s.workspace_id=t.workspace_id
      JOIN sales_orders o ON o.id=s.sales_order_id AND o.workspace_id=s.workspace_id
      WHERE t.workspace_id=$1`,recordHref:(row)=>`/fulfilment/${row.record_id}`,
    fields:{shipment_number:'text',order_number:'text',provider:'text',carrier:'text',status:'text',
      location:'text',detail:'text',occurred_on:'date'}},
  transfers:{label:'Inventory transfers',permission:permissions.VIEW_TRANSFERS,
    source:`SELECT t.id AS record_id,t.transfer_number,t.status,
      origin.name AS source_location,destination.name AS destination_location,
      t.expected_arrival_date,to_char(t.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS requested_on,
      COALESCE(lines.requested,0)::bigint AS requested_units,
      COALESCE(lines.received,0)::numeric AS received_units
      FROM inventory_transfers t JOIN locations origin ON origin.id=t.source_location_id AND origin.workspace_id=t.workspace_id
      JOIN locations destination ON destination.id=t.destination_location_id AND destination.workspace_id=t.workspace_id
      LEFT JOIN LATERAL (SELECT SUM(requested_quantity) AS requested,SUM(received_quantity) AS received
        FROM inventory_transfer_lines WHERE workspace_id=t.workspace_id AND transfer_id=t.id) lines ON TRUE
      WHERE t.workspace_id=$1`,recordHref:(row)=>`/transfers/${row.record_id}`,
    fields:{transfer_number:'text',status:'text',source_location:'text',destination_location:'text',
      expected_arrival_date:'date',requested_on:'date',requested_units:'number',received_units:'number'}},
  customer_returns:{label:'Customer returns',permission:permissions.VIEW_SALES,
    source:`SELECT r.id AS record_id,r.return_number,o.order_number,r.status,r.resolution,r.reason,
      to_char(r.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS requested_on,COALESCE(lines.authorized,0)::bigint AS authorized_units,
      COALESCE(lines.received,0)::numeric AS received_units
      FROM customer_returns r JOIN sales_orders o ON o.id=r.sales_order_id AND o.workspace_id=r.workspace_id
      LEFT JOIN LATERAL (SELECT SUM(quantity_authorized) AS authorized,SUM(quantity_received) AS received
        FROM customer_return_lines WHERE workspace_id=r.workspace_id AND customer_return_id=r.id) lines ON TRUE
      WHERE r.workspace_id=$1`,recordHref:(row)=>`/returns/${row.record_id}`,
    fields:{return_number:'text',order_number:'text',status:'text',resolution:'text',reason:'text',requested_on:'date',
      authorized_units:'number',received_units:'number'}},
  supplier_returns:{label:'Supplier returns',permission:permissions.VIEW_PURCHASING,
    source:`SELECT r.id AS record_id,r.return_number,s.name AS supplier,r.status,
      r.expected_credit_minor::bigint AS expected_credit_minor,
      r.actual_credit_minor::bigint AS actual_credit_minor,
      to_char(r.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS requested_on
      FROM supplier_returns r JOIN suppliers s ON s.id=r.supplier_id AND s.workspace_id=r.workspace_id
      WHERE r.workspace_id=$1`,recordHref:(row)=>`/supplier-returns/${row.record_id}`,
    fields:{return_number:'text',supplier:'text',status:'text',expected_credit_minor:'money_minor',
      actual_credit_minor:'money_minor',requested_on:'date'}},
  low_stock:{label:'Stock at or below its reorder point',permission:permissions.VIEW_PURCHASING,
    source:require('./low-stock-source').source(),recordHref:row=>'/inventory/'+row.record_id,
    fields:{sku:'text',product:'text',location:'text',on_hand:'number',reorder_point:'number',target_stock:'number'}},
  replenishment_rules:{label:'Replenishment settings',permission:permissions.VIEW_PURCHASING,
    source:`SELECT p.id AS record_id,s.code AS sku,i.name AS product,
      COALESCE(l.name,'Whole business') AS location,
      p.reorder_point::numeric AS reorder_point,p.target_stock::numeric AS target_stock,
      p.safety_stock::numeric AS safety_stock,COALESCE(v.name,'') AS preferred_supplier,
      p.source,to_char(p.updated_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS updated_on
      FROM reorder_policies p JOIN skus s ON s.id=p.sku_id AND s.workspace_id=p.workspace_id
      JOIN items i ON i.id=s.item_id AND i.workspace_id=p.workspace_id
      LEFT JOIN locations l ON l.id=p.location_id AND l.workspace_id=p.workspace_id
      LEFT JOIN suppliers v ON v.id=p.preferred_supplier_id AND v.workspace_id=p.workspace_id
      WHERE p.workspace_id=$1`,recordHref:()=>'/purchasing',
    fields:{sku:'text',product:'text',location:'text',reorder_point:'number',target_stock:'number',
      safety_stock:'number',preferred_supplier:'text',source:'text',updated_on:'date'}},
  journal_lines:{label:'Posted general ledger lines',permission:permissions.VIEW_ACCOUNTING,
    commercialCapability:'accounting.reports',
    source:`SELECT e.id AS record_id,e.entry_number::text AS entry_number,e.posting_date,
      a.code AS account_code,a.name AS account_name,a.account_type,l.currency,
      e.source_type,e.description,l.debit_minor::bigint AS debit_minor,
      l.credit_minor::bigint AS credit_minor
      FROM accounting_journal_entries e JOIN accounting_journal_lines l
        ON l.entry_id=e.id AND l.workspace_id=e.workspace_id
      JOIN accounting_accounts a ON a.id=l.account_id AND a.workspace_id=e.workspace_id
      WHERE e.workspace_id=$1 AND e.status='POSTED'`,
    recordHref:(row)=>`/accounting/entries/${row.record_id}`,
    fields:{entry_number:'text',posting_date:'date',account_code:'text',account_name:'text',
      account_type:'text',currency:'text',source_type:'text',description:'text',
      debit_minor:'money_minor',credit_minor:'money_minor'}},
  posted_sales_activity:{label:'Posted sales revenue and product cost',permission:permissions.VIEW_ACCOUNTING,
    commercialCapability:'accounting.reports',
    // Aggregate canonical journal lines at the entry/SKU grain before the
    // report builder applies user-selected dimensions. Contra revenue and
    // returned product cost retain their ledger signs; unassigned SKU lines
    // remain visible instead of being silently attributed to a product.
    source:`SELECT e.id AS record_id,e.entry_number::text AS entry_number,e.posting_date,
      e.source_type,COALESCE(s.code,'Unattributed') AS sku,
      COALESCE(i.name,'Unattributed') AS product,coalesce(s.variant_label,'') AS variant,concat_ws(' — ',coalesce(i.name,'Unattributed'),nullif(s.variant_label,'')) AS product_variant,COALESCE(f.category,'Uncategorized') AS category,
      COALESCE(c.name,'Unattributed') AS customer,
      l.currency,
      SUM(CASE WHEN a.system_key IN ('SALES_REVENUE','SALES_RETURNS')
        THEN l.credit_minor-l.debit_minor ELSE 0 END)::bigint AS revenue_minor,
      SUM(CASE WHEN a.system_key='COST_OF_GOODS_SOLD'
        THEN l.debit_minor-l.credit_minor ELSE 0 END)::bigint AS cogs_minor,
      SUM(CASE WHEN a.system_key IN ('SALES_REVENUE','SALES_RETURNS')
        THEN l.credit_minor-l.debit_minor
        WHEN a.system_key='COST_OF_GOODS_SOLD' THEN l.credit_minor-l.debit_minor
        ELSE 0 END)::bigint AS gross_profit_minor
      FROM accounting_journal_entries e
      JOIN accounting_journal_lines l ON l.entry_id=e.id AND l.workspace_id=e.workspace_id
      JOIN accounting_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id
      LEFT JOIN skus s ON s.id=l.sku_id AND s.workspace_id=l.workspace_id
      LEFT JOIN items i ON i.id=s.item_id AND i.workspace_id=s.workspace_id
      LEFT JOIN catalogue_item_facts f ON f.item_id=i.id AND f.workspace_id=i.workspace_id
      LEFT JOIN customers c ON c.id=l.customer_id AND c.workspace_id=l.workspace_id
      WHERE e.workspace_id=$1 AND e.status='POSTED'
        /*ledger-account-scope*/ AND a.system_key IN ('SALES_REVENUE','SALES_RETURNS','COST_OF_GOODS_SOLD')
      GROUP BY e.id,e.entry_number,e.posting_date,e.source_type,s.code,s.variant_label,i.name,f.category,c.name,l.currency`,
    recordHref:(row)=>`/accounting/entries/${row.record_id}`,
    metrics:{gross_margin_percent:{label:'Gross margin %',kind:'ratio',numerator:'gross_profit_minor',
      denominator:'revenue_minor',currencySensitive:true}},
    fields:{entry_number:'text',posting_date:'date',source_type:'text',sku:'text',product:'text',variant:'text',product_variant:'text',category:'text',
      customer:'text',currency:'text',revenue_minor:'money_minor',cogs_minor:'money_minor',
      gross_profit_minor:'money_minor'}},
  imports:{label:'Import history',permission:permissions.VIEW,
    source:`SELECT p.id AS record_id,p.source_name,p.source_kind,p.detected_type,p.status,
      p.approval_status,p.records_detected::bigint AS records_detected,
      p.records_valid::bigint AS records_valid,p.records_invalid::bigint AS records_invalid,
      to_char(p.created_at::timestamptz AT TIME ZONE (SELECT coalesce(w.time_zone,a.time_zone,'UTC') FROM workspaces w JOIN accounts a ON a.id=w.owner_account_id WHERE w.id=$1),'YYYY-MM-DD') AS created_on
      FROM import_plans p WHERE p.workspace_id=$1`,recordHref:(row)=>`/imports/${row.record_id}`,
    fields:{source_name:'text',source_kind:'text',detected_type:'text',status:'text',approval_status:'text',
      records_detected:'number',records_valid:'number',records_invalid:'number',created_on:'date'}},
  attention:{label:'Operational exceptions',permission:permissions.VIEW,
    source:`SELECT a.id AS record_id,a.title,a.category,a.severity,a.status,a.confidence,
      LEFT(a.first_detected_at,10) AS detected_on,
      LEFT(a.last_evaluated_at,10) AS evaluated_on
      FROM attention_items a WHERE a.workspace_id=$1`,recordHref:()=>'/needs-you',
    fields:{title:'text',category:'text',severity:'text',status:'text',confidence:'text',
      detected_on:'date',evaluated_on:'date'}},
  warehouse_waves:{label:'Warehouse picking and packing work',permission:permissions.VIEW,
    source:`SELECT w.id AS record_id,w.wave_number::text AS wave_number,w.title,w.strategy,w.status,
      COALESCE(lines.planned,0)::bigint AS planned_units,COALESCE(lines.picked,0)::bigint AS picked_units,
      COALESCE(shipments.total,0)::bigint AS shipment_count,COALESCE(shipments.packed,0)::bigint AS packed_shipments,
      LEFT(w.created_at::text,10) AS created_on
      FROM fulfillment_waves w
      LEFT JOIN LATERAL (SELECT SUM(planned_quantity) AS planned,SUM(picked_quantity) AS picked FROM fulfillment_wave_lines
        WHERE workspace_id=w.workspace_id AND wave_id=w.id) lines ON true
      LEFT JOIN LATERAL (SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE status='PACKED') AS packed FROM fulfillment_wave_shipments
        WHERE workspace_id=w.workspace_id AND wave_id=w.id) shipments ON true
      WHERE w.workspace_id=$1`,recordHref:(row)=>`/warehouse/waves/${row.record_id}`,
    enumFields:['strategy','status'],fields:{wave_number:'text',title:'text',strategy:'text',status:'text',planned_units:'number',picked_units:'number',shipment_count:'number',packed_shipments:'number',created_on:'date'}},
  provider_effects:{label:'External provider operations: queued, running, verified, failed and uncertain outcomes',permission:permissions.ADMIN,
    source:`SELECT e.id AS record_id,e.provider,e.kind AS operation,e.status,
      e.aggregate_type,LEFT(e.created_at::text,10) AS created_on,
      LEFT(e.updated_at::text,10) AS updated_on,LEFT(e.completed_at::text,10) AS completed_on
      FROM stockchief_runtime.provider_effects e WHERE e.workspace_id=$1`,
    recordHref:(row)=>`/settings/operations/provider-effects/${row.record_id}`,
    enumFields:['provider','operation','status','aggregate_type'],
    fields:{provider:'text',operation:'text',status:'text',aggregate_type:'text',created_on:'date',updated_on:'date',completed_on:'date'}},
  connection_events:{label:'Incoming connection events',permission:permissions.ADMIN,
    source:`SELECT e.id AS record_id,c.id AS connection_id,c.provider_type AS provider,c.display_name AS connection,
      e.event_type,e.external_event_id AS source_event_id,e.status,e.action_type,
      data.value->>'externalOrderId' AS external_order_id,data.value->>'externalPaymentId' AS external_payment_id,
      COALESCE(data.value->>'externalRefundId',data.value->>'refundId') AS external_refund_id,
      LEFT(data.value->>'reference',2000) AS reference,
      CASE WHEN data.value->>'amountMinor' ~ '^[+-]?[0-9]{1,16}$' THEN CASE WHEN abs((data.value->>'amountMinor')::numeric)<=9007199254740991 THEN (data.value->>'amountMinor')::bigint END END AS amount_minor,
      data.value->>'amountMinor' AS reported_amount,data.value->>'currency' AS currency,
      LEFT(e.received_at::text,10) AS received_on,LEFT(e.processed_at::text,10) AS processed_on
      FROM connector_feed_events e JOIN workspace_connectors c ON c.workspace_id=e.workspace_id AND c.id=e.connector_id
      CROSS JOIN LATERAL(SELECT e.normalized_payload::jsonb->'data' AS value)data
      WHERE e.workspace_id=$1`,recordHref:row=>row.connection_id?`/settings/connections/${row.connection_id}`:'/settings/connections',
    enumFields:['provider','event_type','status','action_type'],
    fields:{provider:'text',connection:'text',event_type:'text',source_event_id:'text',status:'text',
      external_order_id:'text',external_payment_id:'text',external_refund_id:'text',reference:'text',amount_minor:'money_minor',currency:'text',action_type:'text',connection_id:'text',reported_amount:'text',received_on:'date',processed_on:'date'}},
  connections:{label:'Connected systems',permission:permissions.ADMIN,
    source:`SELECT c.id AS record_id,c.display_name,c.provider_type,c.status,
      LEFT(c.last_synced_at,10) AS last_synced_on,
      LEFT(c.last_activity_at,10) AS last_activity_on,
      CASE WHEN c.paused_at IS NULL THEN 'active' ELSE 'paused' END AS processing
      FROM workspace_connectors c WHERE c.workspace_id=$1`,
    recordHref:(row)=>`/settings/connections/${row.record_id}`,
    fields:{display_name:'text',provider_type:'text',status:'text',last_synced_on:'date',
      last_activity_on:'date',processing:'text'}},
});

function scoped(key,actor){
 const dataset=datasets[key];
 if(!dataset||!actor||key!=='stock'||require('../actions/financial-visibility').costs(actor))return dataset;
 const hidden=new Set(['costed_units','recorded_cost_minor','currency','cost_status']);
 return {...dataset,label:'Stock by product, variant and location',fields:Object.fromEntries(Object.entries(dataset.fields).filter(([field])=>!hidden.has(field))),
  moneyCompleteness:{},enumFields:[],filterValues:{}};
}
function list(actor){return Object.entries(datasets).map(([key])=>[key,scoped(key,actor)]).filter(([,dataset])=>permissions.can(actor,dataset.permission))
  .map(([key,dataset])=>({key,label:dataset.label,fields:dataset.fields,
    metrics:dataset.metrics||{},moneyCompleteness:dataset.moneyCompleteness||null,
    ...(dataset.filterValues?{filterValues:dataset.filterValues}:{})}));}
function get(key,actor){return scoped(key,actor)||null;}
module.exports={datasets,list,get};
