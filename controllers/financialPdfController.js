const PDFDocument = require('pdfkit');
const db = require('../models/db');

function round2(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
}

function fmtMoney(v) {
  const n = round2(v);
  return n.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtNum(v) {
  const n = round2(v);
  return n.toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function normalizeDate(val, fallback) {
  const s = String(val || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return fallback || new Date().toISOString().slice(0, 10);
}

function formatDateDMY(value) {
  if (!value) return '-';
  const s = String(value).trim();
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`;
  }
  const d = value instanceof Date ? value : new Date(s);
  if (!isNaN(d.getTime())) {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  }
  return s;
}

function formatDateTimeDMY(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  const datePart = formatDateDMY(dt);
  let hours = dt.getHours();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12 || 12;
  const mins = String(dt.getMinutes()).padStart(2, '0');
  return `${datePart}, ${String(hours).padStart(2, '0')}:${mins} ${ampm}`;
}

async function getActivePumpMeta(connection) {
  try {
    const [rows] = await connection.execute(
      `SELECT id, name, location FROM petrol_pumps WHERE (Active = 1 OR Active IS NULL) ORDER BY id ASC LIMIT 1`
    );
    if (rows && rows.length > 0) {
      return {
        id: Number(rows[0].id),
        name: String(rows[0].name || 'Smart Petro').trim(),
        location: String(rows[0].location || '').trim()
      };
    }
  } catch (_) {}
  return { id: null, name: 'Smart Petro', location: '' };
}

async function fetchStatementData(connection, statement, startDate, endDate, asOnDate) {
  if (statement === 'balance-sheet') {
    const [rows] = await connection.execute(
      `SELECT ga.account_type AS type,
              COALESCE(ga.statement_group, CASE WHEN ga.account_type = 'ASSET' THEN 'Current Assets' WHEN ga.account_type = 'LIABILITY' THEN 'Current Liabilities' ELSE 'Equity' END) AS grp,
              ga.account_code AS code, ga.account_name AS name,
              COALESCE(SUM(CASE WHEN gj.id IS NOT NULL AND ga.account_type = 'ASSET' THEN gjl.debit - gjl.credit
                                WHEN gj.id IS NOT NULL AND ga.account_type IN ('LIABILITY','EQUITY') THEN gjl.credit - gjl.debit
                                ELSE 0 END), 0) AS balance
       FROM gl_accounts ga
       LEFT JOIN gl_journal_lines gjl ON ga.id = gjl.account_id
       LEFT JOIN gl_journals gj ON gjl.journal_id = gj.id AND gj.entry_date <= ?
       WHERE (ga.Active = 1 OR ga.Active IS NULL) AND ga.account_type IN ('ASSET','LIABILITY','EQUITY')
       GROUP BY ga.id, ga.account_type, ga.statement_group, ga.account_code, ga.account_name
       ORDER BY ga.account_type DESC, ga.statement_group ASC, ga.account_code ASC`,
      [asOnDate]
    );
    const [[pRow]] = await connection.execute(
      `SELECT COALESCE(SUM(CASE WHEN UPPER(ga.account_type) IN ('REVENUE','INCOME') THEN gjl.credit - gjl.debit ELSE 0 END), 0) AS rev,
              COALESCE(SUM(CASE WHEN UPPER(ga.account_type) IN ('EXPENSE','EXPENSES','COGS') THEN gjl.debit - gjl.credit ELSE 0 END), 0) AS exp
       FROM gl_accounts ga
       JOIN gl_journal_lines gjl ON ga.id = gjl.account_id
       JOIN gl_journals gj ON gjl.journal_id = gj.id
       WHERE gj.entry_date <= ? AND (ga.Active = 1 OR ga.Active IS NULL)`,
      [asOnDate]
    );
    const netProfit = round2((Number(pRow?.rev) || 0) - (Number(pRow?.exp) || 0));
    const tableRows = [];
    let totalAssets = 0;
    let totalLE = 0;

    tableRows.push({ cols: ['', 'ASSETS', '', ''], isSection: true });
    for (const r of rows.filter((x) => x.type === 'ASSET' && Math.abs(Number(x.balance) || 0) > 0.005)) {
      const bal = round2(r.balance);
      totalAssets = round2(totalAssets + bal);
      tableRows.push({ cols: [r.code, r.name, r.grp, `PKR ${fmtMoney(bal)}`] });
    }
    tableRows.push({ cols: ['', 'TOTAL ASSETS', '', `PKR ${fmtMoney(totalAssets)}`], isTotal: true });

    tableRows.push({ cols: ['', 'LIABILITIES & EQUITY', '', ''], isSection: true });
    for (const r of rows.filter((x) => x.type !== 'ASSET' && Math.abs(Number(x.balance) || 0) > 0.005)) {
      const bal = round2(r.balance);
      totalLE = round2(totalLE + bal);
      tableRows.push({ cols: [r.code, r.name, r.grp, `PKR ${fmtMoney(bal)}`] });
    }
    if (Math.abs(netProfit) > 0.005) {
      totalLE = round2(totalLE + netProfit);
      tableRows.push({ cols: ['3999', 'Net Profit / (Loss) for the Period', 'Current Earnings', `PKR ${fmtMoney(netProfit)}`] });
    }
    tableRows.push({ cols: ['', 'TOTAL LIABILITIES & EQUITY', '', `PKR ${fmtMoney(totalLE)}`], isTotal: true });

    const variance = round2(totalAssets - totalLE);
    return {
      title: 'Balance Sheet',
      periodLabel: `As on ${formatDateDMY(asOnDate)}`,
      statusLabel: Math.abs(variance) < 0.01 ? 'Balanced (Variance: PKR 0.00)' : `Variance: PKR ${fmtMoney(variance)}`,
      headers: [
        { label: 'Code', width: 55, align: 'left' },
        { label: 'Account Name', width: 225, align: 'left' },
        { label: 'Group', width: 120, align: 'left' },
        { label: 'Amount (PKR)', width: 123, align: 'right' }
      ],
      rows: tableRows
    };
  }

  if (statement === 'income-statement' || statement === 'profit-loss') {
    const [rows] = await connection.execute(
      `SELECT ga.account_code AS code, ga.account_name AS name, UPPER(ga.account_type) AS type,
              COALESCE(ga.statement_group, ga.account_type) AS grp,
              COALESCE(SUM(CASE WHEN UPPER(ga.account_type) IN ('REVENUE','INCOME') THEN gjl.credit - gjl.debit
                                ELSE gjl.debit - gjl.credit END), 0) AS amount
       FROM gl_accounts ga
       JOIN gl_journal_lines gjl ON ga.id = gjl.account_id
       JOIN gl_journals gj ON gjl.journal_id = gj.id
       WHERE gj.entry_date BETWEEN ? AND ?
         AND (ga.Active = 1 OR ga.Active IS NULL)
         AND UPPER(ga.account_type) IN ('REVENUE','INCOME','EXPENSE','EXPENSES','COGS')
       GROUP BY ga.id, ga.account_code, ga.account_name, ga.account_type, ga.statement_group
       HAVING ABS(amount) > 0.005
       ORDER BY ga.account_code ASC`,
      [startDate, endDate]
    );

    const revRows = rows.filter((r) => ['REVENUE', 'INCOME'].includes(r.type));
    const cogsRows = rows.filter((r) => r.type === 'COGS' || String(r.code).startsWith('5'));
    const expRows = rows.filter((r) => !['REVENUE', 'INCOME', 'COGS'].includes(r.type) && !String(r.code).startsWith('5'));

    const totalRev = round2(revRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const totalCogs = round2(cogsRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const grossProfit = round2(totalRev - totalCogs);
    const totalExp = round2(expRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const netProfit = round2(grossProfit - totalExp);

    const tableRows = [];
    tableRows.push({ cols: ['', 'OPERATING REVENUE', '', ''], isSection: true });
    for (const r of revRows) tableRows.push({ cols: [r.code, r.name, r.grp, `PKR ${fmtMoney(r.amount)}`] });
    tableRows.push({ cols: ['', 'Total Revenue', '', `PKR ${fmtMoney(totalRev)}`], isTotal: true });

    tableRows.push({ cols: ['', 'COST OF GOODS SOLD (COGS)', '', ''], isSection: true });
    for (const r of cogsRows) tableRows.push({ cols: [r.code, r.name, r.grp, `PKR ${fmtMoney(r.amount)}`] });
    tableRows.push({ cols: ['', 'GROSS PROFIT', '', `PKR ${fmtMoney(grossProfit)}`], isTotal: true });

    tableRows.push({ cols: ['', 'OPERATING EXPENSES', '', ''], isSection: true });
    for (const r of expRows) tableRows.push({ cols: [r.code, r.name, r.grp, `PKR ${fmtMoney(r.amount)}`] });
    tableRows.push({ cols: ['', 'Total Operating Expenses', '', `PKR ${fmtMoney(totalExp)}`], isTotal: true });
    tableRows.push({ cols: ['', 'NET PROFIT / (LOSS)', '', `PKR ${fmtMoney(netProfit)}`], isTotal: true });

    return {
      title: statement === 'income-statement' ? 'Income Statement' : 'Profit & Loss Statement (P&L)',
      periodLabel: `${formatDateDMY(startDate)} to ${formatDateDMY(endDate)}`,
      statusLabel: `Net Profit: PKR ${fmtMoney(netProfit)}`,
      headers: [
        { label: 'Code', width: 55, align: 'left' },
        { label: 'Account Name', width: 225, align: 'left' },
        { label: 'Category', width: 120, align: 'left' },
        { label: 'Amount (PKR)', width: 123, align: 'right' }
      ],
      rows: tableRows
    };
  }

  if (statement === 'daily-sales') {
    const [nozzleRows] = await connection.execute(
      `SELECT DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(n.nozzle_type, m.machine_type, 'Fuel') AS fuel_type,
              CONCAT(COALESCE(m.machine_number, CONCAT('M-', m.id)), ' / ', COALESCE(n.nozzle_number, CONCAT('N-', n.id))) AS dispenser_nozzle,
              COALESCE(nr.opening_digital_reading, nr.opening_mechanical_reading, 0) AS opening_reading,
              COALESCE(nr.closing_digital_reading, nr.closing_mechanical_reading, 0) AS closing_reading,
              COALESCE(nr.total_sold, 0) AS liters_sold,
              COALESCE(nr.sales_amount, 0) AS sales_amount
       FROM nozzle_readings nr
       INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
       LEFT JOIN nozzles n ON n.id = nr.nozzle_id
       LEFT JOIN machines m ON m.id = n.machine_id
       WHERE (nr.Active = 1 OR nr.Active IS NULL)
         AND DATE(dse.entry_date) BETWEEN ? AND ?
       ORDER BY dse.entry_date ASC, n.nozzle_type ASC, m.id ASC, n.id ASC`,
      [startDate, endDate]
    );

    const [lubeRows] = await connection.execute(
      `SELECT DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
              COALESCE(SUM(moc.liters_sold), 0) AS liters_sold,
              COALESCE(SUM(moc.total_amount), 0) AS sales_amount
       FROM mobile_oil_cash_sales moc
       INNER JOIN daily_sales_entries dse ON dse.id = moc.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
       WHERE (moc.Active = 1 OR moc.Active IS NULL)
         AND DATE(dse.entry_date) BETWEEN ? AND ?
       GROUP BY DATE_FORMAT(dse.entry_date, '%Y-%m-%d')
       HAVING SUM(COALESCE(moc.liters_sold, 0)) > 0 OR SUM(COALESCE(moc.total_amount, 0)) > 0`,
      [startDate, endDate]
    );

    let totalLiters = 0;
    let totalSales = 0;
    const tableRows = [];

    for (const r of nozzleRows) {
      const liters = round2(r.liters_sold);
      const amt = round2(r.sales_amount);
      const rate = liters > 0 ? round2(amt / liters) : 0;
      totalLiters = round2(totalLiters + liters);
      totalSales = round2(totalSales + amt);
      tableRows.push({
        cols: [
          formatDateDMY(r.entry_date),
          r.fuel_type,
          r.dispenser_nozzle,
          fmtNum(r.opening_reading),
          fmtNum(r.closing_reading),
          `${fmtNum(liters)}`,
          fmtMoney(rate),
          fmtMoney(amt)
        ]
      });
    }

    for (const lr of lubeRows) {
      const liters = round2(lr.liters_sold);
      const amt = round2(lr.sales_amount);
      const rate = liters > 0 ? round2(amt / liters) : 0;
      totalLiters = round2(totalLiters + liters);
      totalSales = round2(totalSales + amt);
      tableRows.push({
        cols: [
          formatDateDMY(lr.entry_date),
          'Mobile Oil',
          'Lube Cash Sales',
          '-',
          '-',
          `${fmtNum(liters)}`,
          fmtMoney(rate),
          fmtMoney(amt)
        ]
      });
    }

    tableRows.push({
      cols: ['', 'TOTAL', '', '', '', `${fmtNum(totalLiters)} L`, '', fmtMoney(totalSales)],
      isTotal: true
    });

    return {
      title: 'Fuel Dispensers Daily Sales Summary',
      periodLabel: `${formatDateDMY(startDate)} to ${formatDateDMY(endDate)}`,
      statusLabel: `Total: ${fmtNum(totalLiters)} L | PKR ${fmtMoney(totalSales)}`,
      headers: [
        { label: 'Date', width: 56, align: 'left' },
        { label: 'Fuel Type', width: 62, align: 'left' },
        { label: 'Dispenser / Nozzle', width: 81, align: 'left' },
        { label: 'Opening', width: 61, align: 'right' },
        { label: 'Closing', width: 61, align: 'right' },
        { label: 'Liters', width: 58, align: 'right' },
        { label: 'Rate/L', width: 52, align: 'right' },
        { label: 'Amount (PKR)', width: 92, align: 'right' }
      ],
      rows: tableRows
    };
  }

  // daily-purchase
  const [rows] = await connection.execute(
    `SELECT DATE_FORMAT(COALESCE(rfp.entry_date, rfp.CD), '%Y-%m-%d') AS purchase_date,
            COALESCE(fs.name, 'Fuel Supplier') AS supplier_name,
            COALESCE(rfp.invoice_no, '-') AS invoice_no,
            COALESCE(rfp.quantity_liters, 0) AS liters,
            COALESCE(rfp.total_amount, 0) AS total_amount
     FROM retail_fuel_purchases rfp
     LEFT JOIN fuel_suppliers fs ON fs.id = COALESCE(rfp.fuel_supplier_id, rfp.supplier_id)
     WHERE (rfp.Active = 1 OR rfp.Active IS NULL)
       AND DATE(COALESCE(rfp.entry_date, rfp.CD)) BETWEEN ? AND ?
     ORDER BY purchase_date DESC, rfp.id DESC`,
    [startDate, endDate]
  );
  const totalAmt = round2(rows.reduce((s, r) => s + Number(r.total_amount || 0), 0));
  const totalLit = round2(rows.reduce((s, r) => s + Number(r.liters || 0), 0));
  const tableRows = rows.map((r) => ({
    cols: [formatDateDMY(r.purchase_date), r.supplier_name, r.invoice_no, `${fmtNum(r.liters)} L`, `PKR ${fmtMoney(r.total_amount)}`]
  }));
  tableRows.push({ cols: ['', 'TOTAL PURCHASES', '', `${fmtNum(totalLit)} L`, `PKR ${fmtMoney(totalAmt)}`], isTotal: true });
  return {
    title: 'Daily Purchase Statement',
    periodLabel: `${formatDateDMY(startDate)} to ${formatDateDMY(endDate)}`,
    statusLabel: `${rows.length} Invoice(s) | Total: PKR ${fmtMoney(totalAmt)}`,
    headers: [
      { label: 'Date', width: 78, align: 'left' },
      { label: 'Supplier / OMC', width: 150, align: 'left' },
      { label: 'Invoice #', width: 85, align: 'left' },
      { label: 'Volume (L)', width: 90, align: 'right' },
      { label: 'Amount (PKR)', width: 120, align: 'right' }
    ],
    rows: tableRows
  };
}

// GET /api/financial-statements/pdf?statement=balance-sheet&asOnDate=YYYY-MM-DD&startDate=...&endDate=...&inline=1
exports.exportFinancialStatementPdf = async (req, res) => {
  let connection;
  try {
    const today = new Date().toISOString().slice(0, 10);
    const statement = String(req.query.statement || 'balance-sheet').trim().toLowerCase();
    const asOnDate = normalizeDate(req.query.asOnDate || req.query.endDate, today);
    const startDate = normalizeDate(req.query.startDate, `${today.slice(0, 7)}-01`);
    const endDate = normalizeDate(req.query.endDate, today);
    const isInline = String(req.query.inline || '') === '1' || String(req.query.inline || '').toLowerCase() === 'true';
    const preparedBy = String(req.query.preparedBy || 'Administrator').trim();
    const rawActualBal = req.query.actualStatementBalance;
    const hasActualStatementBalance = rawActualBal !== undefined && rawActualBal !== null && String(rawActualBal).trim() !== '' && Number.isFinite(Number(rawActualBal));
    const actualStatementBalance = hasActualStatementBalance ? round2(rawActualBal) : null;

    connection = await db.getConnection();
    const [pump, data] = await Promise.all([
      getActivePumpMeta(connection),
      fetchStatementData(connection, statement, startDate, endDate, asOnDate)
    ]);

    const fileDate = statement === 'balance-sheet' ? asOnDate : endDate;
    const filename = `${statement}-${fileDate}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${filename}"`);

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 32, bottom: 10, left: 36, right: 36 },
      bufferPages: true
    });
    doc.pipe(res);

    const leftX = 36;
    const contentWidth = doc.page.width - 72; // 523pt on A4 portrait

    const drawHeader = () => {
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(18).text(pump.name, leftX, 32, { width: 320 });
      let y = doc.y;
      if (pump.location) {
        doc.fillColor('#475569').font('Helvetica').fontSize(10).text(pump.location, leftX, y + 1);
        y = doc.y;
      }
      doc.fillColor('#1e293b').font('Helvetica-Bold').fontSize(13).text(data.title, leftX, y + 4);

      doc.fillColor('#475569').font('Helvetica').fontSize(9)
        .text(`Period: ${data.periodLabel}`, leftX + 310, 34, { width: 213, align: 'right' })
        .text(`Printed: ${formatDateTimeDMY(new Date())}`, leftX + 310, 47, { width: 213, align: 'right' })
        .text(`Prepared By: ${preparedBy}`, leftX + 310, 60, { width: 213, align: 'right' })
        .text(data.statusLabel, leftX + 310, 73, { width: 213, align: 'right' });

      const ruleY = Math.max(doc.y + 8, 92);
      doc.moveTo(leftX, ruleY).lineTo(leftX + contentWidth, ruleY).lineWidth(1.5).strokeColor('#0f172a').stroke();
      return ruleY + 10;
    };

    const drawTableHeader = (y) => {
      doc.rect(leftX, y, contentWidth, 20).fill('#f1f5f9');
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9);
      let x = leftX + 4;
      for (const h of data.headers) {
        doc.text(h.label, x, y + 6, { width: h.width - 8, align: h.align, lineBreak: false });
        x += h.width;
      }
      doc.moveTo(leftX, y + 20).lineTo(leftX + contentWidth, y + 20).lineWidth(0.8).strokeColor('#cbd5e1').stroke();
      return y + 22;
    };

    let curY = drawHeader();
    curY = drawTableHeader(curY);

    for (const row of data.rows) {
      if (curY > doc.page.height - 95) {
        doc.addPage();
        curY = drawHeader();
        curY = drawTableHeader(curY);
      }

      if (row.isSection) {
        doc.rect(leftX, curY, contentWidth, 18).fill('#eef2ff');
        doc.fillColor('#3730a3').font('Helvetica-Bold').fontSize(9)
          .text(row.cols[1] || row.cols[0], leftX + 6, curY + 5, { width: contentWidth - 12, lineBreak: false });
        curY += 20;
        continue;
      }

      if (row.isTotal) {
        doc.rect(leftX, curY, contentWidth, 20).fill('#f8fafc');
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5);
      } else {
        doc.fillColor('#1e293b').font('Helvetica').fontSize(9);
      }

      let x = leftX + 4;
      for (let i = 0; i < data.headers.length; i++) {
        const h = data.headers[i];
        doc.text(String(row.cols[i] ?? ''), x, curY + 5, { width: h.width - 8, align: h.align, lineBreak: false });
        x += h.width;
      }
      doc.moveTo(leftX, curY + 19).lineTo(leftX + contentWidth, curY + 19)
        .lineWidth(row.isTotal ? 1 : 0.4).strokeColor(row.isTotal ? '#334155' : '#e2e8f0').stroke();
      curY += 20;
    }

    // Manager / Owner Sign-off Block on final page
    if (curY > doc.page.height - 110) {
      doc.addPage();
      curY = drawHeader() + 20;
    } else {
      curY += 36;
    }

    const sigW = 190;
    doc.moveTo(leftX, curY).lineTo(leftX + sigW, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.moveTo(leftX + contentWidth - sigW, curY).lineTo(leftX + contentWidth, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(9)
      .text('Prepared By (Manager)', leftX, curY + 5, { width: sigW, align: 'center' })
      .text('Reviewed & Approved By (Owner)', leftX + contentWidth - sigW, curY + 5, { width: sigW, align: 'center' });

    // Page numbers across all pages (lineBreak: false prevents auto-addPage on footer text)
    const range = doc.bufferedPageRange();
    const footerY = doc.page.height - 24;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#64748b').font('Helvetica').fontSize(8)
        .text(`${pump.name}${pump.location ? ' — ' + pump.location : ''} | Smart Petro ERP`, leftX, footerY, { width: 320, align: 'left', lineBreak: false })
        .text(`Page ${i + 1} of ${range.count}`, leftX + 320, footerY, { width: contentWidth - 320, align: 'right', lineBreak: false });
    }

    doc.end();
  } catch (err) {
    console.error('exportFinancialStatementPdf error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to generate PDF report', error: err.message });
    }
  } finally {
    if (connection) connection.release();
  }
};

