const PDFDocument = require('pdfkit');
const db = require('../models/db');

const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

const fmtMoney = (v) => {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return '0.00';
  const sign = n < 0 ? '-' : '';
  const [intPart, decPart] = Math.abs(n).toFixed(2).split('.');
  return `${sign}${intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${decPart}`;
};

const formatDateDMY = (iso) => {
  const s = String(iso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || '—';
  const [y, m, d] = s.split('-');
  return `${d}/${m}/${y}`;
};

const formatDateTimeDMY = (dt) => {
  const d = dt instanceof Date ? dt : new Date(dt);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

async function fetchGlAccountLedgerData(connection, accountId, startDate, endDate, pumpId) {
  const [accRows] = await connection.execute(
    `SELECT id, account_code, account_name, account_type, statement_group, normal_balance
     FROM gl_accounts
     WHERE id = ?
     LIMIT 1`,
    [accountId]
  );
  if (!accRows || accRows.length === 0) {
    return null;
  }
  const acc = accRows[0];
  const isCreditNormal = String(acc.normal_balance || '').toUpperCase() === 'CREDIT';

  // Opening balance strictly before startDate
  const [obRows] = await connection.execute(
    `SELECT COALESCE(SUM(l.debit), 0) AS total_debit,
            COALESCE(SUM(l.credit), 0) AS total_credit
     FROM gl_journal_lines l
     INNER JOIN gl_journals j ON j.id = l.journal_id
     WHERE l.account_id = ?
       AND j.status = 'POSTED'
       AND DATE(j.entry_date) < ?`,
    [accountId, startDate]
  );
  const obDr = round2(obRows?.[0]?.total_debit || 0);
  const obCr = round2(obRows?.[0]?.total_credit || 0);
  const openingBalance = isCreditNormal ? round2(obCr - obDr) : round2(obDr - obCr);

  // Period rows ordered chronologically by entry_date, journal_id, line_id
  const [lineRows] = await connection.execute(
    `SELECT l.id AS line_id,
            j.id AS journal_id,
            DATE_FORMAT(j.entry_date, '%Y-%m-%d') AS entry_date,
            COALESCE(NULLIF(j.voucher_no, ''), CONCAT('GL-', j.id)) AS voucher_no,
            COALESCE(NULLIF(j.voucher_type, ''), j.module_source, 'JV') AS voucher_type,
            COALESCE(j.description, '') AS description,
            COALESCE(l.debit, 0) AS debit,
            COALESCE(l.credit, 0) AS credit
     FROM gl_journal_lines l
     INNER JOIN gl_journals j ON j.id = l.journal_id
     WHERE l.account_id = ?
       AND j.status = 'POSTED'
       AND DATE(j.entry_date) BETWEEN ? AND ?
     ORDER BY j.entry_date ASC,
              CASE
                WHEN COALESCE(j.module_source, '') LIKE 'OPENING%' THEN 0
                WHEN COALESCE(j.module_source, '') IN ('SALE_REVENUE', 'RECOVERY', 'CUSTOMER_RECOVERY', 'PUMP_ADVANCE_RECEIVED')
                     OR COALESCE(j.voucher_type, '') = 'BRV'
                     OR (COALESCE(l.debit, 0) > 0 AND COALESCE(j.module_source, '') NOT IN ('EXPENSE', 'DAILY_EXPENSE', 'BANK_OUTFLOW', 'CASH_ON_CREDIT', 'STAFF_ADVANCE', 'FUEL_SUPPLIER_PAYMENT')) THEN 1
                WHEN COALESCE(j.module_source, '') IN ('EXPENSE', 'DAILY_EXPENSE', 'BANK_OUTFLOW', 'CASH_ON_CREDIT', 'STAFF_ADVANCE', 'FUEL_SUPPLIER_PAYMENT')
                     OR COALESCE(j.voucher_type, '') = 'BPV' THEN 2
                ELSE 1
              END ASC,
              j.id ASC,
              l.id ASC`,
    [accountId, startDate, endDate]
  );

  let running = openingBalance;
  let totalDebit = 0;
  let totalCredit = 0;
  const rows = (lineRows || []).map((r) => {
    const dr = round2(r.debit);
    const cr = round2(r.credit);
    totalDebit = round2(totalDebit + dr);
    totalCredit = round2(totalCredit + cr);
    running = isCreditNormal ? round2(running + cr - dr) : round2(running + dr - cr);
    return {
      lineId: Number(r.line_id),
      journalId: Number(r.journal_id),
      date: r.entry_date,
      voucherNo: r.voucher_no,
      voucherType: r.voucher_type,
      description: r.description,
      debit: dr,
      credit: cr,
      runningBalance: running
    };
  });

  // Active pump metadata for header branding
  let pump = { name: 'Smart Petro', location: '' };
  const [pRows] = pumpId
    ? await connection.execute(`SELECT name, COALESCE(location, '') AS location FROM petrol_pumps WHERE id = ? LIMIT 1`, [pumpId])
    : await connection.execute(`SELECT name, COALESCE(location, '') AS location FROM petrol_pumps WHERE Active = 1 ORDER BY id ASC LIMIT 1`);
  if (pRows && pRows.length > 0) {
    pump = { name: String(pRows[0].name || 'Smart Petro').trim(), location: String(pRows[0].location || '').trim() };
  }

  return {
    pump,
    account: {
      id: Number(acc.id),
      code: acc.account_code,
      name: acc.account_name,
      type: acc.account_type,
      statementGroup: acc.statement_group,
      normalBalance: acc.normal_balance
    },
    startDate,
    endDate,
    openingBalance,
    rows,
    periodTotals: {
      totalDebit,
      totalCredit,
      closingBalance: running
    }
  };
}

// GET /api/chart-of-accounts/:accountId/ledger
exports.getGlAccountLedger = async (req, res) => {
  let connection;
  try {
    const accountId = parseInt(req.params.accountId, 10);
    const today = new Date().toISOString().slice(0, 10);
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.startDate || '').trim())
      ? String(req.query.startDate).trim()
      : `${today.slice(0, 7)}-01`;
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.endDate || '').trim())
      ? String(req.query.endDate).trim()
      : today;
    const pumpId = req.query.pumpId ? parseInt(req.query.pumpId, 10) : null;

    if (!accountId || accountId <= 0) {
      return res.status(400).json({ message: 'Valid accountId is required.' });
    }

    connection = await db.getConnection();
    const data = await fetchGlAccountLedgerData(connection, accountId, startDate, endDate, pumpId);
    if (!data) {
      return res.status(404).json({ message: 'GL account not found.' });
    }
    return res.status(200).json(data);
  } catch (err) {
    console.error('getGlAccountLedger error:', err);
    return res.status(500).json({ message: 'Failed to load GL account ledger', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

// GET /api/chart-of-accounts/:accountId/ledger/pdf
exports.exportGlAccountLedgerPdf = async (req, res) => {
  let connection;
  try {
    const accountId = parseInt(req.params.accountId, 10);
    const today = new Date().toISOString().slice(0, 10);
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.startDate || '').trim())
      ? String(req.query.startDate).trim()
      : `${today.slice(0, 7)}-01`;
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.endDate || '').trim())
      ? String(req.query.endDate).trim()
      : today;
    const pumpId = req.query.pumpId ? parseInt(req.query.pumpId, 10) : null;
    const preparedBy = String(req.query.preparedBy || 'Manager').trim();
    const isInline = String(req.query.inline || '') === '1' || String(req.query.inline || '').toLowerCase() === 'true';

    if (!accountId || accountId <= 0) {
      return res.status(400).json({ message: 'Valid accountId is required.' });
    }

    connection = await db.getConnection();
    const data = await fetchGlAccountLedgerData(connection, accountId, startDate, endDate, pumpId);
    if (!data) {
      return res.status(404).json({ message: 'GL account not found.' });
    }

    const { pump, account, openingBalance, rows, periodTotals } = data;
    const filename = `gl-ledger-${account.code}-${startDate}-to-${endDate}.pdf`;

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
      doc.fillColor('#1e293b').font('Helvetica-Bold').fontSize(9.5)
        .text(`${account.code} — ${account.name} (${account.type} | ${account.normalBalance})`, leftX, 58, { width: 320, lineBreak: false, ellipsis: true });

      doc.fillColor('#1e3a8a').font('Helvetica-Bold').fontSize(12.5).text('GL ACCOUNT LEDGER', leftX + 320, 26, { width: contentWidth - 320, align: 'right', lineBreak: false });
      doc.fillColor('#475569').font('Helvetica').fontSize(8.3)
        .text(`Period: ${formatDateDMY(startDate)} to ${formatDateDMY(endDate)}`, leftX + 300, 43, { width: contentWidth - 300, align: 'right', lineBreak: false })
        .text(`Printed: ${formatDateTimeDMY(new Date())} | By: ${preparedBy}`, leftX + 300, 56, { width: contentWidth - 300, align: 'right', lineBreak: false });
      doc.moveTo(leftX, 74).lineTo(leftX + contentWidth, 74).lineWidth(1.4).strokeColor('#0f172a').stroke();
      return 84;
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

    let curY = drawHeader();

    // 4-Card KPI Summary
    const kpiW = (contentWidth - 18) / 4;
    const kpis = [
      { label: 'Opening Balance', val: `PKR ${fmtMoney(openingBalance)}`, color: '#475569' },
      { label: 'Period Debits', val: `PKR ${fmtMoney(periodTotals.totalDebit)}`, color: '#1e293b' },
      { label: 'Period Credits', val: `PKR ${fmtMoney(periodTotals.totalCredit)}`, color: '#047857' },
      { label: 'Closing Balance', val: `PKR ${fmtMoney(periodTotals.closingBalance)}`, color: '#1e3a8a' }
    ];
    kpis.forEach((k, idx) => {
      const bx = leftX + idx * (kpiW + 6);
      doc.rect(bx, curY, kpiW, 36).fillAndStroke('#f8fafc', '#cbd5e1');
      doc.fillColor('#64748b').font('Helvetica-Bold').fontSize(7.2).text(k.label.toUpperCase(), bx + 7, curY + 6, { width: kpiW - 14, lineBreak: false });
      doc.fillColor(k.color).font('Helvetica-Bold').fontSize(9.2).text(k.val, bx + 7, curY + 19, { width: kpiW - 14, lineBreak: false });
    });
    curY += 46;

    // Ledger Table (sum = 531pt; wide Type so BANK_OUTFLOW & FUEL_SUPPLIER_PAYMENT never split mid-word)
    const columns = [
      { label: 'Date', width: 50, align: 'left', noWrap: true },
      { label: 'Voucher #', width: 96, align: 'left', noWrap: false },
      { label: 'Type', width: 88, align: 'left', noWrap: true },
      { label: 'Description', width: 103, align: 'left', noWrap: false },
      { label: 'Debit', width: 64, align: 'right', noWrap: true },
      { label: 'Credit', width: 64, align: 'right', noWrap: true },
      { label: 'Balance', width: 66, align: 'right', noWrap: true }
    ];
    const padX = 5;
    const padY = 5;
    const headerH = 19;

    const drawColsHeader = (y) => {
      doc.rect(leftX, y, contentWidth, headerH).fill('#f1f5f9');
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(7.6);
      let hx = leftX;
      for (const col of columns) {
        doc.text(col.label, hx + padX, y + 6, { width: col.width - padX * 2, align: col.align, lineBreak: false });
        hx += col.width;
      }
      doc.moveTo(leftX, y + headerH).lineTo(leftX + contentWidth, y + headerH).lineWidth(0.6).strokeColor('#cbd5e1').stroke();
      return y + headerH;
    };

    curY = drawColsHeader(curY);

    const renderRow = (cells, isHighlight = false) => {
      const fontSize = isHighlight ? 7.6 : 7.3;
      doc.font(isHighlight ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      let maxH = 10;
      for (let i = 0; i < columns.length; i++) {
        const text = String(cells[i] ?? '—');
        const colW = Math.max(10, columns[i].width - padX * 2);
        const h = columns[i].noWrap ? fontSize + 2 : doc.heightOfString(text, { width: colW });
        if (h > maxH) maxH = h;
      }
      const rowH = Math.ceil(maxH + padY * 2);
      curY = ensureSpace(curY, rowH, drawColsHeader);
      if (isHighlight) doc.rect(leftX, curY, contentWidth, rowH).fill('#f8fafc');
      doc.fillColor(isHighlight ? '#0f172a' : '#1e293b').font(isHighlight ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      let rx = leftX;
      for (let i = 0; i < columns.length; i++) {
        doc.text(String(cells[i] ?? '—'), rx + padX, curY + padY, {
          width: Math.max(10, columns[i].width - padX * 2),
          align: columns[i].align,
          lineBreak: !columns[i].noWrap
        });
        rx += columns[i].width;
      }
      doc.moveTo(leftX, curY + rowH).lineTo(leftX + contentWidth, curY + rowH)
        .lineWidth(isHighlight ? 0.9 : 0.35).strokeColor(isHighlight ? '#334155' : '#e2e8f0').stroke();
      curY += rowH;
    };

    // Opening Balance Row
    renderRow([formatDateDMY(startDate), '—', 'OPEN', 'Opening Balance Brought Forward', '—', '—', fmtMoney(openingBalance)], true);

    if (rows.length === 0) {
      renderRow(['—', '—', '—', 'No posted transactions in selected date range.', '—', '—', fmtMoney(openingBalance)], false);
    } else {
      for (const r of rows) {
        renderRow([
          formatDateDMY(r.date),
          String(r.voucherNo || '—'),
          String(r.voucherType || 'JV'),
          String(r.description || '—'),
          r.debit > 0 ? fmtMoney(r.debit) : '—',
          r.credit > 0 ? fmtMoney(r.credit) : '—',
          fmtMoney(r.runningBalance)
        ], false);
      }
    }

    // Period Totals Row
    renderRow([
      'TOTAL',
      `${rows.length} row(s)`,
      '',
      'Period Totals & Closing Balance',
      fmtMoney(periodTotals.totalDebit),
      fmtMoney(periodTotals.totalCredit),
      fmtMoney(periodTotals.closingBalance)
    ], true);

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
        .text(`${pump.name}${pump.location ? ' — ' + pump.location : ''} | GL Ledger (${account.code})`, leftX, footerY, { width: 320, align: 'left', lineBreak: false })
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
    console.error('exportGlAccountLedgerPdf error:', err);
    if (!res.headersSent) {
      return res.status(500).json({ message: 'Failed to export GL account ledger PDF', error: err.message });
    }
  } finally {
    if (connection) connection.release();
  }
};

