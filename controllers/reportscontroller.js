const db = require('../models/db');

function round2(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100 || 0;
}

function normalizeDateStr(input, fallbackStr) {
  if (!input) return fallbackStr;
  const str = String(input).trim();
  const ymd = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return fallbackStr;
}

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parsePositiveInt(val) {
  if (val == null || val === '' || val === 'all' || val === 'ALL') return null;
  const n = parseInt(String(val), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function querySafe(sql, params = [], fallback = []) {
  try {
    const [rows] = await db.execute(sql, params);
    return Array.isArray(rows) ? rows : fallback;
  } catch (err) {
    if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) {
      console.warn(`[ReportsCenter querySafe] ${err.code}: ${err.sqlMessage || err.message}`);
      return fallback;
    }
    throw err;
  }
}

async function queryWithFallbacks(attempts, fallback = []) {
  for (const attempt of attempts) {
    try {
      const [rows] = await db.execute(attempt.sql, attempt.params || []);
      return Array.isArray(rows) ? rows : fallback;
    } catch (err) {
      if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) {
        console.warn(`[ReportsCenter fallback] ${err.code}: ${err.sqlMessage || err.message}`);
        continue;
      }
      throw err;
    }
  }
  return fallback;
}

function computeTotals(rows, columns) {
  const totals = {};
  for (const col of columns) {
    if (col.total) {
      totals[col.key] = round2(rows.reduce((sum, r) => sum + (Number(r[col.key]) || 0), 0));
    }
  }
  return totals;
}

async function resolvePumpLabel(pumpId) {
  if (!pumpId) return 'All Active Pumps';
  const rows = await querySafe(
    `SELECT name, location FROM petrol_pumps WHERE id = ? LIMIT 1`,
    [pumpId],
    []
  );
  if (!rows.length) return `Pump #${pumpId}`;
  const loc = rows[0].location ? ` (${rows[0].location})` : '';
  return `${rows[0].name || `Pump #${pumpId}`}${loc}`;
}

function buildPumpClause(alias, pumpId) {
  if (!pumpId) return { sql: '', params: [] };
  return { sql: ` AND ${alias}.pump_id = ?`, params: [pumpId] };
}