let txReconSchemaReady = false;
async function ensureTransactionReconColumns(connection) {
  if (txReconSchemaReady) return;
  const [cols] = await connection.execute(`SHOW COLUMNS FROM transactions`);
  const names = new Set((cols || []).map((c) => String(c.Field).toLowerCase()));
  if (!names.has('recon_status')) {
    await connection.execute(`ALTER TABLE transactions ADD COLUMN recon_status ENUM('CLEARED','PENDING') NOT NULL DEFAULT 'CLEARED'`);
  }
  if (!names.has('statement_ref')) {
    await connection.execute(`ALTER TABLE transactions ADD COLUMN statement_ref VARCHAR(100) NULL DEFAULT NULL`);
  }
  if (!names.has('cleared_date')) {
    await connection.execute(`ALTER TABLE transactions ADD COLUMN cleared_date DATE NULL DEFAULT NULL`);
  }
  txReconSchemaReady = true;
}

// PATCH /api/transactions/recon-status
exports.bulkUpdateTransactionReconStatus = async (req, res) => {
  let connection;
  try {
    const accountId = parseInt(req.body?.accountId, 10);
    const rawIds = Array.isArray(req.body?.transactionIds) ? req.body.transactionIds : [];
    const txIds = [...new Set(rawIds.map((id) => parseInt(id, 10)).filter((id) => Number.isInteger(id) && id > 0))];
    const reconStatus = String(req.body?.reconStatus || '').trim().toUpperCase();
    const statementRef = req.body?.statementRef ? String(req.body.statementRef).trim().slice(0, 100) : null;
    const clearedDate = req.body?.clearedDate && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.clearedDate).trim())
      ? String(req.body.clearedDate).trim()
      : null;

    if (!accountId || accountId <= 0) {
      return res.status(400).json({ success: false, message: 'Valid accountId is required.' });
    }
    if (!txIds.length) {
      return res.status(400).json({ success: false, message: 'Select at least one transaction.' });
    }
    if (!['PENDING', 'CLEARED'].includes(reconStatus)) {
      return res.status(400).json({ success: false, message: 'reconStatus must be PENDING or CLEARED.' });
    }

    connection = await db.getConnection();
    await ensureTransactionReconColumns(connection);

    const ph = txIds.map(() => '?').join(',');
    await connection.execute(
      `UPDATE transactions
       SET recon_status = ?,
           statement_ref = COALESCE(?, statement_ref),
           cleared_date = CASE WHEN ? = 'CLEARED' THEN COALESCE(?, cleared_date, CURDATE()) ELSE NULL END,
           MD = NOW()
       WHERE AccountID = ? AND ID IN (${ph}) AND (Active = 1 OR Active IS NULL)`,
      [reconStatus, statementRef, reconStatus, clearedDate, accountId, ...txIds]
    );

    const [[accRow]] = await connection.execute(`SELECT Balance FROM accounts WHERE ID = ? LIMIT 1`, [accountId]);
    const [[pendingAgg]] = await connection.execute(
      `SELECT COUNT(*) AS pending_count,
              COALESCE(SUM(Credit), 0) AS pending_credits,
              COALESCE(SUM(Debit), 0) AS pending_debits
       FROM transactions
       WHERE AccountID = ? AND (Active = 1 OR Active IS NULL) AND UPPER(COALESCE(recon_status, 'CLEARED')) = 'PENDING'`,
      [accountId]
    );

    const bookClosingBalance = round2(accRow?.Balance || 0);
    const pendingCredits = round2(pendingAgg?.pending_credits || 0);
    const pendingDebits = round2(pendingAgg?.pending_debits || 0);
    const netPending = round2(pendingCredits - pendingDebits);
    const expectedBankBalance = round2(bookClosingBalance - pendingCredits + pendingDebits);

    return res.status(200).json({
      success: true,
      message: `Updated ${txIds.length} transaction(s) to ${reconStatus}.`,
      reconSummary: {
        pendingCount: Number(pendingAgg?.pending_count || 0),
        pendingCredits,
        pendingDebits,
        netPending,
        bookClosingBalance,
        expectedBankBalance
      }
    });
  } catch (err) {
    console.error('bulkUpdateTransactionReconStatus error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update reconciliation status.' });
  } finally {
    if (connection) connection.release();
  }
};

