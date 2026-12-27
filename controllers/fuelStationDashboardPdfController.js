const PDFDocument = require('pdfkit');
const db = require('../models/db');
const dashboardController = require('./petrolpumpdashboardcontroller');

const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

const fmtMoney = (v) => {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return '0.00';
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const formatDateDMY = (iso) => {
  const s = String(iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || '—';
  const [y, m, d] = s.split('-');
  return `${d}/${m}/${y}`;
};

const formatDateTimeDMY = (dt) => {
  const d = dt instanceof Date ? dt : new Date(dt);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}/${mm}/${yy} ${hh}:${mi}`;
};

// GET /api/fuel-station-dashboard/export-pdf?pump_id=1&entry_date=2026-12-18&period=daily
exports.exportFuelStationDashboardPdf = async (req, res) => {
  try {
    const pumpId = parseInt(req.query.pump_id || req.query.pumpId || req.params.id, 10);
    const today = new Date().toISOString().slice(0, 10);
    const rawDate = String(req.query.entry_date || req.query.date || today).trim().slice(0, 10);
    const entryDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : today;
    const period = String(req.query.period || 'daily').trim().toLowerCase();
    const preparedBy = String(req.query.preparedBy || 'Manager').trim();
    const isInline = String(req.query.inline || '') === '1' || String(req.query.inline || '').toLowerCase() === 'true';

    if (!pumpId || pumpId <= 0) {
      return res.status(400).json({ message: 'Valid pump_id is required.' });
    }

    // 1) Fetch already-resolved dashboard data via getPumpDashboardData (zero duplicate logic)
    const dashData = await new Promise((resolve, reject) => {
      const mockReq = {
        params: { id: String(pumpId) },
        user: req.user,
        headers: req.headers,
        query: {
          pump_id: String(pumpId),
          entry_date: entryDate,
          period
        }
      };
      const mockRes = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) {
          if (this.statusCode >= 400) {
            return reject(new Error(payload?.message || `Dashboard query failed (${this.statusCode})`));
          }
          resolve(payload?.data ?? payload?.dashboard ?? payload ?? {});
        }
      };
      Promise.resolve(dashboardController.getPumpDashboardData(mockReq, mockRes)).catch(reject);
    });

    // 2) Fetch pump branding + dispenser nozzle breakdown
    let pump = { name: `Pump #${pumpId}`, location: '' };
    let dispenserRows = [];
    const connection = await db.getConnection();
    try {
      const [pRows] = await connection.execute(
        `SELECT name, COALESCE(location, '') AS location FROM petrol_pumps WHERE id = ? LIMIT 1`,
        [pumpId]
      );
      if (pRows && pRows.length > 0) {
        pump = { name: String(pRows[0].name || pump.name).trim(), location: String(pRows[0].location || '').trim() };
      }

      const [nrRows] = await connection.execute(
        `SELECT COALESCE(n.nozzle_type, m.machine_type, 'Fuel') AS fuel_type,
                CONCAT(COALESCE(m.machine_number, CONCAT('M-', m.id)), ' / ', COALESCE(n.nozzle_number, CONCAT('N-', n.id))) AS nozzle_name,
                COALESCE(nr.opening_digital_reading, nr.opening_mechanical_reading, 0) AS opening_reading,
                COALESCE(nr.closing_digital_reading, nr.closing_mechanical_reading, 0) AS closing_reading,
                COALESCE(nr.total_sold, 0) AS liters_sold,
                CASE WHEN COALESCE(nr.total_sold, 0) > 0 THEN ROUND(COALESCE(nr.sales_amount, 0) / nr.total_sold, 2) ELSE 0 END AS rate_per_liter,
                COALESCE(nr.sales_amount, 0) AS total_amount
         FROM nozzle_readings nr
         INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
         LEFT JOIN nozzles n ON n.id = nr.nozzle_id
         LEFT JOIN machines m ON m.id = n.machine_id
         WHERE dse.pump_id = ? AND DATE(dse.entry_date) = ? AND (nr.Active = 1 OR nr.Active IS NULL)
         ORDER BY n.nozzle_type ASC, m.id ASC, n.id ASC`,
        [pumpId, entryDate]
      );
      dispenserRows = nrRows || [];
    } finally {
      connection.release();
    }

    const d = dashData || {};
    const rec = d.dailyReconciliation || {};
    const tankSales = Array.isArray(d.tankSalesBreakdown) ? d.tankSalesBreakdown : [];
    const fuelStock = Array.isArray(d.fuelStock) ? d.fuelStock : [];
    const duesList = Array.isArray(d.outstandingDuesList) ? d.outstandingDuesList : [];
    const recoveriesList = Array.isArray(d.customerRecoveriesList) ? d.customerRecoveriesList : [];
    const expensesList = Array.isArray(d.dailyExpensesDetail) ? d.dailyExpensesDetail : [];

    if (Number(d.mobileOilLiters || 0) > 0 || Number(d.mobileOilSales || 0) > 0) {
      const moL = round2(d.mobileOilLiters || 0);
      const moAmt = round2(d.mobileOilSales || 0);
      dispenserRows.push({
        fuel_type: 'Mobile Oil',
        nozzle_name: 'Cash Sales (Lube)',
        opening_reading: 0,
        closing_reading: 0,
        liters_sold: moL,
        rate_per_liter: moL > 0 ? round2(moAmt / moL) : 0,
        total_amount: moAmt
      });
    }

    const todayTotalSales = round2(d.todayTotalSales ?? 0);
    const totalCashOutflows = round2(
      Number(d.bankTransfers || 0) +
      Number(d.cashOutflowNet || 0) +
      Number(d.cashOutflowOwner || 0) +
      Number(d.cashOutflowSupplierPayments || 0) +
      Number(d.totalExpenses || 0) +
      Number(d.pumpAdvanceOutflow || 0) +
      Number(d.staffAdvanceCredit || 0)
    );
    const fuelDetailStr = `P: ${fmtMoney(d.petrolLiters || 0)}L | D: ${fmtMoney(d.dieselLiters || 0)}L | MO: ${fmtMoney(d.mobileOilLiters || 0)}L`;

    const pumpSlug = String(pump.name || `pump-${pumpId}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const filename = `fuel-station-dashboard-${pumpSlug}-${entryDate}.pdf`;

    // 3) Buffer PDFKit output completely before writing HTTP headers
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 28, bottom: 0, left: 32, right: 32 },
      bufferPages: true
    });
    const chunks = [];
    const pdfPromise = new Promise((resolve, reject) => {
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const leftX = 32;
    const contentWidth = doc.page.width - 64; // 531pt
    const BOTTOM_LIMIT = doc.page.height - 44;

    const drawHeader = () => {
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(16).text(pump.name, leftX, 26, { width: 280, lineBreak: false });
      if (pump.location) {
        doc.fillColor('#475569').font('Helvetica').fontSize(9).text(pump.location, leftX, 44, { width: 280, lineBreak: false });
      }
      doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(13).text('Fuel Station Dashboard Report', leftX + 280, 26, { width: contentWidth - 280, align: 'right', lineBreak: false });
      doc.fillColor('#475569').font('Helvetica').fontSize(8.5)
        .text(`Date: ${formatDateDMY(entryDate)} (${period.toUpperCase()})`, leftX + 280, 43, { width: contentWidth - 280, align: 'right', lineBreak: false })
        .text(`Printed: ${formatDateTimeDMY(new Date())}  |  Prepared By: ${preparedBy}`, leftX + 280, 55, { width: contentWidth - 280, align: 'right', lineBreak: false });
      doc.moveTo(leftX, 68).lineTo(leftX + contentWidth, 68).lineWidth(1.4).strokeColor('#0f172a').stroke();
      return 78;
    };

    const ensureSpace = (curY, requiredHeight, redrawHeaderFn = null) => {
      if (curY + requiredHeight > BOTTOM_LIMIT) {
        doc.addPage();
        let nextY = drawHeader();
        if (typeof redrawHeaderFn === 'function') nextY = redrawHeaderFn(nextY);
        return nextY;
      }
      return curY;
    };

    const drawTable = (curY, title, columns, rows, totalRow = null) => {
      const padX = 7;
      const padY = 4.5;
      const headerH = 18;

      const drawColsHeader = (y) => {
        doc.rect(leftX, y, contentWidth, headerH).fill('#f1f5f9');
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(8);
        let hx = leftX;
        for (const col of columns) {
          doc.text(col.label, hx + padX, y + 6, { width: col.width - padX * 2, align: col.align || 'left', lineBreak: false });
          hx += col.width;
        }
        doc.moveTo(leftX, y + headerH).lineTo(leftX + contentWidth, y + headerH).lineWidth(0.6).strokeColor('#cbd5e1').stroke();
        return y + headerH;
      };

      curY = ensureSpace(curY, 22 + headerH + 24);
      doc.rect(leftX, curY, contentWidth, 18).fill('#eef2ff');
      doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(9).text(title, leftX + 8, curY + 5, { width: contentWidth - 16, lineBreak: false });
      curY += 22;
      curY = drawColsHeader(curY);

      const renderRow = (cells, isTotal = false) => {
        doc.font(isTotal ? 'Helvetica-Bold' : 'Helvetica').fontSize(isTotal ? 8.3 : 8);
        let maxTextH = 11;
        for (let i = 0; i < columns.length; i++) {
          const col = columns[i];
          const text = String(cells[i] ?? '—');
          if (!col.noWrap) {
            const h = doc.heightOfString(text, { width: Math.max(10, col.width - padX * 2) });
            if (h > maxTextH) maxTextH = h;
          }
        }
        const rowH = Math.ceil(maxTextH + padY * 2);
        curY = ensureSpace(curY, rowH, drawColsHeader);

        if (isTotal) doc.rect(leftX, curY, contentWidth, rowH).fill('#f8fafc');
        doc.fillColor(isTotal ? '#0f172a' : '#1e293b').font(isTotal ? 'Helvetica-Bold' : 'Helvetica').fontSize(isTotal ? 8.3 : 8);
        let rx = leftX;
        for (let i = 0; i < columns.length; i++) {
          const col = columns[i];
          const text = String(cells[i] ?? '—');
          doc.text(text, rx + padX, curY + padY, {
            width: Math.max(10, col.width - padX * 2),
            align: col.align || 'left',
            lineBreak: !col.noWrap
          });
          rx += col.width;
        }
        doc.moveTo(leftX, curY + rowH).lineTo(leftX + contentWidth, curY + rowH)
          .lineWidth(isTotal ? 0.9 : 0.35).strokeColor(isTotal ? '#334155' : '#e2e8f0').stroke();
        curY += rowH;
      };

      if (!rows || rows.length === 0) {
        renderRow(['No records for selected period.', ...new Array(columns.length - 1).fill('')], false);
      } else {
        for (const r of rows) renderRow(r, false);
      }
      if (totalRow) renderRow(totalRow, true);
      return curY + 7;
    };

    let curY = drawHeader();

    // 1. Executive KPIs
    curY = ensureSpace(curY, 108);
    doc.rect(leftX, curY, contentWidth, 18).fill('#eef2ff');
    doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(9).text('1. Executive KPIs', leftX + 8, curY + 5, { width: contentWidth - 16, lineBreak: false });
    curY += 22;
    const kpiW = (contentWidth - 12) / 3;
    const kpis = [
      { label: "Today's Total Sales", val: `PKR ${fmtMoney(todayTotalSales)}`, sub: fuelDetailStr },
      { label: 'Cash in Hand', val: `PKR ${fmtMoney(d.recordedCashInHand ?? d.cashInHand ?? 0)}`, sub: 'Live drawer balance' },
      { label: 'Outstanding Dues', val: `PKR ${fmtMoney(d.outstandingDues ?? 0)}`, sub: `${d.outstandingDuesCount ?? duesList.length} accounts open` },
      { label: 'Total Cash Outflows', val: `PKR ${fmtMoney(totalCashOutflows)}`, sub: 'Bank, supplier, exp. & adv.' },
      { label: 'Pump Advance', val: `PKR ${fmtMoney(d.pumpAdvance ?? 0)}`, sub: 'Shift advance' },
      { label: 'Previous Day Cash', val: `PKR ${fmtMoney(d.previousDayCash ?? 0)}`, sub: 'Closing carry-forward' }
    ];
    kpis.forEach((k, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      const bx = leftX + col * (kpiW + 6);
      const by = curY + row * 42;
      doc.rect(bx, by, kpiW, 37).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(7.2).text(k.label.toUpperCase(), bx + 8, by + 5, { width: kpiW - 16, lineBreak: false });
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9.5).text(k.val, bx + 8, by + 16, { width: kpiW - 16, lineBreak: false });
      if (k.sub) doc.fillColor('#64748b').font('Helvetica').fontSize(6.8).text(String(k.sub).slice(0, 44), bx + 8, by + 27, { width: kpiW - 16, lineBreak: false });
    });
    curY += 90;

    // 2. Sales Breakdown & Cash Flow
    curY = drawTable(
      curY,
      '2. Sales Breakdown & Cash Flow',
      [
        { label: 'Category / Channel', width: 321, align: 'left' },
        { label: 'Amount (PKR)', width: 210, align: 'right', noWrap: true }
      ],
      [
        ...tankSales.map((t) => [`${t.tank_name || t.fuel_type} (${fmtMoney(t.sold_liters)} L)`, `PKR ${fmtMoney(t.sale_amount)}`]),
        ['Cash Sales', `PKR ${fmtMoney(d.cashSales ?? 0)}`],
        ['Credit Sales', `PKR ${fmtMoney(d.creditSales ?? 0)}`],
        ['Net Cash Withdrawal', `PKR ${fmtMoney(d.cashOutflowNet ?? 0)}`],
        ['Cash on Credit', `PKR ${fmtMoney(d.cashOutflowOwner ?? 0)}`],
        ['Bank Deposit', `PKR ${fmtMoney(d.bankTransfers ?? 0)}`]
      ],
      ['Total Sales', `PKR ${fmtMoney(todayTotalSales)}`]
    );

    // 3. Daily Cash & Bank Deposit Reconciliation
    const varianceNum = Number(rec.variance ?? d.variance ?? 0);
    curY = drawTable(
      curY,
      '3. Daily Cash & Bank Deposit Reconciliation',
      [
        { label: 'Reconciliation Line', width: 371, align: 'left' },
        { label: 'Amount (PKR)', width: 160, align: 'right', noWrap: true }
      ],
      [
        ['Inflows (A): Sales + Recoveries', `PKR ${fmtMoney(rec.sideA ?? todayTotalSales)}`],
        ['Deductions (B): Credit Sales + Expenses + Payments + Credit Customers', `PKR ${fmtMoney(rec.sideB ?? 0)}`],
        ['Net Cash (A - B)', `PKR ${fmtMoney(rec.netCashAB ?? 0)}`],
        ['Expected Cash After Outflows', `PKR ${fmtMoney(rec.expectedCashAfterOutflows ?? d.expectedCashAfterOutflows ?? 0)}`],
        ['Recorded Cash in Hand', `PKR ${fmtMoney(rec.recordedCashInHand ?? d.recordedCashInHand ?? 0)}`]
      ],
      ['Variance (Recorded - Expected)', `${varianceNum >= 0 ? '+' : ''}PKR ${fmtMoney(varianceNum)}`]
    );

    // 4. Fuel Stock & Dip Reconciliation
    if (fuelStock.length > 0) {
      curY = drawTable(
        curY,
        '4. Fuel Stock & Dip Reconciliation',
        [
          { label: 'Tank / Fuel', width: 151, align: 'left' },
          { label: 'Old (L)', width: 76, align: 'right', noWrap: true },
          { label: 'Sold (L)', width: 76, align: 'right', noWrap: true },
          { label: 'Current (L)', width: 76, align: 'right', noWrap: true },
          { label: 'Dip (L)', width: 76, align: 'right', noWrap: true },
          { label: 'Variance (L)', width: 76, align: 'right', noWrap: true }
        ],
        fuelStock.map((fs) => {
          const cap = Number(fs.capacity || 0);
          const curLvl = round2(fs.current_level ?? fs.new_stock ?? 0);
          const pct = cap > 0 ? Math.round((curLvl / cap) * 100) : 0;
          return [`${fs.fuel_type || 'Fuel'} Tank ${fs.tank_number || ''} (${pct}%)`, fmtMoney(fs.old_stock), fmtMoney(fs.sold_liters), fmtMoney(curLvl), fmtMoney(fs.dip_stock), fmtMoney(fs.variance)];
        })
      );
    }

    // 5A. Outstanding Customer Dues
    const duesTotal = round2(duesList.reduce((s, r) => s + Number(r.remaining_amount ?? r.amount ?? 0), 0));
    curY = drawTable(
      curY,
      '5A. Outstanding Customer Dues',
      [
        { label: 'Customer', width: 371, align: 'left' },
        { label: 'Balance Due (PKR)', width: 160, align: 'right', noWrap: true }
      ],
      duesList.map((due) => [due.customer_name || due.name || 'Customer', `PKR ${fmtMoney(due.remaining_amount ?? due.amount ?? 0)}`]),
      ['Total Outstanding Dues', `PKR ${fmtMoney(duesTotal)}`]
    );

    // 5B. Customer Recoveries
    const recTotal = round2(recoveriesList.reduce((s, r) => s + Number(r.recovery_last_amount ?? r.remaining_amount ?? r.amount ?? 0), 0));
    curY = drawTable(
      curY,
      '5B. Customer Recoveries',
      [
        { label: 'Customer', width: 371, align: 'left' },
        { label: 'Amount Received (PKR)', width: 160, align: 'right', noWrap: true }
      ],
      recoveriesList.map((r) => [r.customer_name || r.name || 'Customer', `PKR ${fmtMoney(r.recovery_last_amount ?? r.remaining_amount ?? r.amount ?? 0)}`]),
      ['Total Customer Recoveries', `PKR ${fmtMoney(recTotal)}`]
    );

    // 5C. Daily Expenses
    const expTotal = round2(expensesList.reduce((s, r) => s + Number(r.amount || 0), 0));
    curY = drawTable(
      curY,
      '5C. Daily Expenses',
      [
        { label: 'Category', width: 170, align: 'left' },
        { label: 'Description', width: 201, align: 'left' },
        { label: 'Amount (PKR)', width: 160, align: 'right', noWrap: true }
      ],
      expensesList.map((ex) => [ex.expense_category || ex.expense_category_name || 'Expense', ex.description || '—', `PKR ${fmtMoney(ex.amount || 0)}`]),
      ['Total Daily Expenses', `${expensesList.length} item(s)`, `PKR ${fmtMoney(expTotal)}`]
    );

    // 6. Fuel Dispensers Daily Sales Summary
    let totL = 0;
    let totAmt = 0;
    const dispRows = dispenserRows.map((nr) => {
      totL = round2(totL + Number(nr.liters_sold || 0));
      totAmt = round2(totAmt + Number(nr.total_amount || 0));
      return [
        String(nr.fuel_type || '—'),
        String(nr.nozzle_name || '—'),
        fmtMoney(nr.opening_reading),
        fmtMoney(nr.closing_reading),
        fmtMoney(nr.liters_sold),
        fmtMoney(nr.rate_per_liter),
        `PKR ${fmtMoney(nr.total_amount)}`
      ];
    });
    curY = drawTable(
      curY,
      '6. Fuel Dispensers Daily Sales Summary',
      [
        { label: 'Fuel Type', width: 64, align: 'left' },
        { label: 'Tank / Nozzle', width: 92, align: 'left' },
        { label: 'Opening', width: 70, align: 'right', noWrap: true },
        { label: 'Closing', width: 70, align: 'right', noWrap: true },
        { label: 'Sold (L)', width: 65, align: 'right', noWrap: true },
        { label: 'Rate', width: 58, align: 'right', noWrap: true },
        { label: 'Amount (PKR)', width: 112, align: 'right', noWrap: true }
      ],
      dispRows,
      ['TOTAL', `${dispenserRows.length} rows`, '', '', `${fmtMoney(totL)} L`, '', `PKR ${fmtMoney(totAmt)}`]
    );

    // Sign-off block
    curY = ensureSpace(curY, 64) + 24;
    const sigW = 190;
    doc.moveTo(leftX, curY).lineTo(leftX + sigW, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.moveTo(leftX + contentWidth - sigW, curY).lineTo(leftX + contentWidth, curY).lineWidth(0.8).strokeColor('#334155').stroke();
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(9)
      .text('Prepared By (Manager)', leftX, curY + 5, { width: sigW, align: 'center', lineBreak: false })
      .text('Reviewed & Approved By (Owner)', leftX + contentWidth - sigW, curY + 5, { width: sigW, align: 'center', lineBreak: false });

    const range = doc.bufferedPageRange();
    const footerY = doc.page.height - 22;
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(i);
      doc.fillColor('#64748b').font('Helvetica').fontSize(8)
        .text(`${pump.name}${pump.location ? ' — ' + pump.location : ''} | Fuel Station Dashboard`, leftX, footerY, { width: 320, align: 'left', lineBreak: false })
        .text(`Page ${i + 1} of ${range.count}`, leftX + 320, footerY, { width: contentWidth - 320, align: 'right', lineBreak: false });
    }

    doc.end();
    const pdfBuffer = await pdfPromise;
    if (!pdfBuffer || pdfBuffer.length === 0) {
      throw new Error('Generated PDF buffer is empty.');
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${filename}"`);
    res.setHeader('Content-Length', String(pdfBuffer.length));
    return res.status(200).send(pdfBuffer);
  } catch (err) {
    console.error('exportFuelStationDashboardPdf error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to export Fuel Station Dashboard PDF', error: err.message });
    }
  }
};