// 1. Shift Summary
async function buildShiftSummary(ctx) {
  const pf = buildPumpClause('dse', ctx.pumpId);
  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
        COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
        COALESCE(nr.liters_sold, 0) AS fuel_liters,
        COALESCE(nr.fuel_sales, 0) AS fuel_sales,
        COALESCE(mo.lube_liters, 0) AS lube_liters,
        COALESCE(mo.lube_sales, 0) AS lube_sales,
        COALESCE(cs.credit_sales, 0) AS credit_sales,
        COALESCE(cm.final_cash_in_hand, 0) AS cash_in_hand
      FROM daily_sales_entries dse
      LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
      LEFT JOIN (
        SELECT daily_entry_id, COALESCE(SUM(total_sold), 0) AS liters_sold, COALESCE(SUM(sales_amount), 0) AS fuel_sales
        FROM nozzle_readings WHERE (Active = 1 OR Active IS NULL) GROUP BY daily_entry_id
      ) nr ON nr.daily_entry_id = dse.id
      LEFT JOIN (
        SELECT daily_entry_id, COALESCE(SUM(liters_sold), 0) AS lube_liters, COALESCE(SUM(total_amount), 0) AS lube_sales
        FROM mobile_oil_cash_sales WHERE (Active = 1 OR Active IS NULL) GROUP BY daily_entry_id
      ) mo ON mo.daily_entry_id = dse.id
      LEFT JOIN (
        SELECT daily_entry_id, COALESCE(SUM(total_amount), 0) AS credit_sales
        FROM credit_sales WHERE (Active = 1 OR Active IS NULL) GROUP BY daily_entry_id
      ) cs ON cs.daily_entry_id = dse.id
      LEFT JOIN (
        SELECT daily_entry_id, COALESCE(MAX(final_cash_in_hand), 0) AS final_cash_in_hand
        FROM cash_management WHERE (Active = 1 OR Active IS NULL) GROUP BY daily_entry_id
      ) cm ON cm.daily_entry_id = dse.id
      WHERE (dse.Active = 1 OR dse.Active IS NULL)
        AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
      ORDER BY DATE(dse.entry_date) DESC, dse.id DESC`,
    [ctx.startDate, ctx.endDate, ...pf.params]
  );

  const formatted = rows.map((r) => {
    const fuelSales = round2(r.fuel_sales);
    const lubeSales = round2(r.lube_sales);
    const totalSales = round2(fuelSales + lubeSales);
    const creditSales = round2(r.credit_sales);
    return {
      entry_date: r.entry_date,
      pump_name: r.pump_name,
      fuel_liters: round2(r.fuel_liters),
      lube_liters: round2(r.lube_liters),
      total_sales: totalSales,
      credit_sales: creditSales,
      net_cash_sales: round2(Math.max(0, totalSales - creditSales)),
      cash_in_hand: round2(r.cash_in_hand)
    };
  });

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'fuel_liters', label: 'Fuel (L)', type: 'liters', align: 'right', total: true },
    { key: 'lube_liters', label: 'Lube (L)', type: 'liters', align: 'right', total: true },
    { key: 'total_sales', label: 'Total Sales', type: 'pkr', align: 'right', total: true },
    { key: 'credit_sales', label: 'Credit Sales', type: 'pkr', align: 'right', total: true },
    { key: 'net_cash_sales', label: 'Net Cash Sales', type: 'pkr', align: 'right', total: true },
    { key: 'cash_in_hand', label: 'Final Cash', type: 'pkr', align: 'right' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Shift Summary',
    subtitle: 'Daily sales volume, gross revenue, credit deductions & closing cash',
    kpis: [
      { label: 'Total Sales', value: totals.total_sales || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Total Volume', value: round2((totals.fuel_liters || 0) + (totals.lube_liters || 0)), format: 'liters', tone: 'emerald' },
      { label: 'Credit Sales', value: totals.credit_sales || 0, format: 'pkr', tone: 'amber' },
      { label: 'Shifts Recorded', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 2. Cash Reconciliation & Variance
async function buildCashReconciliation(ctx) {
  const pf = buildPumpClause('dse', ctx.pumpId);
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(cm.cash_from_previous_day, 0) AS opening_cash,
              COALESCE(cm.other_income, 0) AS other_income,
              COALESCE(cm.cash_from_recovery, 0) AS cash_recovery,
              COALESCE(cm.total_cash_in_hand, 0) AS total_inflow,
              COALESCE(cm.total_cash_outflow, 0) AS total_outflow,
              COALESCE(cm.final_cash_in_hand, 0) AS recorded_cash
            FROM cash_management cm
            INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            WHERE (cm.Active = 1 OR cm.Active IS NULL)
              AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, cm.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(cm.cash_from_previous_day, 0) AS opening_cash,
              0 AS other_income,
              0 AS cash_recovery,
              COALESCE(cm.total_cash_in_hand, 0) AS total_inflow,
              COALESCE(cm.total_cash_outflow, 0) AS total_outflow,
              COALESCE(cm.final_cash_in_hand, 0) AS recorded_cash
            FROM cash_management cm
            INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            WHERE (cm.Active = 1 OR cm.Active IS NULL)
              AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, cm.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    }
  ]);

  const formatted = rows.map((r) => {
    const inflow = round2(r.total_inflow);
    const outflow = round2(r.total_outflow);
    const expected = round2(inflow - outflow);
    const recorded = round2(r.recorded_cash);
    return {
      entry_date: r.entry_date,
      pump_name: r.pump_name,
      opening_cash: round2(r.opening_cash),
      total_inflow: inflow,
      other_income: round2(r.other_income),
      cash_recovery: round2(r.cash_recovery),
      total_outflow: outflow,
      recorded_cash: recorded,
      variance: round2(recorded - expected)
    };
  });

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'opening_cash', label: 'Opening Cash', type: 'pkr', align: 'right' },
    { key: 'total_inflow', label: 'Cash Inflow', type: 'pkr', align: 'right', total: true },
    { key: 'cash_recovery', label: 'Recoveries', type: 'pkr', align: 'right', total: true },
    { key: 'total_outflow', label: 'Total Outflows', type: 'pkr', align: 'right', total: true },
    { key: 'recorded_cash', label: 'Recorded Cash', type: 'pkr', align: 'right' },
    { key: 'variance', label: 'Variance', type: 'pkr', align: 'right', total: true }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Cash Reconciliation & Variance',
    subtitle: 'Daily cash inflows, outflows, recorded closing cash & variance check',
    kpis: [
      { label: 'Total Outflows', value: totals.total_outflow || 0, format: 'pkr', tone: 'rose' },
      { label: 'Cash Recoveries', value: totals.cash_recovery || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Latest Recorded Cash', value: formatted.length ? formatted[0].recorded_cash : 0, format: 'pkr', tone: 'indigo' },
      { label: 'Net Variance', value: totals.variance || 0, format: 'pkr', tone: Math.abs(totals.variance || 0) < 0.01 ? 'emerald' : 'amber' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 3. Payment Mode & Bank Settlement
async function buildPaymentModeSettlement(ctx) {
  const pf = buildPumpClause('dse', ctx.pumpId);
  const settlementLabelExpr = `CASE
                WHEN a.AccountTitle IS NOT NULL AND a.AccountTitle <> '' THEN a.AccountTitle
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'BANK_CARD' THEN 'Bank Card Clearing (1011)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'SHELL_CARD' THEN 'Shell Card Clearing (1012)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'QR_PAY' THEN 'QR Pay Clearing (1013)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'GOVT_SUBSIDY' THEN 'Govt Subsidy Receivable (1120)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'CASH' THEN 'Cash in Hand (1000)'
                ELSE 'Default Clearing GL'
              END`;
  const fallbackSettlementLabelExpr = `CASE
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'BANK_CARD' THEN 'Bank Card Clearing (1011)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'SHELL_CARD' THEN 'Shell Card Clearing (1012)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'QR_PAY' THEN 'QR Pay Clearing (1013)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'GOVT_SUBSIDY' THEN 'Govt Subsidy Receivable (1120)'
                WHEN UPPER(COALESCE(dspm.payment_mode, '')) = 'CASH' THEN 'Cash in Hand (1000)'
                ELSE 'Default Clearing GL'
              END`;
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(dspm.payment_mode, 'CASH') AS payment_mode,
              ${settlementLabelExpr} AS settlement_account,
              COALESCE(dspm.amount, 0) AS gross_amount,
              COALESCE(dspm.service_charges, 0) AS mdr_charges,
              COALESCE(dspm.net_amount, COALESCE(dspm.amount, 0) - COALESCE(dspm.service_charges, 0)) AS net_amount,
              COALESCE(dspm.reference_no, dspm.batch_no, '-') AS reference_no
            FROM daily_sales_payment_modes dspm
            INNER JOIN daily_sales_entries dse ON dse.id = dspm.daily_sale_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            LEFT JOIN accounts a ON a.ID = dspm.bank_account_id
            WHERE (dspm.active = 1 OR dspm.active IS NULL)
              AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, dspm.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(dspm.payment_mode, 'CASH') AS payment_mode,
              ${settlementLabelExpr} AS settlement_account,
              COALESCE(dspm.amount, 0) AS gross_amount,
              COALESCE(dspm.service_charges, 0) AS mdr_charges,
              COALESCE(dspm.net_amount, COALESCE(dspm.amount, 0) - COALESCE(dspm.service_charges, 0)) AS net_amount,
              COALESCE(dspm.reference_no, dspm.batch_no, '-') AS reference_no
            FROM daily_sales_payment_modes dspm
            INNER JOIN daily_sales_entries dse ON dse.id = dspm.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            LEFT JOIN accounts a ON a.ID = dspm.bank_account_id
            WHERE (dspm.active = 1 OR dspm.active IS NULL)
              AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, dspm.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(dspm.payment_mode, 'CASH') AS payment_mode,
              ${fallbackSettlementLabelExpr} AS settlement_account,
              COALESCE(dspm.amount, 0) AS gross_amount,
              0 AS mdr_charges,
              COALESCE(dspm.amount, 0) AS net_amount,
              '-' AS reference_no
            FROM daily_sales_payment_modes dspm
            INNER JOIN daily_sales_entries dse ON dse.id = dspm.daily_sale_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            WHERE DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, dspm.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(dspm.payment_mode, 'CASH') AS payment_mode,
              ${fallbackSettlementLabelExpr} AS settlement_account,
              COALESCE(dspm.amount, 0) AS gross_amount,
              0 AS mdr_charges,
              COALESCE(dspm.amount, 0) AS net_amount,
              '-' AS reference_no
            FROM daily_sales_payment_modes dspm
            INNER JOIN daily_sales_entries dse ON dse.id = dspm.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            WHERE DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, dspm.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    }
  ]);

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    pump_name: r.pump_name,
    payment_mode: r.payment_mode,
    settlement_account: r.settlement_account,
    gross_amount: round2(r.gross_amount),
    mdr_charges: round2(r.mdr_charges),
    net_amount: round2(r.net_amount),
    reference_no: r.reference_no || '-'
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'payment_mode', label: 'Payment Mode', type: 'badge' },
    { key: 'settlement_account', label: 'Settlement Account', type: 'text' },
    { key: 'gross_amount', label: 'Gross Amount', type: 'pkr', align: 'right', total: true },
    { key: 'mdr_charges', label: 'MDR / Charges', type: 'pkr', align: 'right', total: true },
    { key: 'net_amount', label: 'Net Settlement', type: 'pkr', align: 'right', total: true },
    { key: 'reference_no', label: 'Ref / Batch', type: 'text' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Payment Mode & Bank Settlement',
    subtitle: 'POS Card, Shell Card, QR Pay & bank clearing settlements with MDR deductions',
    kpis: [
      { label: 'Gross Collections', value: totals.gross_amount || 0, format: 'pkr', tone: 'indigo' },
      { label: 'MDR / Service Charges', value: totals.mdr_charges || 0, format: 'pkr', tone: 'rose' },
      { label: 'Net Settlements', value: totals.net_amount || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Transactions', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 4. Reserve / Petty Cash Register
async function buildReservePettyCash(ctx) {
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(COALESCE(entry_date, created_at), '%Y-%m-%d') AS entry_date,
              COALESCE(purpose, 'Cash Movement') AS purpose,
              COALESCE(credit, 0) AS cash_in,
              COALESCE(debit, 0) AS cash_out,
              COALESCE(balance, 0) AS running_balance
            FROM cash_in_hand
            WHERE (active = 1 OR active IS NULL)
              AND DATE(COALESCE(entry_date, created_at)) BETWEEN ? AND ?
            ORDER BY id DESC`,
      params: [ctx.startDate, ctx.endDate]
    }
  ]);

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    purpose: r.purpose,
    cash_in: round2(r.cash_in),
    cash_out: round2(r.cash_out),
    running_balance: round2(r.running_balance)
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'purpose', label: 'Purpose / Narrative', type: 'text' },
    { key: 'cash_in', label: 'Cash In (+)', type: 'pkr', align: 'right', total: true },
    { key: 'cash_out', label: 'Cash Out (-)', type: 'pkr', align: 'right', total: true },
    { key: 'running_balance', label: 'Running Balance', type: 'pkr', align: 'right' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Reserve / Petty Cash Register',
    subtitle: 'Safe & head-office Cash in Hand ledger movements',
    kpis: [
      { label: 'Total Cash In', value: totals.cash_in || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Total Cash Out', value: totals.cash_out || 0, format: 'pkr', tone: 'rose' },
      { label: 'Net Movement', value: round2((totals.cash_in || 0) - (totals.cash_out || 0)), format: 'pkr', tone: 'indigo' },
      { label: 'Latest Balance', value: formatted.length ? formatted[0].running_balance : 0, format: 'pkr', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 5. Tank Dip vs. Book (Gain/Loss)
async function buildTankDipVsBook(ctx) {
  const pf = buildPumpClause('ft', ctx.pumpId);
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(COALESCE(pdr.entry_date, pdr.cd), '%Y-%m-%d') AS reading_date,
              COALESCE(pp.name, CONCAT('Pump #', ft.pump_id)) AS pump_name,
              COALESCE(ft.tank_number, CONCAT('Tank #', ft.id)) AS tank_name,
              COALESCE(ft.fuel_type, '-') AS fuel_type,
              COALESCE(pdr.book_stock, ft.current_level, 0) AS book_stock,
              COALESCE(pdr.dip_liters, pdr.volume_liters, 0) AS dip_stock,
              COALESCE(pdr.variance_liters, COALESCE(pdr.dip_liters, pdr.volume_liters, 0) - COALESCE(pdr.book_stock, ft.current_level, 0)) AS variance_liters
            FROM physical_dip_readings pdr
            INNER JOIN fuel_tanks ft ON ft.id = pdr.tank_id
            LEFT JOIN petrol_pumps pp ON pp.id = ft.pump_id
            WHERE DATE(COALESCE(pdr.entry_date, pdr.cd)) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(COALESCE(pdr.entry_date, pdr.cd)) DESC, pdr.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS reading_date,
              COALESCE(pp.name, CONCAT('Pump #', ft.pump_id)) AS pump_name,
              COALESCE(ft.tank_number, CONCAT('Tank #', ft.id)) AS tank_name,
              COALESCE(ft.fuel_type, '-') AS fuel_type,
              COALESCE(ft.current_level, 0) AS book_stock,
              COALESCE(ft.current_level, 0) AS dip_stock,
              0 AS variance_liters
            FROM fuel_tanks ft
            LEFT JOIN petrol_pumps pp ON pp.id = ft.pump_id
            WHERE (ft.Active = 1 OR ft.Active IS NULL)${pf.sql}
            ORDER BY ft.pump_id, ft.id`,
      params: [...pf.params]
    }
  ]);

  const formatted = rows.map((r) => {
    const v = round2(r.variance_liters);
    return {
      reading_date: r.reading_date,
      pump_name: r.pump_name,
      tank_name: r.tank_name,
      fuel_type: r.fuel_type,
      book_stock: round2(r.book_stock),
      dip_stock: round2(r.dip_stock),
      variance_liters: v,
      status: Math.abs(v) < 0.01 ? 'Matched' : (v > 0 ? 'Gain' : 'Loss')
    };
  });

  const columns = [
    { key: 'reading_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'tank_name', label: 'Tank', type: 'text' },
    { key: 'fuel_type', label: 'Fuel Grade', type: 'badge' },
    { key: 'book_stock', label: 'Book Stock (L)', type: 'liters', align: 'right', total: true },
    { key: 'dip_stock', label: 'Dip Stock (L)', type: 'liters', align: 'right', total: true },
    { key: 'variance_liters', label: 'Gain / Loss (L)', type: 'liters', align: 'right', total: true },
    { key: 'status', label: 'Status', type: 'badge' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Tank Dip vs. Book (Gain/Loss)',
    subtitle: 'Physical dip calibration compared against book inventory',
    kpis: [
      { label: 'Total Book Stock', value: totals.book_stock || 0, format: 'liters', tone: 'indigo' },
      { label: 'Total Dip Stock', value: totals.dip_stock || 0, format: 'liters', tone: 'emerald' },
      { label: 'Net Gain / Loss', value: totals.variance_liters || 0, format: 'liters', tone: (totals.variance_liters || 0) < 0 ? 'rose' : 'emerald' },
      { label: 'Readings', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 6. Tanker Unloading & Delivery Chalan
async function buildTankerUnloading(ctx) {
  const pf = buildPumpClause('rfp', ctx.pumpId);
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(COALESCE(rfp.purchase_date, rfp.cd), '%Y-%m-%d') AS purchase_date,
              COALESCE(pp.name, CONCAT('Pump #', rfp.pump_id)) AS pump_name,
              COALESCE(fs.name, rfp.supplier_name, 'OMC Supplier') AS supplier_name,
              COALESCE(rfp.fuel_type, '-') AS fuel_type,
              COALESCE(rfp.invoice_number, rfp.chalan_no, '-') AS chalan_no,
              COALESCE(rfp.quantity_liters, rfp.quantity, 0) AS quantity_liters,
              COALESCE(rfp.unit_price, rfp.rate_per_liter, 0) AS unit_rate,
              COALESCE(rfp.total_amount, 0) AS total_amount
            FROM retail_fuel_purchases rfp
            LEFT JOIN petrol_pumps pp ON pp.id = rfp.pump_id
            LEFT JOIN fuel_suppliers fs ON fs.id = rfp.fuel_supplier_id
            WHERE (rfp.active = 1 OR rfp.active IS NULL)
              AND DATE(COALESCE(rfp.purchase_date, rfp.cd)) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(COALESCE(rfp.purchase_date, rfp.cd)) DESC, rfp.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(ib.entry_date, '%Y-%m-%d') AS purchase_date,
              COALESCE(pp.name, CONCAT('Pump #', ib.pump_id)) AS pump_name,
              'Inventory Batch' AS supplier_name,
              COALESCE(ib.fuel_type, '-') AS fuel_type,
              CONCAT(COALESCE(ib.reference_type, 'BATCH'), '-', COALESCE(ib.reference_id, ib.id)) AS chalan_no,
              COALESCE(ib.initial_qty, 0) AS quantity_liters,
              COALESCE(ib.cost_per_liter, 0) AS unit_rate,
              COALESCE(ib.original_qty, 0) * COALESCE(ib.cost_per_liter, 0) AS total_amount
            FROM inventory_batches ib
            LEFT JOIN petrol_pumps pp ON pp.id = ib.pump_id
            WHERE ib.reference_type = 'PURCHASE'
              AND DATE(ib.entry_date) BETWEEN ? AND ?${ctx.pumpId ? ' AND ib.pump_id = ?' : ''}
            ORDER BY DATE(ib.entry_date) DESC, ib.id DESC`,
      params: ctx.pumpId ? [ctx.startDate, ctx.endDate, ctx.pumpId] : [ctx.startDate, ctx.endDate]
    }
  ]);

  const formatted = rows.map((r) => ({
    purchase_date: r.purchase_date,
    pump_name: r.pump_name,
    supplier_name: r.supplier_name,
    fuel_type: r.fuel_type,
    chalan_no: r.chalan_no || '-',
    quantity_liters: round2(r.quantity_liters),
    unit_rate: round2(r.unit_rate),
    total_amount: round2(r.total_amount)
  }));

  const columns = [
    { key: 'purchase_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'supplier_name', label: 'Supplier / OMC', type: 'text' },
    { key: 'fuel_type', label: 'Fuel Grade', type: 'badge' },
    { key: 'chalan_no', label: 'Invoice / Chalan', type: 'text' },
    { key: 'quantity_liters', label: 'Qty (L)', type: 'liters', align: 'right', total: true },
    { key: 'unit_rate', label: 'Rate / L', type: 'pkr', align: 'right' },
    { key: 'total_amount', label: 'Total Amount', type: 'pkr', align: 'right', total: true }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Tanker Unloading & Delivery Chalan',
    subtitle: 'Fuel tanker deliveries, chalan references & landed cost register',
    kpis: [
      { label: 'Total Deliveries', value: formatted.length, format: 'number', tone: 'slate' },
      { label: 'Total Volume', value: totals.quantity_liters || 0, format: 'liters', tone: 'emerald' },
      { label: 'Total Value', value: totals.total_amount || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Avg Cost / L', value: (totals.quantity_liters || 0) > 0 ? round2(totals.total_amount / totals.quantity_liters) : 0, format: 'pkr', tone: 'amber' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 7. Low-Stock & Reorder Forecast
async function buildLowStockForecast(ctx) {
  const pf = buildPumpClause('ft', ctx.pumpId);
  const tanks = await querySafe(
    `SELECT
        ft.id,
        ft.pump_id,
        COALESCE(pp.name, CONCAT('Pump #', ft.pump_id)) AS pump_name,
        COALESCE(ft.tank_number, CONCAT('Tank #', ft.id)) AS tank_name,
        COALESCE(ft.fuel_type, '-') AS fuel_type,
        COALESCE(ft.capacity, 0) AS capacity,
        COALESCE(ft.current_level, 0) AS current_level,
        COALESCE(ft.low_alert_level, 0) AS low_alert_level
      FROM fuel_tanks ft
      LEFT JOIN petrol_pumps pp ON pp.id = ft.pump_id
      WHERE (ft.Active = 1 OR ft.Active IS NULL)${pf.sql}
      ORDER BY ft.pump_id, ft.id`,
    pf.params
  );

  const avgSalesRows = await querySafe(
    `SELECT
        dse.pump_id,
        LOWER(TRIM(COALESCE(n.nozzle_type, ''))) AS fuel_key,
        COALESCE(SUM(nr.total_sold), 0) / 7 AS avg_daily_sale
      FROM nozzle_readings nr
      INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
      LEFT JOIN nozzles n ON n.id = nr.nozzle_id
      WHERE (nr.Active = 1 OR nr.Active IS NULL)
        AND DATE(dse.entry_date) >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)
      GROUP BY dse.pump_id, LOWER(TRIM(COALESCE(n.nozzle_type, '')))`
  );

  const avgMap = new Map();
  for (const r of avgSalesRows) {
    avgMap.set(`${r.pump_id}:${r.fuel_key}`, round2(r.avg_daily_sale));
  }

  const formatted = tanks.map((t) => {
    const cap = round2(t.capacity);
    const cur = round2(t.current_level);
    const fillPct = cap > 0 ? round2((cur / cap) * 100) : 0;
    const avgDaily = avgMap.get(`${t.pump_id}:${String(t.fuel_type || '').trim().toLowerCase()}`) || 0;
    const daysCover = avgDaily > 0 ? round2(cur / avgDaily) : 0;
    const lowAlert = round2(t.low_alert_level);
    const status = (lowAlert > 0 && cur <= lowAlert) || fillPct < 20
      ? 'Critical Reorder'
      : (fillPct < 40 ? 'Low Stock' : 'Healthy');
    return {
      pump_name: t.pump_name,
      tank_name: t.tank_name,
      fuel_type: t.fuel_type,
      capacity: cap,
      current_level: cur,
      fill_pct: fillPct,
      avg_daily_sale: avgDaily,
      days_cover: daysCover,
      status
    };
  });

  const columns = [
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'tank_name', label: 'Tank', type: 'text' },
    { key: 'fuel_type', label: 'Fuel Grade', type: 'badge' },
    { key: 'capacity', label: 'Capacity (L)', type: 'liters', align: 'right', total: true },
    { key: 'current_level', label: 'Current Stock (L)', type: 'liters', align: 'right', total: true },
    { key: 'fill_pct', label: 'Fill %', type: 'percent', align: 'right' },
    { key: 'avg_daily_sale', label: '7D Avg/Day (L)', type: 'liters', align: 'right', total: true },
    { key: 'status', label: 'Reorder Status', type: 'badge' }
  ];
  const totals = computeTotals(formatted, columns);
  const lowCount = formatted.filter((r) => r.status !== 'Healthy').length;
  return {
    title: 'Low-Stock & Reorder Forecast',
    subtitle: 'Live tank levels, 7-day average burn rate & reorder alerts',
    kpis: [
      { label: 'Active Tanks', value: formatted.length, format: 'number', tone: 'slate' },
      { label: 'Total Stock', value: totals.current_level || 0, format: 'liters', tone: 'indigo' },
      { label: 'Total Capacity', value: totals.capacity || 0, format: 'liters', tone: 'emerald' },
      { label: 'Low / Critical Tanks', value: lowCount, format: 'number', tone: lowCount > 0 ? 'rose' : 'emerald' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 8. Lube / Mobile Oil Stock & Margin
async function buildLubeStockMargin(ctx) {
  const pf = buildPumpClause('dse', ctx.pumpId);
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              COALESCE(lp.brand, 'Mobile Oil') AS brand,
              COALESCE(mo.container_type, 'Can') AS container_type,
              COALESCE(mo.liters_sold, 0) AS liters_sold,
              COALESCE(mo.total_amount, 0) AS sales_amount
            FROM mobile_oil_cash_sales mo
            INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            LEFT JOIN lube_products lp ON lp.id = mo.lube_product_id
            WHERE (mo.Active = 1 OR mo.Active IS NULL)
              AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, mo.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    },
    {
      sql: `SELECT
              DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
              'Mobile Oil' AS brand,
              'Can' AS container_type,
              COALESCE(mo.liters_sold, 0) AS liters_sold,
              COALESCE(mo.total_amount, 0) AS sales_amount
            FROM mobile_oil_cash_sales mo
            INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
            WHERE (mo.Active = 1 OR mo.Active IS NULL)
              AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
            ORDER BY DATE(dse.entry_date) DESC, mo.id DESC`,
      params: [ctx.startDate, ctx.endDate, ...pf.params]
    }
  ]);

  const stockRows = await querySafe(
    `SELECT COALESCE(SUM(remaining_qty), 0) AS rem_qty
      FROM inventory_batches
      WHERE LOWER(TRIM(COALESCE(fuel_type, ''))) LIKE '%mobile%' OR LOWER(TRIM(COALESCE(fuel_type, ''))) LIKE '%lube%'`
  );
  const remLubeStock = round2(stockRows[0]?.rem_qty || 0);

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    pump_name: r.pump_name,
    brand: r.brand,
    container_type: r.container_type,
    liters_sold: round2(r.liters_sold),
    sales_amount: round2(r.sales_amount),
    avg_rate: (Number(r.liters_sold) || 0) > 0 ? round2(Number(r.sales_amount) / Number(r.liters_sold)) : 0
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'brand', label: 'Lube Brand / Product', type: 'text' },
    { key: 'container_type', label: 'Pack', type: 'badge' },
    { key: 'liters_sold', label: 'Sold (L)', type: 'liters', align: 'right', total: true },
    { key: 'avg_rate', label: 'Rate / L', type: 'pkr', align: 'right' },
    { key: 'sales_amount', label: 'Sales Amount', type: 'pkr', align: 'right', total: true }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Lube / Mobile Oil Stock & Margin',
    subtitle: 'Lubricant sales breakdown & remaining inventory batch stock',
    kpis: [
      { label: 'Lube Sales', value: totals.sales_amount || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Lube Sold', value: totals.liters_sold || 0, format: 'liters', tone: 'emerald' },
      { label: 'Remaining Lube Stock', value: remLubeStock, format: 'liters', tone: 'amber' },
      { label: 'Sales Entries', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 9. Nozzle Meter Audit
async function buildNozzleMeterAudit(ctx) {
  const pf = buildPumpClause('dse', ctx.pumpId);
  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
        COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
        COALESCE(n.nozzle_number, CONCAT('N-', nr.nozzle_id)) AS nozzle_number,
        COALESCE(n.nozzle_type, '-') AS fuel_type,
        COALESCE(nr.opening_digital_reading, 0) AS digital_opening,
        COALESCE(nr.closing_digital_reading, 0) AS digital_closing,
        COALESCE(nr.total_sold, 0) AS digital_sold,
        COALESCE(nr.closing_mechanical_reading, 0) - COALESCE(nr.opening_mechanical_reading, 0) AS mech_sold,
        COALESCE(nr.sales_amount, 0) AS sales_amount
      FROM nozzle_readings nr
      INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
      LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
      LEFT JOIN nozzles n ON n.id = nr.nozzle_id
      WHERE (nr.Active = 1 OR nr.Active IS NULL)
        AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
      ORDER BY DATE(dse.entry_date) DESC, nr.id DESC`,
    [ctx.startDate, ctx.endDate, ...pf.params]
  );

  const formatted = rows.map((r) => {
    const dig = round2(r.digital_sold);
    const mech = round2(r.mech_sold);
    return {
      entry_date: r.entry_date,
      pump_name: r.pump_name,
      nozzle_number: r.nozzle_number,
      fuel_type: r.fuel_type,
      digital_opening: round2(r.digital_opening),
      digital_closing: round2(r.digital_closing),
      digital_sold: dig,
      meter_delta: round2(dig - mech),
      sales_amount: round2(r.sales_amount)
    };
  });

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'nozzle_number', label: 'Nozzle', type: 'text' },
    { key: 'fuel_type', label: 'Grade', type: 'badge' },
    { key: 'digital_opening', label: 'Opening', type: 'liters', align: 'right' },
    { key: 'digital_closing', label: 'Closing', type: 'liters', align: 'right' },
    { key: 'digital_sold', label: 'Sold (L)', type: 'liters', align: 'right', total: true },
    { key: 'meter_delta', label: 'Dig vs Mech', type: 'liters', align: 'right', total: true },
    { key: 'sales_amount', label: 'Sales Amount', type: 'pkr', align: 'right', total: true }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Nozzle Meter Audit',
    subtitle: 'Digital vs. mechanical meter readings & variance audit per nozzle',
    kpis: [
      { label: 'Total Liters Sold', value: totals.digital_sold || 0, format: 'liters', tone: 'emerald' },
      { label: 'Total Meter Sales', value: totals.sales_amount || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Net Dig-Mech Delta', value: totals.meter_delta || 0, format: 'liters', tone: Math.abs(totals.meter_delta || 0) < 0.01 ? 'emerald' : 'amber' },
      { label: 'Nozzle Readings', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 10. Shift & Attendant Performance
async function buildShiftAttendantPerf(ctx) {
  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(s.shift_date, '%Y-%m-%d') AS shift_date,
        COALESCE(s.shift_name, 'Morning') AS shift_name,
        COALESCE(u.username, CONCAT('Manager #', s.manager_id)) AS manager_name,
        COALESCE(s.total_fuel_sold_, 0) AS total_fuel_sold,
        COALESCE(s.total_sales_amount, 0) AS total_sales_amount,
        COALESCE(s.status, 'CLOSED') AS status
      FROM shifts s
      LEFT JOIN users u ON u.id = s.manager_id
      WHERE (s.Active = 1 OR s.Active IS NULL)
        AND DATE(s.shift_date) BETWEEN ? AND ?
      ORDER BY DATE(s.shift_date) DESC, s.id DESC`,
    [ctx.startDate, ctx.endDate]
  );

  const formatted = rows.map((r) => ({
    shift_date: r.shift_date,
    shift_name: r.shift_name,
    manager_name: r.manager_name,
    total_fuel_sold: round2(r.total_fuel_sold),
    total_sales_amount: round2(r.total_sales_amount),
    status: r.status
  }));

  const columns = [
    { key: 'shift_date', label: 'Shift Date', type: 'text' },
    { key: 'shift_name', label: 'Shift', type: 'badge' },
    { key: 'manager_name', label: 'Manager / Attendant', type: 'text' },
    { key: 'total_fuel_sold', label: 'Fuel Sold (L)', type: 'liters', align: 'right', total: true },
    { key: 'total_sales_amount', label: 'Sales Amount', type: 'pkr', align: 'right', total: true },
    { key: 'status', label: 'Status', type: 'badge' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Shift & Attendant Performance',
    subtitle: 'Shift-wise fuel throughput and revenue by shift manager',
    kpis: [
      { label: 'Total Shifts', value: formatted.length, format: 'number', tone: 'slate' },
      { label: 'Total Fuel Sold', value: totals.total_fuel_sold || 0, format: 'liters', tone: 'emerald' },
      { label: 'Total Revenue', value: totals.total_sales_amount || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Avg / Shift', value: formatted.length > 0 ? round2((totals.total_sales_amount || 0) / formatted.length) : 0, format: 'pkr', tone: 'amber' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 11. Customer Aging (0-7 / 8-15 / 16-30 / 31-60 / 60+d)
async function buildCustomerAging(ctx) {
  const rows = await querySafe(
    `SELECT
        fsc.customer_id,
        COALESCE(fsc.customer_name, CONCAT('Customer #', fsc.customer_id)) AS customer_name,
        COALESCE(fsc.phone_number, '-') AS phone,
        COALESCE(SUM(CASE WHEN DATEDIFF(CURDATE(), DATE(cl.entry_date)) <= 7 THEN cl.debit - cl.credit ELSE 0 END), 0) AS b_0_7,
        COALESCE(SUM(CASE WHEN DATEDIFF(CURDATE(), DATE(cl.entry_date)) BETWEEN 8 AND 15 THEN cl.debit - cl.credit ELSE 0 END), 0) AS b_8_15,
        COALESCE(SUM(CASE WHEN DATEDIFF(CURDATE(), DATE(cl.entry_date)) BETWEEN 16 AND 30 THEN cl.debit - cl.credit ELSE 0 END), 0) AS b_16_30,
        COALESCE(SUM(CASE WHEN DATEDIFF(CURDATE(), DATE(cl.entry_date)) BETWEEN 31 AND 60 THEN cl.debit - cl.credit ELSE 0 END), 0) AS b_31_60,
        COALESCE(SUM(CASE WHEN DATEDIFF(CURDATE(), DATE(cl.entry_date)) > 60 THEN cl.debit - cl.credit ELSE 0 END), 0) AS b_60_plus,
        COALESCE(SUM(cl.debit - cl.credit), 0) AS net_balance
      FROM fuel_station_customer fsc
      LEFT JOIN customer_ledger cl ON cl.customer_id = fsc.customer_id AND (cl.Active = 1 OR cl.Active IS NULL)
      WHERE (fsc.Active = 1 OR fsc.Active IS NULL)
      GROUP BY fsc.customer_id, fsc.customer_name, fsc.phone_number
      HAVING net_balance > 0.01
      ORDER BY net_balance DESC`
  );

  const formatted = rows.map((r) => ({
    customer_name: r.customer_name,
    phone: r.phone,
    b_0_7: round2(Math.max(0, r.b_0_7)),
    b_8_15: round2(Math.max(0, r.b_8_15)),
    b_16_30: round2(Math.max(0, r.b_16_30)),
    b_31_60: round2(Math.max(0, r.b_31_60)),
    b_60_plus: round2(Math.max(0, r.b_60_plus)),
    net_balance: round2(r.net_balance)
  }));

  const columns = [
    { key: 'customer_name', label: 'Customer', type: 'text' },
    { key: 'phone', label: 'Phone', type: 'text' },
    { key: 'b_0_7', label: '0–7d', type: 'pkr', align: 'right', total: true },
    { key: 'b_8_15', label: '8–15d', type: 'pkr', align: 'right', total: true },
    { key: 'b_16_30', label: '16–30d', type: 'pkr', align: 'right', total: true },
    { key: 'b_31_60', label: '31–60d', type: 'pkr', align: 'right', total: true },
    { key: 'b_60_plus', label: '60+d', type: 'pkr', align: 'right', total: true },
    { key: 'net_balance', label: 'Total Due', type: 'pkr', align: 'right', total: true }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Customer Aging (0–7 / 8–15 / 16–30 / 31–60 / 60+d)',
    subtitle: 'Outstanding credit receivables grouped by overdue age bucket',
    kpis: [
      { label: 'Total Receivables', value: totals.net_balance || 0, format: 'pkr', tone: 'indigo' },
      { label: '0–15 Days', value: round2((totals.b_0_7 || 0) + (totals.b_8_15 || 0)), format: 'pkr', tone: 'emerald' },
      { label: '31+ Days Overdue', value: round2((totals.b_31_60 || 0) + (totals.b_60_plus || 0)), format: 'pkr', tone: 'rose' },
      { label: 'Active Debtors', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 12. Customer SOA / Ledger
async function buildCustomerSoa(ctx) {
  const custClause = ctx.customerId ? ' AND cl.customer_id = ?' : '';
  const params = ctx.customerId
    ? [ctx.startDate, ctx.endDate, ctx.customerId]
    : [ctx.startDate, ctx.endDate];

  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(cl.entry_date, '%Y-%m-%d') AS entry_date,
        COALESCE(fsc.customer_name, CONCAT('Customer #', cl.customer_id)) AS customer_name,
        COALESCE(cl.ref_type, 'LEDGER') AS ref_type,
        COALESCE(cl.purpose, '-') AS description,
        COALESCE(cl.debit, 0) AS debit,
        COALESCE(cl.credit, 0) AS credit,
        COALESCE(cl.balance, 0) AS balance
      FROM customer_ledger cl
      LEFT JOIN fuel_station_customer fsc ON fsc.customer_id = cl.customer_id
      WHERE (cl.Active = 1 OR cl.Active IS NULL)
        AND DATE(cl.entry_date) BETWEEN ? AND ?${custClause}
      ORDER BY DATE(cl.entry_date) DESC, cl.id DESC`,
    params
  );

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    customer_name: r.customer_name,
    ref_type: r.ref_type,
    description: r.description,
    debit: round2(r.debit),
    credit: round2(r.credit),
    balance: round2(r.balance)
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'customer_name', label: 'Customer', type: 'text' },
    { key: 'ref_type', label: 'Type', type: 'badge' },
    { key: 'description', label: 'Description', type: 'text' },
    { key: 'debit', label: 'Debit (+)', type: 'pkr', align: 'right', total: true },
    { key: 'credit', label: 'Credit (-)', type: 'pkr', align: 'right', total: true },
    { key: 'balance', label: 'Running Bal.', type: 'pkr', align: 'right' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Customer SOA / Ledger',
    subtitle: 'Statement of Account showing credit sales, recoveries & running balance',
    kpis: [
      { label: 'Total Debits', value: totals.debit || 0, format: 'pkr', tone: 'amber' },
      { label: 'Total Credits', value: totals.credit || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Net Period Change', value: round2((totals.debit || 0) - (totals.credit || 0)), format: 'pkr', tone: 'indigo' },
      { label: 'Ledger Entries', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 13. Credit Limit & Overdue Alerts
async function buildCreditLimitAlerts(ctx) {
  const rows = await querySafe(
    `SELECT
        fsc.customer_id,
        COALESCE(fsc.customer_name, CONCAT('Customer #', fsc.customer_id)) AS customer_name,
        COALESCE(fsc.phone_number, '-') AS phone,
        COALESCE(fsc.credit_limit, 0) AS credit_limit,
        COALESCE(SUM(cl.debit - cl.credit), fsc.Previous_Dues, 0) AS net_balance
      FROM fuel_station_customer fsc
      LEFT JOIN customer_ledger cl ON cl.customer_id = fsc.customer_id AND (cl.Active = 1 OR cl.Active IS NULL)
      WHERE (fsc.Active = 1 OR fsc.Active IS NULL)
      GROUP BY fsc.customer_id, fsc.customer_name, fsc.phone_number, fsc.credit_limit, fsc.Previous_Dues
      ORDER BY net_balance DESC`
  );

  const formatted = rows.map((r) => {
    const net = round2(r.net_balance);
    const due = Math.max(0, net);
    const adv = Math.max(0, -net);
    const limit = round2(r.credit_limit);
    const util = limit > 0 ? round2((due / limit) * 100) : 0;
    const status = limit > 0 && due > limit ? 'Over Limit' : (util >= 80 ? 'Near Limit' : (adv > 0 ? 'Advance Credit' : 'Normal'));
    return {
      customer_name: r.customer_name,
      phone: r.phone,
      credit_limit: limit,
      current_due: due,
      advance_balance: adv,
      utilization_pct: util,
      status
    };
  });

  const columns = [
    { key: 'customer_name', label: 'Customer', type: 'text' },
    { key: 'phone', label: 'Phone', type: 'text' },
    { key: 'credit_limit', label: 'Credit Limit', type: 'pkr', align: 'right', total: true },
    { key: 'current_due', label: 'Current Due', type: 'pkr', align: 'right', total: true },
    { key: 'advance_balance', label: 'Advance Bal.', type: 'pkr', align: 'right', total: true },
    { key: 'utilization_pct', label: 'Utilization %', type: 'percent', align: 'right' },
    { key: 'status', label: 'Alert Status', type: 'badge' }
  ];
  const totals = computeTotals(formatted, columns);
  const overCount = formatted.filter((r) => r.status === 'Over Limit' || r.status === 'Near Limit').length;
  return {
    title: 'Credit Limit & Overdue Alerts',
    subtitle: 'Customer credit exposure, limit utilization & advance balances',
    kpis: [
      { label: 'Total Dues', value: totals.current_due || 0, format: 'pkr', tone: 'rose' },
      { label: 'Total Advances', value: totals.advance_balance || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Total Credit Limits', value: totals.credit_limit || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Limit Alerts', value: overCount, format: 'number', tone: overCount > 0 ? 'amber' : 'emerald' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 14. Recoveries & Advance Collection
async function buildRecoveriesAdvance(ctx) {
  const pf = ctx.pumpId ? ' AND fscr.station_id = ?' : '';
  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(COALESCE(fscr.recovery_date, fscr.CD), '%Y-%m-%d') AS recovery_date,
        COALESCE(fsc.customer_name, wc.name, CONCAT('Customer #', COALESCE(fscr.customer_id, fscr.ws_customer_id))) AS customer_name,
        COALESCE(fscr.payment_mode, 'Daily Sales Cash') AS payment_mode,
        COALESCE(fscr.amount, 0) AS amount,
        COALESCE(fscr.notes, '-') AS notes
      FROM fuel_station_customer_recoveries fscr
      LEFT JOIN fuel_station_customer fsc ON fsc.customer_id = fscr.customer_id
      LEFT JOIN customers wc ON wc.id = fscr.ws_customer_id
      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
        AND DATE(COALESCE(fscr.recovery_date, fscr.CD)) BETWEEN ? AND ?${pf}
      ORDER BY DATE(COALESCE(fscr.recovery_date, fscr.CD)) DESC, fscr.id DESC`,
    ctx.pumpId ? [ctx.startDate, ctx.endDate, ctx.pumpId] : [ctx.startDate, ctx.endDate]
  );

  const formatted = rows.map((r) => ({
    recovery_date: r.recovery_date,
    customer_name: r.customer_name,
    payment_mode: r.payment_mode,
    amount: round2(r.amount),
    notes: r.notes || '-'
  }));

  const columns = [
    { key: 'recovery_date', label: 'Date', type: 'text' },
    { key: 'customer_name', label: 'Customer', type: 'text' },
    { key: 'payment_mode', label: 'Payment Mode', type: 'badge' },
    { key: 'amount', label: 'Amount Collected', type: 'pkr', align: 'right', total: true },
    { key: 'notes', label: 'Notes', type: 'text' }
  ];
  const totals = computeTotals(formatted, columns);
  const bankTotal = round2(formatted.filter((r) => String(r.payment_mode || '').toLowerCase().includes('bank')).reduce((s, r) => s + r.amount, 0));
  return {
    title: 'Recoveries & Advance Collection',
    subtitle: 'Customer credit recoveries & advance receipts across Cash and Bank',
    kpis: [
      { label: 'Total Collected', value: totals.amount || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Cash Recoveries', value: round2((totals.amount || 0) - bankTotal), format: 'pkr', tone: 'indigo' },
      { label: 'Bank Recoveries', value: bankTotal, format: 'pkr', tone: 'amber' },
      { label: 'Receipts', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 15. OMC Purchase Register
async function buildOmcPurchaseRegister(ctx) {
  return buildTankerUnloading(ctx).then((res) => ({
    ...res,
    title: 'OMC Purchase Register',
    subtitle: 'Fuel & lubricant purchases from Oil Marketing Companies & suppliers'
  }));
}

// 16. Supplier Ledger / Payables / Advance
async function buildSupplierLedger(ctx) {
  const supClause = ctx.supplierId ? ' AND fsl.fuel_supplier_id = ?' : '';
  const params = ctx.supplierId
    ? [ctx.startDate, ctx.endDate, ctx.supplierId]
    : [ctx.startDate, ctx.endDate];

  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(fsl.entry_date, '%Y-%m-%d') AS entry_date,
        COALESCE(fs.name, CONCAT('Supplier #', fsl.fuel_supplier_id)) AS supplier_name,
        COALESCE(fsl.transaction_type, '-') AS transaction_type,
        COALESCE(fsl.payment_mode, '-') AS payment_mode,
        COALESCE(fsl.reference_no, '-') AS reference_no,
        CASE WHEN UPPER(COALESCE(fsl.transaction_type, '')) = 'CREDIT_LIMIT_ADJUST' THEN 0 ELSE COALESCE(fsl.credit_amount, 0) END AS credit_amount,
        CASE WHEN UPPER(COALESCE(fsl.transaction_type, '')) = 'CREDIT_LIMIT_ADJUST' THEN 0 ELSE COALESCE(fsl.debit_amount, 0) END AS debit_amount,
        COALESCE(fsl.advance_balance_after, 0) AS advance_balance_after,
        COALESCE(fsl.payables_balance_after, 0) AS payables_balance_after
      FROM fuel_supplier_ledger fsl
      LEFT JOIN fuel_suppliers fs ON fs.id = fsl.fuel_supplier_id
      WHERE (fsl.active = 1 OR fsl.active IS NULL)
        AND UPPER(COALESCE(fsl.transaction_type, '')) <> 'CREDIT_LIMIT_ADJUST'
        AND DATE(fsl.entry_date) BETWEEN ? AND ?${supClause}
      ORDER BY DATE(fsl.entry_date) DESC, fsl.id DESC`,
    params
  );

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    supplier_name: r.supplier_name,
    transaction_type: r.transaction_type,
    payment_mode: r.payment_mode,
    reference_no: r.reference_no || '-',
    credit_amount: round2(r.credit_amount),
    debit_amount: round2(r.debit_amount),
    advance_balance_after: round2(r.advance_balance_after),
    payables_balance_after: round2(r.payables_balance_after)
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'supplier_name', label: 'Supplier / OMC', type: 'text' },
    { key: 'transaction_type', label: 'Type', type: 'badge' },
    { key: 'payment_mode', label: 'Mode', type: 'text' },
    { key: 'reference_no', label: 'Ref No', type: 'text' },
    { key: 'credit_amount', label: 'Purchases (+)', type: 'pkr', align: 'right', total: true },
    { key: 'debit_amount', label: 'Payments (-)', type: 'pkr', align: 'right', total: true },
    { key: 'payables_balance_after', label: 'Payables Bal.', type: 'pkr', align: 'right' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Supplier Ledger / Payables / Advance',
    subtitle: 'Fuel supplier transaction history, payments & running payables',
    kpis: [
      { label: 'Total Purchases', value: totals.credit_amount || 0, format: 'pkr', tone: 'amber' },
      { label: 'Total Paid', value: totals.debit_amount || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Latest Payables', value: formatted.length ? formatted[0].payables_balance_after : 0, format: 'pkr', tone: 'rose' },
      { label: 'Transactions', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 17. Rate & Margin History
async function buildRateMarginHistory(ctx) {
  const rows = await queryWithFallbacks([
    {
      sql: `SELECT
              DATE_FORMAT(COALESCE(fr.effective_date, fr.cd), '%Y-%m-%d') AS rate_date,
              COALESCE(ft.name, fr.fuel_type, CONCAT('Fuel #', fr.fuel_type_id)) AS fuel_type,
              COALESCE(fr.rate_per_liter, fr.rate, 0) AS selling_rate
            FROM fuel_rates fr
            LEFT JOIN fuel_types ft ON ft.id = fr.fuel_type_id
            WHERE (fr.Active = 1 OR fr.Active IS NULL)
              AND DATE(COALESCE(fr.effective_date, fr.cd)) BETWEEN ? AND ?
            ORDER BY DATE(COALESCE(fr.effective_date, fr.cd)) DESC, fr.id DESC`,
      params: [ctx.startDate, ctx.endDate]
    },
    {
      sql: `SELECT
              DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS rate_date,
              COALESCE(ft.name, CONCAT('Fuel #', fr.fuel_type_id)) AS fuel_type,
              COALESCE(fr.rate_per_liter, 0) AS selling_rate
            FROM fuel_rates fr
            LEFT JOIN fuel_types ft ON ft.id = fr.fuel_type_id
            ORDER BY fr.id DESC LIMIT 50`,
      params: []
    }
  ]);

  const formatted = rows.map((r) => ({
    rate_date: r.rate_date,
    fuel_type: r.fuel_type,
    selling_rate: round2(r.selling_rate)
  }));

  const columns = [
    { key: 'rate_date', label: 'Effective Date', type: 'text' },
    { key: 'fuel_type', label: 'Fuel Grade', type: 'badge' },
    { key: 'selling_rate', label: 'Selling Rate (PKR/L)', type: 'pkr', align: 'right' }
  ];
  return {
    title: 'Rate & Margin History',
    subtitle: 'Historical OGRA / station retail fuel rate changes',
    kpis: [
      { label: 'Rate Updates', value: formatted.length, format: 'number', tone: 'slate' },
      { label: 'Highest Rate', value: formatted.length ? Math.max(...formatted.map((r) => r.selling_rate)) : 0, format: 'pkr', tone: 'indigo' },
      { label: 'Lowest Rate', value: formatted.length ? Math.min(...formatted.map((r) => r.selling_rate)) : 0, format: 'pkr', tone: 'emerald' },
      { label: 'Grades Tracked', value: new Set(formatted.map((r) => r.fuel_type)).size, format: 'number', tone: 'amber' }
    ],
    columns,
    rows: formatted,
    totals: {}
  };
}

// 18. Multi-Step P&L (Fuel + Lube)
async function buildMultiStepPnl(ctx) {
  const rows = await querySafe(
    `SELECT
        ga.account_code,
        ga.account_name,
        ga.account_type,
        COALESCE(SUM(gjl.debit), 0) AS total_debit,
        COALESCE(SUM(gjl.credit), 0) AS total_credit
      FROM gl_journal_lines gjl
      INNER JOIN gl_journals gj ON gj.id = gjl.journal_id
      INNER JOIN gl_accounts ga ON ga.id = gjl.account_id
      WHERE ga.account_type IN ('REVENUE', 'EXPENSE', 'COGS')
        AND DATE(gj.entry_date) BETWEEN ? AND ?
      GROUP BY ga.account_code, ga.account_name, ga.account_type
      ORDER BY ga.account_code ASC`,
    [ctx.startDate, ctx.endDate]
  );

  let revenue = 0;
  let cogs = 0;
  let opex = 0;
  const formatted = rows.map((r) => {
    const type = String(r.account_type || '').toUpperCase();
    const net = type === 'REVENUE'
      ? round2(Number(r.total_credit) - Number(r.total_debit))
      : round2(Number(r.total_debit) - Number(r.total_credit));
    if (type === 'REVENUE') revenue = round2(revenue + net);
    else if (type === 'COGS' || String(r.account_code || '').startsWith('5')) cogs = round2(cogs + net);
    else opex = round2(opex + net);
    return {
      account_code: r.account_code,
      account_name: r.account_name,
      account_type: type,
      amount: net
    };
  });

  const grossProfit = round2(revenue - cogs);
  const netProfit = round2(grossProfit - opex);
  const columns = [
    { key: 'account_code', label: 'GL Code', type: 'text' },
    { key: 'account_name', label: 'Account Head', type: 'text' },
    { key: 'account_type', label: 'Category', type: 'badge' },
    { key: 'amount', label: 'Amount (PKR)', type: 'pkr', align: 'right', total: true }
  ];
  return {
    title: 'Multi-Step P&L (Fuel + Lube)',
    subtitle: 'General Ledger Revenue, COGS, Gross Profit & Operating Expenses',
    kpis: [
      { label: 'Total Revenue', value: revenue, format: 'pkr', tone: 'indigo' },
      { label: 'Cost of Goods Sold', value: cogs, format: 'pkr', tone: 'amber' },
      { label: 'Gross Profit', value: grossProfit, format: 'pkr', tone: 'emerald' },
      { label: 'Net Profit', value: netProfit, format: 'pkr', tone: netProfit >= 0 ? 'emerald' : 'rose' }
    ],
    columns,
    rows: formatted,
    totals: { amount: netProfit }
  };
}

// 19. Expense Category (Business vs Personal)
async function buildExpenseCategory(ctx) {
  const pf = buildPumpClause('dse', ctx.pumpId);
  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
        COALESCE(pp.name, CONCAT('Pump #', dse.pump_id)) AS pump_name,
        COALESCE(ec.name, CONCAT('Category #', de.expense_category)) AS category_name,
        CASE WHEN LOWER(COALESCE(ec.name, '')) LIKE '%owner%' OR LOWER(COALESCE(ec.name, '')) LIKE '%personal%' OR LOWER(COALESCE(ec.name, '')) LIKE '%drawing%'
             THEN 'Personal / Drawings' ELSE 'Business Operating' END AS expense_class,
        COALESCE(de.description, '-') AS description,
        COALESCE(de.amount, 0) AS amount
      FROM daily_expenses de
      INNER JOIN cash_management cm ON cm.id = de.cash_management_id AND (cm.Active = 1 OR cm.Active IS NULL)
      INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
      LEFT JOIN petrol_pumps pp ON pp.id = dse.pump_id
      LEFT JOIN expense_categories ec ON ec.id = de.expense_category
      WHERE (de.Active = 1 OR de.Active IS NULL)
        AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}
      ORDER BY DATE(dse.entry_date) DESC, de.id DESC`,
    [ctx.startDate, ctx.endDate, ...pf.params]
  );

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    pump_name: r.pump_name,
    category_name: r.category_name,
    expense_class: r.expense_class,
    description: r.description,
    amount: round2(r.amount)
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'pump_name', label: 'Pump', type: 'text' },
    { key: 'category_name', label: 'Category', type: 'text' },
    { key: 'expense_class', label: 'Class', type: 'badge' },
    { key: 'description', label: 'Description', type: 'text' },
    { key: 'amount', label: 'Amount', type: 'pkr', align: 'right', total: true }
  ];
  const totals = computeTotals(formatted, columns);
  const personal = round2(formatted.filter((r) => r.expense_class === 'Personal / Drawings').reduce((s, r) => s + r.amount, 0));
  return {
    title: 'Expense Category (Business vs Personal)',
    subtitle: 'Operating overhead separated from owner personal drawings',
    kpis: [
      { label: 'Total Expenses', value: totals.amount || 0, format: 'pkr', tone: 'rose' },
      { label: 'Business Operating', value: round2((totals.amount || 0) - personal), format: 'pkr', tone: 'indigo' },
      { label: 'Personal / Drawings', value: personal, format: 'pkr', tone: 'amber' },
      { label: 'Entries', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

// 20. Staff Salary / Attendance / Advance
async function buildStaffSalaryAdvance(ctx) {
  const staffClause = ctx.staffId ? ' AND sas.staff_id = ?' : '';
  const pf = buildPumpClause('dse', ctx.pumpId);
  const rows = await querySafe(
    `SELECT
        DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
        COALESCE(st.name, CONCAT('Staff #', sas.staff_id)) AS staff_name,
        COALESCE(st.designation, '-') AS designation,
        COALESCE(st.salary, 0) AS monthly_salary,
        COALESCE(sas.debit, 0) AS advance_given,
        COALESCE(sas.credit, 0) AS advance_recovered,
        COALESCE(sas.reason, '-') AS reason
      FROM staff_advance_salary sas
      INNER JOIN cash_management cm ON cm.id = sas.cash_management_id AND (cm.Active = 1 OR cm.Active IS NULL)
      INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
      LEFT JOIN staff st ON st.id = sas.staff_id
      WHERE (sas.Active = 1 OR sas.Active IS NULL)
        AND DATE(dse.entry_date) BETWEEN ? AND ?${pf.sql}${staffClause}
      ORDER BY DATE(dse.entry_date) DESC, sas.id DESC`,
    [ctx.startDate, ctx.endDate, ...pf.params, ...(ctx.staffId ? [ctx.staffId] : [])]
  );

  const formatted = rows.map((r) => ({
    entry_date: r.entry_date,
    staff_name: r.staff_name,
    designation: r.designation,
    monthly_salary: round2(r.monthly_salary),
    advance_given: round2(r.advance_given),
    advance_recovered: round2(r.advance_recovered),
    net_advance: round2(Number(r.advance_given) - Number(r.advance_recovered)),
    reason: r.reason || '-'
  }));

  const columns = [
    { key: 'entry_date', label: 'Date', type: 'text' },
    { key: 'staff_name', label: 'Staff Member', type: 'text' },
    { key: 'designation', label: 'Role', type: 'text' },
    { key: 'monthly_salary', label: 'Monthly Salary', type: 'pkr', align: 'right' },
    { key: 'advance_given', label: 'Advance Given', type: 'pkr', align: 'right', total: true },
    { key: 'advance_recovered', label: 'Recovered', type: 'pkr', align: 'right', total: true },
    { key: 'net_advance', label: 'Net Advance', type: 'pkr', align: 'right', total: true },
    { key: 'reason', label: 'Notes', type: 'text' }
  ];
  const totals = computeTotals(formatted, columns);
  return {
    title: 'Staff Salary / Attendance / Advance',
    subtitle: 'Staff salary register, cash advances disbursed & recoveries',
    kpis: [
      { label: 'Advances Given', value: totals.advance_given || 0, format: 'pkr', tone: 'rose' },
      { label: 'Advances Recovered', value: totals.advance_recovered || 0, format: 'pkr', tone: 'emerald' },
      { label: 'Net Outstanding', value: totals.net_advance || 0, format: 'pkr', tone: 'indigo' },
      { label: 'Records', value: formatted.length, format: 'number', tone: 'slate' }
    ],
    columns,
    rows: formatted,
    totals
  };
}

const REPORT_HANDLERS = {
  shift_summary: buildShiftSummary,
  cash_reconciliation: buildCashReconciliation,
  payment_mode_settlement: buildPaymentModeSettlement,
  reserve_petty_cash: buildReservePettyCash,
  tank_dip_vs_book: buildTankDipVsBook,
  tanker_unloading: buildTankerUnloading,
  low_stock_forecast: buildLowStockForecast,
  lube_stock_margin: buildLubeStockMargin,
  nozzle_meter_audit: buildNozzleMeterAudit,
  shift_attendant_perf: buildShiftAttendantPerf,
  customer_aging: buildCustomerAging,
  customer_soa: buildCustomerSoa,
  credit_limit_alerts: buildCreditLimitAlerts,
  recoveries_advance: buildRecoveriesAdvance,
  omc_purchase_register: buildOmcPurchaseRegister,
  supplier_ledger: buildSupplierLedger,
  rate_margin_history: buildRateMarginHistory,
  multi_step_pnl: buildMultiStepPnl,
  expense_category: buildExpenseCategory,
  staff_salary_advance: buildStaffSalaryAdvance
};

exports.getReportsCenterData = async (req, res) => {
  try {
    const today = getTodayStr();
    const reportKey = String(req.query.reportKey || 'shift_summary').trim();
    const handler = REPORT_HANDLERS[reportKey];
    if (!handler) {
      return res.status(400).json({ message: `Unsupported reportKey: ${reportKey}` });
    }

    const startDate = normalizeDateStr(req.query.startDate, today);
    const endDate = normalizeDateStr(req.query.endDate, today);
    const pumpId = parsePositiveInt(req.query.pumpId);
    const customerId = parsePositiveInt(req.query.customerId);
    const staffId = parsePositiveInt(req.query.staffId);
    const supplierId = parsePositiveInt(req.query.supplierId);
    const customerType = req.query.customerType ? String(req.query.customerType).trim() : null;

    const [pumpName, payload] = await Promise.all([
      resolvePumpLabel(pumpId),
      handler({ startDate, endDate, pumpId, customerId, staffId, supplierId, customerType })
    ]);

    return res.status(200).json({
      reportKey,
      dateFrom: startDate,
      dateTo: endDate,
      pumpId,
      pumpName,
      generatedAt: new Date().toISOString(),
      ...payload
    });
  } catch (err) {
    console.error('getReportsCenterData error:', err);
    return res.status(500).json({ message: 'Failed to generate report data', error: err.message });
  }
};