// GET /api/accounts/:id/statement/pdf?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD&inline=1
exports.exportBankStatementPdf = async (req, res) => {
  let connection;
  try {
    const accountId = parseInt(req.params.id, 10);
    if (!accountId || accountId <= 0) {
      return res.status(400).json({ message: 'Valid bank account ID is required.' });
    }
    const today = new Date().toISOString().slice(0, 10);
    const startDate = normalizeDate(req.query.startDate, `${today.slice(0, 7)}-01`);
    const endDate = normalizeDate(req.query.endDate, today);
    const isInline = String(req.query.inline || '') === '1' || String(req.query.inline || '').toLowerCase() === 'true';
    const preparedBy = String(req.query.preparedBy || 'Administrator').trim();
    const rawActualBal = req.query.actualStatementBalance;
    const hasActualStatementBalance = rawActualBal !== undefined && rawActualBal !== null && String(rawActualBal).trim() !== '' && Number.isFinite(Number(rawActualBal));
    const actualStatementBalance = hasActualStatementBalance ? round2(rawActualBal) : null;

    connection = await db.getConnection();
    const pump = await getActivePumpMeta(connection);

    const [accRows] = await connection.execute(
      `SELECT a.ID, a.AccountNo, a.AccountTitle, a.OpeningBalance, a.Balance,
              COALESCE(b.Name, 'Bank') AS BankName,
              (SELECT MAX(gjl.debit) FROM gl_journals gj JOIN gl_journal_lines gjl ON gjl.journal_id = gj.id AND gjl.debit > 0
               WHERE gj.module_source = 'OPENING_BANK' AND gj.module_link_id = a.ID) AS GlOpeningBalance
       FROM accounts a
       LEFT JOIN bank b ON b.ID = a.BankID
       WHERE a.ID = ? LIMIT 1`,
      [accountId]
    );
    if (!accRows.length) {
      return res.status(404).json({ message: 'Bank account not found.' });
    }
    const acc = accRows[0];
    const baseOpening = round2(acc.OpeningBalance != null ? acc.OpeningBalance : (acc.GlOpeningBalance ?? 0));

    let allTxs = [];
    let pendingCredits = 0;
    let pendingDebits = 0;
    let pendingCount = 0;
    try {
      const [rowsWithRecon] = await connection.execute(
        `SELECT ID, DATE_FORMAT(Date, '%Y-%m-%d') AS tx_date,
                COALESCE(ReferenceNo, '-') AS ref_no,
                COALESCE(Purpose, '-') AS description,
                COALESCE(PaymentMode, '-') AS mode,
                COALESCE(Debit, 0) AS debit,
                COALESCE(Credit, 0) AS credit,
                UPPER(COALESCE(recon_status, 'CLEARED')) AS recon_status
         FROM transactions
         WHERE AccountID = ? AND (Active = 1 OR Active IS NULL)
         ORDER BY Date ASC, ID ASC`,
        [accountId]
      );
      allTxs = rowsWithRecon || [];
    } catch (reconErr) {
      if (reconErr.code !== 'ER_BAD_FIELD_ERROR') throw reconErr;
      const [rowsBasic] = await connection.execute(
        `SELECT ID, DATE_FORMAT(Date, '%Y-%m-%d') AS tx_date,
                COALESCE(ReferenceNo, '-') AS ref_no,
                COALESCE(Purpose, '-') AS description,
                COALESCE(PaymentMode, '-') AS mode,
                COALESCE(Debit, 0) AS debit,
                COALESCE(Credit, 0) AS credit,
                'CLEARED' AS recon_status
         FROM transactions
         WHERE AccountID = ? AND (Active = 1 OR Active IS NULL)
         ORDER BY Date ASC, ID ASC`,
        [accountId]
      );
      allTxs = rowsBasic || [];
    }

    let openingForPeriod = baseOpening;
    const periodRows = [];
    for (const tx of allTxs) {
      const d = String(tx.tx_date || '');
      const cr = round2(tx.credit);
      const dr = round2(tx.debit);
      if (String(tx.recon_status || '').toUpperCase() === 'PENDING') {
        pendingCount += 1;
        pendingCredits = round2(pendingCredits + cr);
        pendingDebits = round2(pendingDebits + dr);
      }
      if (d && d < startDate) {
        openingForPeriod = round2(openingForPeriod + cr - dr);
      } else if (!d || (d >= startDate && d <= endDate)) {
        periodRows.push({ ...tx, credit: cr, debit: dr });
      }
    }
    const netPending = round2(pendingCredits - pendingDebits);

    let running = openingForPeriod;
    let totalCredits = 0;
    let totalDebits = 0;
    const tableRows = [
      {
        cols: [formatDateDMY(startDate), '-', 'Opening Balance', 'Opening', '-', '-', fmtMoney(openingForPeriod)],
        isSection: false,
        isOpening: true
      }
    ];
    for (const tx of periodRows) {
      totalCredits = round2(totalCredits + tx.credit);
      totalDebits = round2(totalDebits + tx.debit);
      running = round2(running + tx.credit - tx.debit);
      const refStr = String(tx.ref_no || '-').trim();
      let descStr = String(tx.description || '-').trim();
      if (refStr && refStr !== '-' && descStr.includes(`(${refStr})`)) {
        descStr = descStr.replace(`(${refStr})`, '').replace(/\s{2,}/g, ' ').trim();
      }
      tableRows.push({
        cols: [
          formatDateDMY(tx.tx_date),
          refStr.slice(0, 22),
          descStr,
          String(tx.mode || '-').slice(0, 14),
          tx.debit > 0 ? fmtMoney(tx.debit) : '-',
          tx.credit > 0 ? fmtMoney(tx.credit) : '-',
          fmtMoney(running)
        ]
      });
    }
    const closingBalance = running;

    const safeAccNo = String(acc.AccountNo || accountId).replace(/[^a-zA-Z0-9_-]/g, '');
    const filename = `bank-statement-${safeAccNo}-${startDate}-to-${endDate}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${filename}"`);

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 32, bottom: 10, left: 36, right: 36 },
      bufferPages: true
    });
    doc.pipe(res);

    const leftX = 36;
    const contentWidth = doc.page.width - 72; // 523pt
    const headers = [
      { label: 'Date', width: 52, align: 'left' },
      { label: 'Ref No', width: 92, align: 'left' },
      { label: 'Description', width: 131, align: 'left' },
      { label: 'Mode', width: 64, align: 'left' },
      { label: 'Debit', width: 60, align: 'right' },
      { label: 'Credit', width: 60, align: 'right' },
      { label: 'Balance', width: 64, align: 'right' }
    ];

    const drawHeader = () => {
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(16).text(acc.BankName, leftX, 30, { width: 290, lineBreak: false });
      doc.fillColor('#334155').font('Helvetica-Bold').fontSize(10).text(`${pump.name}${pump.location ? ' — ' + pump.location : ''}`, leftX, 49, { width: 290, lineBreak: false });
      doc.fillColor('#475569').font('Helvetica').fontSize(9)
        .text(`Account Title: ${acc.AccountTitle || '-'}`, leftX, 64, { width: 290, lineBreak: false })
        .text(`Account No: ${acc.AccountNo || '-'}   |   Currency: PKR`, leftX, 77, { width: 290, lineBreak: false });

      doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(13).text('ACCOUNT STATEMENT', leftX + 295, 30, { width: 228, align: 'right', lineBreak: false });
      doc.fillColor('#475569').font('Helvetica').fontSize(8.8)
        .text(`Period: ${formatDateDMY(startDate)} - ${formatDateDMY(endDate)}`, leftX + 295, 49, { width: 228, align: 'right', lineBreak: false })
        .text(`Printed: ${formatDateTimeDMY(new Date())}`, leftX + 295, 62, { width: 228, align: 'right', lineBreak: false })
        .text(`Prepared By: ${preparedBy}`, leftX + 295, 75, { width: 228, align: 'right', lineBreak: false });

      doc.moveTo(leftX, 94).lineTo(leftX + contentWidth, 94).lineWidth(1.5).strokeColor('#0f172a').stroke();
      return 102;
    };

    const drawSummaryBox = (y) => {
      const boxW = (contentWidth - 18) / 4;
      const cards = [
        { label: 'Opening Balance', val: `PKR ${fmtMoney(openingForPeriod)}`, color: '#1e293b' },
        { label: 'Total Credits (+)', val: `PKR ${fmtMoney(totalCredits)}`, color: '#047857' },
        { label: 'Total Debits (-)', val: `PKR ${fmtMoney(totalDebits)}`, color: '#b91c1c' },
        { label: 'Closing Balance', val: `PKR ${fmtMoney(closingBalance)}`, color: '#1d4ed8' }
      ];
      cards.forEach((c, idx) => {
        const bx = leftX + idx * (boxW + 6);
        doc.rect(bx, y, boxW, 38).fillAndStroke('#f8fafc', '#cbd5e1');
        doc.fillColor('#64748b').font('Helvetica').fontSize(7.5).text(c.label, bx + 6, y + 6, { width: boxW - 12, lineBreak: false });
        doc.fillColor(c.color).font('Helvetica-Bold').fontSize(9.5).text(c.val, bx + 6, y + 20, { width: boxW - 12, lineBreak: false });
      });
      return y + 48;
    };

    const drawTableHeader = (y) => {
      doc.rect(leftX, y, contentWidth, 20).fill('#f1f5f9');
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5);
      let x = leftX + 3;
      for (const h of headers) {
        doc.text(h.label, x, y + 6, { width: h.width - 6, align: h.align, lineBreak: false });
        x += h.width;
      }
      doc.moveTo(leftX, y + 20).lineTo(leftX + contentWidth, y + 20).lineWidth(0.8).strokeColor('#cbd5e1').stroke();
      return y + 22;
    };

    let curY = drawHeader();
    curY = drawSummaryBox(curY);
    curY = drawTableHeader(curY);

    for (const row of tableRows) {
      doc.font(row.isOpening ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.2);
      const descHeight = doc.heightOfString(String(row.cols[2] ?? ''), { width: headers[2].width - 6 });
      const rowH = Math.max(20, Math.ceil(descHeight) + 10);

      if (curY + rowH > doc.page.height - 90) {
        doc.addPage();
        curY = drawHeader();
        curY = drawTableHeader(curY);
      }
      if (row.isOpening) {
        doc.rect(leftX, curY, contentWidth, rowH - 1).fill('#eef2ff');
        doc.fillColor('#1e293b').font('Helvetica-Bold').fontSize(8.2);
      } else {
        doc.fillColor('#1e293b').font('Helvetica').fontSize(8.2);
      }
      let x = leftX + 3;
      for (let i = 0; i < headers.length; i++) {
        const h = headers[i];
        const isDesc = i === 2;
        doc.text(String(row.cols[i] ?? ''), x, curY + 5, {
          width: h.width - 6,
          align: h.align,
          lineBreak: isDesc
        });
        x += h.width;
      }
      doc.moveTo(leftX, curY + rowH - 1).lineTo(leftX + contentWidth, curY + rowH - 1).lineWidth(0.4).strokeColor('#e2e8f0').stroke();
      curY += rowH;
    }

    // Total Row
    doc.rect(leftX, curY, contentWidth, 21).fill('#f1f5f9');
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5);
    const totalCols = ['', '', 'TOTAL (PERIOD)', '', fmtMoney(totalDebits), fmtMoney(totalCredits), fmtMoney(closingBalance)];
    let txX = leftX + 3;
    for (let i = 0; i < headers.length; i++) {
      doc.text(totalCols[i], txX, curY + 6, { width: headers[i].width - 6, align: headers[i].align, lineBreak: false });
      txX += headers[i].width;
    }
    doc.moveTo(leftX, curY + 21).lineTo(leftX + contentWidth, curY + 21).lineWidth(1).strokeColor('#334155').stroke();
    curY += 28;

    // T+1 In-Transit & Bank Statement Reconciliation Summary Block
    const expectedBankBalance = round2(closingBalance - pendingCredits + pendingDebits);
    const reconVariance = hasActualStatementBalance ? round2(actualStatementBalance - expectedBankBalance) : null;
    if (curY > doc.page.height - 155) {
      doc.addPage();
      curY = drawHeader() + 10;
    }
    doc.rect(leftX, curY, contentWidth, 68).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(8.5)
      .text('T+1 IN-TRANSIT & BANK STATEMENT RECONCILIATION', leftX + 8, curY + 6, { width: contentWidth - 16, lineBreak: false });
    doc.fillColor('#334155').font('Helvetica').fontSize(8.2)
      .text(`Pending / Uncleared (${pendingCount}):`, leftX + 8, curY + 21, { width: 160, lineBreak: false })
      .text(`Expected Bank Balance:`, leftX + 8, curY + 35, { width: 160, lineBreak: false })
      .text(`Actual Statement Balance:`, leftX + 275, curY + 21, { width: 125, lineBreak: false })
      .text(`Reconciliation Variance:`, leftX + 275, curY + 35, { width: 125, lineBreak: false });
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5)
      .text(`PKR ${fmtMoney(netPending)}`, leftX + 165, curY + 21, { width: 95, align: 'right', lineBreak: false })
      .text(`PKR ${fmtMoney(expectedBankBalance)}`, leftX + 165, curY + 35, { width: 95, align: 'right', lineBreak: false })
      .text(hasActualStatementBalance ? `PKR ${fmtMoney(actualStatementBalance)}` : '__________________', leftX + 400, curY + 21, { width: 115, align: 'right', lineBreak: false })
      .text(reconVariance !== null ? `PKR ${fmtMoney(reconVariance)}` : '__________________', leftX + 400, curY + 35, { width: 115, align: 'right', lineBreak: false });
    doc.fillColor('#64748b').font('Helvetica').fontSize(7.5)
      .text(`Formula: Expected Bank Balance = Book Closing (${fmtMoney(closingBalance)}) - Pending Cr (${fmtMoney(pendingCredits)}) + Pending Dr (${fmtMoney(pendingDebits)})`, leftX + 8, curY + 53, { width: contentWidth - 16, lineBreak: false });
    curY += 76;

    // Sign-off block
    if (curY > doc.page.height - 90) {
      doc.addPage();
      curY = drawHeader() + 20;
    } else {
      curY += 22;
    }
    const sigW = 190;
    doc.moveTo(leftX, curY).lineTo(leftX + sigW, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.moveTo(leftX + contentWidth - sigW, curY).lineTo(leftX + contentWidth, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(9)
      .text('Prepared By (Manager)', leftX, curY + 5, { width: sigW, align: 'center', lineBreak: false })
      .text('Reviewed & Approved By (Owner)', leftX + contentWidth - sigW, curY + 5, { width: sigW, align: 'center', lineBreak: false });

    const range = doc.bufferedPageRange();
    const footerY = doc.page.height - 24;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#64748b').font('Helvetica').fontSize(8)
        .text(`${acc.BankName} — ${acc.AccountNo} | ${pump.name}`, leftX, footerY, { width: 320, align: 'left', lineBreak: false })
        .text(`Page ${i + 1} of ${range.count}`, leftX + 320, footerY, { width: contentWidth - 320, align: 'right', lineBreak: false });
    }

    doc.end();
  } catch (err) {
    console.error('exportBankStatementPdf error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to generate bank statement PDF', error: err.message });
    }
  } finally {
    if (connection) connection.release();
  }
};

// GET /api/customers/:id/statement/pdf?customerType=local|suppliers&preparedBy=...
exports.exportCustomerStatementPdf = async (req, res) => {
  let connection;
  try {
    const customerId = parseInt(req.params.id, 10);
    if (!customerId || customerId <= 0) {
      return res.status(400).json({ message: 'Valid customer ID is required.' });
    }
    const customerType = String(req.query.customerType || 'local').trim().toLowerCase();
    const isLocal = customerType === 'local';
    const isInline = String(req.query.inline || '') === '1' || String(req.query.inline || '').toLowerCase() === 'true';
    const preparedBy = String(req.query.preparedBy || 'Administrator').trim();
    const today = new Date().toISOString().slice(0, 10);

    connection = await db.getConnection();
    const pump = await getActivePumpMeta(connection);

    let customer = { name: `Customer #${customerId}`, phone: '', previousDues: 0 };
    let salesRows = [];
    let paymentRows = [];

    if (isLocal) {
      const [cRows] = await connection.execute(
        `SELECT customer_id AS id,
                customer_name AS name,
                phone_number AS phone,
                customer_type,
                COALESCE(Previous_Dues, 0) AS Previous_Dues,
                gl_ar_account_id
         FROM fuel_station_customer
         WHERE customer_id = ?
         LIMIT 1`,
        [customerId]
      );
      if (!cRows || cRows.length === 0) {
        return res.status(404).json({ message: 'Customer not found.' });
      }
      customer = {
        name: String(cRows[0].name || `Customer #${customerId}`).trim(),
        phone: String(cRows[0].phone || '').trim(),
        previousDues: round2(cRows[0].Previous_Dues)
      };
      const [sRows] = await connection.execute(
        `SELECT cs.id, DATE_FORMAT(COALESCE(cs.CD, cs.entry_date), '%Y-%m-%d') AS sale_date,
                COALESCE(cs.fuel_type, 'Fuel') AS item_label,
                COALESCE(cs.quantity, cs.liters, 0) AS qty,
                COALESCE(cs.rate, cs.rate_per_liter, 0) AS rate,
                COALESCE(cs.total_amount, cs.amount, 0) AS amount
         FROM credit_sales cs
         WHERE cs.fuel_station_customer_id = ? AND (cs.Active = 1 OR cs.Active IS NULL)
         ORDER BY cs.id DESC`,
        [customerId]
      ).catch(() => [[]]);
      salesRows = sRows || [];

      const [pRows] = await connection.execute(
        `SELECT id, DATE_FORMAT(COALESCE(recovery_date, CD), '%Y-%m-%d') AS pay_date,
                COALESCE(payment_mode, 'Cash') AS mode,
                COALESCE(amount, 0) AS amount
         FROM fuel_station_customer_recoveries
         WHERE customer_id = ? AND (Active = 1 OR Active IS NULL)
         ORDER BY recovery_date DESC, id DESC`,
        [customerId]
      ).catch(() => [[]]);
      paymentRows = pRows || [];
    } else {
      const [cRows] = await connection.execute(
        `SELECT id, name, phone, COALESCE(Previous_Dues, 0) AS Previous_Dues FROM customers WHERE id = ? LIMIT 1`,
        [customerId]
      );
      if (!cRows || cRows.length === 0) {
        return res.status(404).json({ message: 'Customer not found.' });
      }
      customer = {
        name: String(cRows[0].name || `Customer #${customerId}`).trim(),
        phone: String(cRows[0].phone || '').trim(),
        previousDues: round2(cRows[0].Previous_Dues)
      };
      const [sRows] = await connection.execute(
        `SELECT s.id, DATE_FORMAT(COALESCE(s.date, s.CD), '%Y-%m-%d') AS sale_date,
                COALESCE(s.trip_no, '-') AS item_label,
                COALESCE(s.fuel, 0) AS qty,
                COALESCE(s.rate, 0) AS rate,
                ROUND(COALESCE(s.fuel, 0) * COALESCE(s.rate, 0), 2) AS amount
         FROM sales s
         WHERE s.customer_id = ? AND (s.active = 1 OR s.active IS NULL)
         ORDER BY s.id DESC`,
        [customerId]
      ).catch(() => [[]]);
      salesRows = sRows || [];

      const [pRows] = await connection.execute(
        `SELECT ID AS id, DATE_FORMAT(COALESCE(Date, CD), '%Y-%m-%d') AS pay_date,
                COALESCE(Payment_Head, 'Cash') AS mode,
                COALESCE(Amount, 0) AS amount
         FROM recoveries
         WHERE ClientID = ? AND (Active = 1 OR Active IS NULL)
         ORDER BY Date DESC, ID DESC`,
        [customerId]
      ).catch(() => [[]]);
      paymentRows = pRows || [];
    }

    const totalPurchased = round2(salesRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const totalReceived = round2(paymentRows.reduce((s, r) => s + Number(r.amount || 0), 0));
    const netBalance = round2((totalPurchased - totalReceived) + customer.previousDues);
    const isAdvance = netBalance < -0.005;

    const safeName = customer.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
    const filename = `customer-statement-${safeName}-${today}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${filename}"`);

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 32, bottom: 10, left: 36, right: 36 },
      bufferPages: true
    });
    doc.pipe(res);

    const leftX = 36;
    const contentWidth = doc.page.width - 72; // 523pt

    const drawHeader = () => {
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(17).text(pump.name, leftX, 30, { width: 290, lineBreak: false });
      if (pump.location) {
        doc.fillColor('#475569').font('Helvetica').fontSize(9.5).text(pump.location, leftX, 49, { width: 290, lineBreak: false });
      }
      doc.fillColor('#1e293b').font('Helvetica-Bold').fontSize(11)
        .text(`Customer: ${customer.name}${customer.phone ? '  |  ' + customer.phone : ''}`, leftX, 66, { width: 320, lineBreak: false });

      doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(12.5).text('CUSTOMER STATEMENT', leftX + 305, 30, { width: 218, align: 'right', lineBreak: false });
      doc.fillColor('#475569').font('Helvetica').fontSize(8.8)
        .text(`Report Date: ${formatDateDMY(today)}`, leftX + 305, 48, { width: 218, align: 'right', lineBreak: false })
        .text(`Printed: ${formatDateTimeDMY(new Date())}`, leftX + 305, 61, { width: 218, align: 'right', lineBreak: false })
        .text(`Prepared By: ${preparedBy}`, leftX + 305, 74, { width: 218, align: 'right', lineBreak: false });

      doc.moveTo(leftX, 90).lineTo(leftX + contentWidth, 90).lineWidth(1.5).strokeColor('#0f172a').stroke();
      return 98;
    };

    let curY = drawHeader();

    // 4-card KPI Summary (including Opening / Previous Dues)
    const boxW = (contentWidth - 18) / 4;
    const kpis = [
      { label: 'Opening / Prev. Dues', val: `PKR ${fmtMoney(customer.previousDues)}`, color: '#475569' },
      { label: 'Total Purchased', val: `PKR ${fmtMoney(totalPurchased)}`, color: '#1e293b' },
      { label: 'Total Received', val: `PKR ${fmtMoney(totalReceived)}`, color: '#047857' },
      {
        label: isAdvance ? 'Credit / Advance' : 'Net Balance Due',
        val: `${isAdvance ? '-' : ''}PKR ${fmtMoney(Math.abs(netBalance))}`,
        color: isAdvance ? '#1d4ed8' : '#b91c1c'
      }
    ];
    kpis.forEach((k, idx) => {
      const bx = leftX + idx * (boxW + 6);
      doc.rect(bx, curY, boxW, 38).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.fillColor('#64748b').font('Helvetica').fontSize(7.5).text(k.label, bx + 7, curY + 6, { width: boxW - 14, lineBreak: false });
      doc.fillColor(k.color).font('Helvetica-Bold').fontSize(9.8).text(k.val, bx + 7, curY + 20, { width: boxW - 14, lineBreak: false });
    });
    curY += 50;

    // Section 1: Fuel Purchasing History
    doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(10).text('Fuel Purchasing History', leftX, curY, { lineBreak: false });
    curY += 15;
    const saleHeaders = [
      { label: 'ID', width: 45, align: 'left' },
      { label: 'Date', width: 72, align: 'left' },
      { label: isLocal ? 'Fuel Type' : 'Trip No', width: 136, align: 'left' },
      { label: 'Qty (L)', width: 85, align: 'right' },
      { label: 'Rate', width: 80, align: 'right' },
      { label: 'Amount (PKR)', width: 105, align: 'right' }
    ];
    doc.rect(leftX, curY, contentWidth, 19).fill('#f1f5f9');
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5);
    let sx = leftX + 4;
    for (const h of saleHeaders) {
      doc.text(h.label, sx, curY + 5, { width: h.width - 8, align: h.align, lineBreak: false });
      sx += h.width;
    }
    curY += 20;

    if (salesRows.length === 0) {
      doc.fillColor('#64748b').font('Helvetica').fontSize(8.5).text('No fuel purchasing history found.', leftX + 6, curY + 5, { lineBreak: false });
      curY += 22;
    } else {
      for (const s of salesRows) {
        if (curY > doc.page.height - 90) { doc.addPage(); curY = drawHeader(); }
        doc.fillColor('#1e293b').font('Helvetica').fontSize(8.3);
        const cols = [String(s.id || '-'), formatDateDMY(s.sale_date), String(s.item_label || '-'), fmtNum(s.qty), fmtMoney(s.rate), fmtMoney(s.amount)];
        let x = leftX + 4;
        for (let i = 0; i < saleHeaders.length; i++) {
          doc.text(cols[i], x, curY + 4, { width: saleHeaders[i].width - 8, align: saleHeaders[i].align, lineBreak: false });
          x += saleHeaders[i].width;
        }
        doc.moveTo(leftX, curY + 18).lineTo(leftX + contentWidth, curY + 18).lineWidth(0.4).strokeColor('#e2e8f0').stroke();
        curY += 19;
      }
    }
    curY += 14;

    // Section 2: Payments Received
    if (curY > doc.page.height - 130) { doc.addPage(); curY = drawHeader(); }
    doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(10).text('Payments Received', leftX, curY, { lineBreak: false });
    curY += 15;
    const payHeaders = [
      { label: 'ID', width: 60, align: 'left' },
      { label: 'Date', width: 95, align: 'left' },
      { label: 'Received In / Mode', width: 228, align: 'left' },
      { label: 'Amount (PKR)', width: 140, align: 'right' }
    ];
    doc.rect(leftX, curY, contentWidth, 19).fill('#f1f5f9');
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8.5);
    let px = leftX + 4;
    for (const h of payHeaders) {
      doc.text(h.label, px, curY + 5, { width: h.width - 8, align: h.align, lineBreak: false });
      px += h.width;
    }
    curY += 20;

    if (paymentRows.length === 0) {
      doc.fillColor('#64748b').font('Helvetica').fontSize(8.5).text('No payments received.', leftX + 6, curY + 5, { lineBreak: false });
      curY += 22;
    } else {
      for (const p of paymentRows) {
        if (curY > doc.page.height - 90) { doc.addPage(); curY = drawHeader(); }
        doc.fillColor('#1e293b').font('Helvetica').fontSize(8.3);
        const cols = [String(p.id || '-'), formatDateDMY(p.pay_date), String(p.mode || '-'), fmtMoney(p.amount)];
        let x = leftX + 4;
        for (let i = 0; i < payHeaders.length; i++) {
          doc.text(cols[i], x, curY + 4, { width: payHeaders[i].width - 8, align: payHeaders[i].align, lineBreak: false });
          x += payHeaders[i].width;
        }
        doc.moveTo(leftX, curY + 18).lineTo(leftX + contentWidth, curY + 18).lineWidth(0.4).strokeColor('#e2e8f0').stroke();
        curY += 19;
      }
    }

    // Sign-off lines
    if (curY > doc.page.height - 95) { doc.addPage(); curY = drawHeader() + 20; } else { curY += 34; }
    const sigW = 190;
    doc.moveTo(leftX, curY).lineTo(leftX + sigW, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.moveTo(leftX + contentWidth - sigW, curY).lineTo(leftX + contentWidth, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(9)
      .text('Prepared By (Manager)', leftX, curY + 5, { width: sigW, align: 'center', lineBreak: false })
      .text('Reviewed & Approved By (Owner)', leftX + contentWidth - sigW, curY + 5, { width: sigW, align: 'center', lineBreak: false });

    const range = doc.bufferedPageRange();
    const footerY = doc.page.height - 24;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#64748b').font('Helvetica').fontSize(8)
        .text(`${pump.name}${pump.location ? ' — ' + pump.location : ''} | Customer Statement`, leftX, footerY, { width: 320, align: 'left', lineBreak: false })
        .text(`Page ${i + 1} of ${range.count}`, leftX + 320, footerY, { width: contentWidth - 320, align: 'right', lineBreak: false });
    }

    doc.end();
  } catch (err) {
    console.error('exportCustomerStatementPdf error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to generate customer statement PDF', error: err.message });
    }
  } finally {
    if (connection) connection.release();
  }
};



// GET /api/suppliers/:id/statement/pdf
exports.exportSupplierStatementPdf = async (req, res) => {
  let connection;
  try {
    const supplierId = parseInt(req.params.id, 10);
    const preparedBy = String(req.query.preparedBy || req.query.user || 'Manager').trim();
    const isInline = req.query.inline === '1' || req.query.inline === 'true';
    const today = new Date().toISOString().slice(0, 10);

    if (!supplierId || supplierId <= 0) {
      return res.status(400).json({ message: 'Valid supplier ID is required.' });
    }

    connection = await db.getConnection();
    const pump = await getActivePumpMeta(connection);

    const [supRows] = await connection.execute(
      `SELECT fs.id,
              fs.name,
              fs.code,
              fs.contact_phone,
              COALESCE(c.name, '') AS company_name,
              COALESCE(fs.opening_payables, fs.payables_balance, 0) AS opening_payables,
              COALESCE(fs.payables_balance, 0) AS payables_balance,
              COALESCE(fs.advance_balance, 0) AS advance_balance,
              COALESCE(fs.credit_balance, 0) AS credit_balance
       FROM fuel_suppliers fs
       LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
       WHERE fs.id = ?
       LIMIT 1`,
      [supplierId]
    );
    if (!supRows || supRows.length === 0) {
      return res.status(404).json({ message: 'Fuel supplier not found.' });
    }
    const sup = supRows[0];

    const [txRows] = await connection.execute(
      `SELECT id,
              DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date,
              transaction_type,
              COALESCE(reference_no, '-') AS ref_no,
              COALESCE(description, '') AS description,
              COALESCE(debit_amount, 0) AS debit_amount,
              COALESCE(credit_amount, 0) AS credit_amount,
              gl_journal_id,
              cd
       FROM fuel_supplier_ledger
       WHERE fuel_supplier_id = ? AND active = 1
         AND UPPER(COALESCE(transaction_type, '')) != 'CREDIT_LIMIT_ADJUST'
       ORDER BY entry_date ASC, cd ASC, id ASC`,
      [supplierId]
    );

    const isOpeningType = (t) => ['ADJUSTMENT', 'OPENING_BALANCE', 'SUPPLIER_OPENING_PAYABLES'].includes(t);
    const openingRows = (txRows || []).filter((r) => isOpeningType(String(r.transaction_type || '').toUpperCase()));
    const regularRows = (txRows || []).filter((r) => !isOpeningType(String(r.transaction_type || '').toUpperCase()));
    const orderedRows = [...openingRows, ...regularRows];

    let runningPayables = 0;
    let totalPurchased = 0;
    let totalPaid = 0;
    let totalOpeningAdj = 0;
    const ledgerRows = orderedRows.map((r) => {
      const t = String(r.transaction_type || '').toUpperCase();
      const dr = round2(r.debit_amount);
      const cr = round2(r.credit_amount);
      if (t === 'PURCHASE' || t === 'INVOICE' || t === 'RETAIL_PURCHASE' || t === 'MOBILE_OIL_PURCHASE') {
        totalPurchased = round2(totalPurchased + cr);
      } else if (t === 'PAYMENT' || t === 'CHEQUE' || t === 'BANK_PAYMENT' || t === 'CASH_PAYMENT') {
        totalPaid = round2(totalPaid + dr);
      } else if (isOpeningType(t)) {
        totalOpeningAdj = round2(totalOpeningAdj + cr - dr);
      }
      runningPayables = round2(runningPayables + cr - dr);
      return {
        ...r,
        transaction_type: isOpeningType(t) ? 'OPENING_PAYABLES' : r.transaction_type,
        debit_amount: dr,
        credit_amount: cr,
        payables_balance_after: runningPayables
      };
    });

    const openingPayables = totalOpeningAdj !== 0 ? totalOpeningAdj : round2(sup.opening_payables);
    const netPayables = ledgerRows.length > 0 ? runningPayables : round2(sup.payables_balance);

    const safeName = String(sup.name || `Supplier_${supplierId}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30);
    const filename = `supplier-statement-${safeName}-${today}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${filename}"`);

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 32, bottom: 10, left: 36, right: 36 },
      bufferPages: true
    });
    doc.pipe(res);

    const leftX = 36;
    const contentWidth = doc.page.width - 72; // 523pt

    const drawHeader = () => {
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(17).text(pump.name, leftX, 30, { width: 290, lineBreak: false });
      if (pump.location) {
        doc.fillColor('#475569').font('Helvetica').fontSize(9.5).text(pump.location, leftX, 49, { width: 290, lineBreak: false });
      }
      const supLine = `Supplier: ${sup.name}${sup.code ? ' (' + sup.code + ')' : ''}${sup.company_name ? '  |  ' + sup.company_name : ''}`;
      doc.fillColor('#1e293b').font('Helvetica-Bold').fontSize(10.5)
        .text(supLine, leftX, 66, { width: 320, lineBreak: false });

      doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(12.5).text('SUPPLIER STATEMENT', leftX + 305, 30, { width: 218, align: 'right', lineBreak: false });
      doc.fillColor('#475569').font('Helvetica').fontSize(8.8)
        .text(`Report Date: ${formatDateDMY(today)}`, leftX + 305, 48, { width: 218, align: 'right', lineBreak: false })
        .text(`Printed: ${formatDateTimeDMY(new Date())}`, leftX + 305, 61, { width: 218, align: 'right', lineBreak: false })
        .text(`Prepared By: ${preparedBy}`, leftX + 305, 74, { width: 218, align: 'right', lineBreak: false });

      doc.moveTo(leftX, 90).lineTo(leftX + contentWidth, 90).lineWidth(1.5).strokeColor('#0f172a').stroke();
      return 98;
    };

    let curY = drawHeader();

    // 4-card KPI Summary
    const boxW = (contentWidth - 18) / 4;
    const kpis = [
      { label: 'Opening Payables', val: `PKR ${fmtMoney(openingPayables)}`, color: '#475569' },
      { label: 'Total Purchased', val: `PKR ${fmtMoney(totalPurchased)}`, color: '#1e293b' },
      { label: 'Total Paid', val: `PKR ${fmtMoney(totalPaid)}`, color: '#047857' },
      { label: 'Net Payables (AP 2000)', val: `PKR ${fmtMoney(netPayables)}`, color: '#b91c1c' }
    ];
    kpis.forEach((k, idx) => {
      const bx = leftX + idx * (boxW + 6);
      doc.rect(bx, curY, boxW, 38).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.fillColor('#64748b').font('Helvetica').fontSize(7.5).text(k.label, bx + 7, curY + 6, { width: boxW - 14, lineBreak: false });
      doc.fillColor(k.color).font('Helvetica-Bold').fontSize(9.5).text(k.val, bx + 7, curY + 20, { width: boxW - 14, lineBreak: false });
    });
    curY += 44;

    // Reconciliation Formula Line
    const formulaText = `Opening (PKR ${fmtMoney(openingPayables)}) + Purchases (PKR ${fmtMoney(totalPurchased)}) - Paid (PKR ${fmtMoney(totalPaid)}) = Net Payables (PKR ${fmtMoney(netPayables)})`;
    doc.rect(leftX, curY, contentWidth, 18).fillAndStroke('#f1f5f9', '#e2e8f0');
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(7.8).text(formulaText, leftX + 8, curY + 5, { width: contentWidth - 16, align: 'center', lineBreak: false });
    curY += 26;

    // Supplier Ledger Table
    doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(10).text('Supplier Ledger & Transactions', leftX, curY, { lineBreak: false });
    curY += 15;

    const headers = [
      { label: 'Date', width: 62, align: 'left' },
      { label: 'Type', width: 68, align: 'left' },
      { label: 'Ref No', width: 68, align: 'left' },
      { label: 'Description', width: 125, align: 'left' },
      { label: 'Debit (-)', width: 64, align: 'right' },
      { label: 'Credit (+)', width: 66, align: 'right' },
      { label: 'Payables Bal.', width: 70, align: 'right' }
    ];

    const drawTableHeader = (y) => {
      doc.rect(leftX, y, contentWidth, 19).fill('#f1f5f9');
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8);
      let hx = leftX + 3;
      for (const h of headers) {
        doc.text(h.label, hx, y + 5, { width: h.width - 6, align: h.align, lineBreak: false });
        hx += h.width;
      }
      return y + 20;
    };

    curY = drawTableHeader(curY);

    if (ledgerRows.length === 0) {
      doc.fillColor('#64748b').font('Helvetica').fontSize(8.5).text('No ledger transactions recorded.', leftX + 6, curY + 5, { lineBreak: false });
      curY += 22;
    } else {
      for (const row of ledgerRows) {
        if (curY > doc.page.height - 85) {
          doc.addPage();
          curY = drawHeader();
          curY = drawTableHeader(curY);
        }
        const isLimit = String(row.transaction_type || '').toUpperCase() === 'CREDIT_LIMIT_ADJUST';
        const cols = [
          formatDateDMY(row.entry_date),
          String(row.transaction_type || '-').replace(/_/g, ' ').slice(0, 14),
          String(row.ref_no || '-').slice(0, 14),
          String(row.description || '-').slice(0, 28),
          isLimit ? 'Limit' : (row.debit_amount > 0 ? fmtMoney(row.debit_amount) : '-'),
          isLimit ? 'Limit' : (row.credit_amount > 0 ? fmtMoney(row.credit_amount) : '-'),
          row.payables_balance_after !== null ? fmtMoney(row.payables_balance_after) : '-'
        ];
        doc.fillColor('#1e293b').font('Helvetica').fontSize(7.8);
        let rx = leftX + 3;
        for (let i = 0; i < headers.length; i++) {
          doc.text(cols[i], rx, curY + 4, { width: headers[i].width - 6, align: headers[i].align, lineBreak: false });
          rx += headers[i].width;
        }
        doc.moveTo(leftX, curY + 18).lineTo(leftX + contentWidth, curY + 18).lineWidth(0.4).strokeColor('#e2e8f0').stroke();
        curY += 19;
      }
    }

    // Sign-off lines
    if (curY > doc.page.height - 95) { doc.addPage(); curY = drawHeader() + 20; } else { curY += 34; }
    const sigW = 190;
    doc.moveTo(leftX, curY).lineTo(leftX + sigW, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.moveTo(leftX + contentWidth - sigW, curY).lineTo(leftX + contentWidth, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(9)
      .text('Prepared By (Manager)', leftX, curY + 5, { width: sigW, align: 'center', lineBreak: false })
      .text('Reviewed & Approved By (Owner)', leftX + contentWidth - sigW, curY + 5, { width: sigW, align: 'center', lineBreak: false });

    const range = doc.bufferedPageRange();
    const footerY = doc.page.height - 24;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#64748b').font('Helvetica').fontSize(8)
        .text(`${pump.name}${pump.location ? ' — ' + pump.location : ''} | Supplier Statement`, leftX, footerY, { width: 320, align: 'left', lineBreak: false })
        .text(`Page ${i + 1} of ${range.count}`, leftX + 320, footerY, { width: contentWidth - 320, align: 'right', lineBreak: false });
    }

    doc.end();
  } catch (err) {
    console.error('exportSupplierStatementPdf error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to generate supplier statement PDF', error: err.message });
    }
  } finally {
    if (connection) connection.release();
  }
};
