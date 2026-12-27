const db = require('../models/db');

function round2(v) {
  const n = Number(v || 0);
  return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
}

async function ensureGlAccount(connection, code, name, type, group, normalBalance) {
  const [rows] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`, [code]);
  if (rows.length > 0) return Number(rows[0].id);
  const [ins] = await connection.execute(
    `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
     VALUES (?, ?, ?, ?, ?)`,
    [code, name, type, group, normalBalance]
  );
  return Number(ins.insertId);
}

async function assertGlBalanced(connection) {
  const [unbalanced] = await connection.execute(`
    SELECT gj.id, ROUND(COALESCE(SUM(gjl.debit - gjl.credit), 0), 2) AS diff
    FROM gl_journals gj
    LEFT JOIN gl_journal_lines gjl ON gjl.journal_id = gj.id
    GROUP BY gj.id
    HAVING ABS(COALESCE(SUM(gjl.debit - gjl.credit), 0)) > 0.005 OR COUNT(gjl.id) = 0
    LIMIT 5
  `);
  if (unbalanced.length > 0) {
    throw new Error(`GL balance assertion failed before COMMIT: ${JSON.stringify(unbalanced)}`);
  }
}

// PUT /api/accounts/:id/opening-balance
exports.updateBankOpeningBalance = async (req, res) => {
  const accountId = parseInt(req.params.id, 10);
  const newOpening = round2(req.body?.opening_balance ?? req.body?.OpeningBalance);
  const updatedBy = String(req.body?.MB || req.body?.updated_by || 'Admin').trim().slice(0, 45) || 'Admin';
  if (!accountId || accountId <= 0) {
    return res.status(400).json({ success: false, message: 'Valid bank account ID is required.' });
  }
  if (newOpening < 0) {
    return res.status(400).json({ success: false, message: 'Opening balance cannot be negative.' });
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [accRows] = await connection.execute(
      `SELECT ID, AccountTitle, AccountNo, OpeningBalance, Balance FROM accounts WHERE ID = ? FOR UPDATE`,
      [accountId]
    );
    if (!accRows.length) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Bank account not found.' });
    }
    const acc = accRows[0];
    const oldOpening = round2(acc.OpeningBalance);

    const [[txSum]] = await connection.execute(
      `SELECT COALESCE(SUM(Credit - Debit), 0) AS net FROM transactions WHERE AccountID = ? AND (Active = 1 OR Active IS NULL)`,
      [accountId]
    );
    const newBalance = round2(newOpening + (Number(txSum?.net) || 0));

    await connection.execute(
      `UPDATE accounts SET OpeningBalance = ?, Balance = ?, MB = ?, MD = NOW() WHERE ID = ?`,
      [newOpening, newBalance, updatedBy, accountId]
    );

    const bankGlId = await ensureGlAccount(connection, '1010', 'Main Bank Account', 'ASSET', 'Cash & Bank', 'DEBIT');
    const equityGlId = await ensureGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');

    const [obJournals] = await connection.execute(
      `SELECT id FROM gl_journals WHERE module_source = 'OPENING_BANK' AND module_link_id = ? ORDER BY id DESC LIMIT 1`,
      [accountId]
    );
    if (obJournals.length > 0) {
      const jId = Number(obJournals[0].id);
      await connection.execute(`UPDATE gl_journals SET total_amount = ? WHERE id = ?`, [newOpening, jId]);
      await connection.execute(`DELETE FROM gl_journal_lines WHERE journal_id = ?`, [jId]);
      if (newOpening > 0) {
        await connection.execute(
          `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
          [jId, bankGlId, newOpening, jId, equityGlId, newOpening]
        );
      } else {
        await connection.execute(`DELETE FROM gl_journals WHERE id = ?`, [jId]);
      }
    } else if (newOpening > 0) {
      const today = new Date().toISOString().slice(0, 10);
      const [jRes] = await connection.execute(
        `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, status, CB)
         VALUES (?, ?, 'OPENING_BANK', ?, ?, 'POSTED', ?)`,
        [today, `Initial Bank Balance - ${acc.AccountTitle} (${acc.AccountNo || accountId})`, accountId, newOpening, updatedBy]
      );
      const jId = Number(jRes.insertId);
      await connection.execute(
        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
        [jId, bankGlId, newOpening, jId, equityGlId, newOpening]
      );
    }

    await assertGlBalanced(connection);
    await connection.commit();

    return res.status(200).json({
      success: true,
      message: 'Bank account opening balance updated and GL balanced.',
      accountId,
      oldOpening,
      newOpening,
      newBalance
    });
  } catch (err) {
    if (connection) {
      try { await connection.rollback(); } catch (_) {}
    }
    console.error('updateBankOpeningBalance error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update bank opening balance.' });
  } finally {
    if (connection) connection.release();
  }
};

// PUT /api/fuel-suppliers/:id/opening-payables
exports.updateSupplierOpeningPayables = async (req, res) => {
  const supplierId = parseInt(req.params.id, 10);
  const newOpening = round2(req.body?.opening_payables ?? req.body?.openingPayables);
  const updatedBy = String(req.body?.MB || req.body?.updated_by || 'Admin').trim().slice(0, 45) || 'Admin';
  if (!supplierId || supplierId <= 0) {
    return res.status(400).json({ success: false, message: 'Valid fuel supplier ID is required.' });
  }
  if (newOpening < 0) {
    return res.status(400).json({ success: false, message: 'Opening payables cannot be negative.' });
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [supRows] = await connection.execute(
      `SELECT id, name, opening_payables, payables_balance FROM fuel_suppliers WHERE id = ? FOR UPDATE`,
      [supplierId]
    );
    if (!supRows.length) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Fuel supplier not found.' });
    }
    const sup = supRows[0];
    const oldOpening = round2(sup.opening_payables);

    const equityGlId = await ensureGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');
    const apGlId = await ensureGlAccount(connection, '2000', 'Accounts Payable (Suppliers)', 'LIABILITY', 'Accounts Payable', 'CREDIT');

    const [adjRows] = await connection.execute(
      `SELECT id, gl_journal_id FROM fuel_supplier_ledger
       WHERE fuel_supplier_id = ? AND transaction_type = 'ADJUSTMENT' AND (active = 1 OR active IS NULL)
       ORDER BY id ASC LIMIT 1`,
      [supplierId]
    );

    let glJournalId = adjRows.length > 0 && adjRows[0].gl_journal_id ? Number(adjRows[0].gl_journal_id) : null;
    if (glJournalId) {
      await connection.execute(`UPDATE gl_journals SET total_amount = ? WHERE id = ?`, [newOpening, glJournalId]);
      await connection.execute(`DELETE FROM gl_journal_lines WHERE journal_id = ?`, [glJournalId]);
      if (newOpening > 0) {
        await connection.execute(
          `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
          [glJournalId, equityGlId, newOpening, glJournalId, apGlId, newOpening]
        );
      } else {
        await connection.execute(`DELETE FROM gl_journals WHERE id = ?`, [glJournalId]);
        glJournalId = null;
      }
    } else if (newOpening > 0) {
      const today = new Date().toISOString().slice(0, 10);
      const [jRes] = await connection.execute(
        `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, status, CB)
         VALUES (?, ?, 'FUEL_SUPPLIER_OPENING_ADJUST', ?, ?, 'POSTED', ?)`,
        [today, `Opening Payables Adjustment - Fuel Supplier ${sup.name}`, supplierId, newOpening, updatedBy]
      );
      glJournalId = Number(jRes.insertId);
      await connection.execute(
        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
        [glJournalId, equityGlId, newOpening, glJournalId, apGlId, newOpening]
      );
    }

    if (adjRows.length > 0) {
      await connection.execute(
        `UPDATE fuel_supplier_ledger
         SET credit_amount = ?, description = ?, gl_journal_id = ?, md = NOW()
         WHERE id = ?`,
        [newOpening, `Opening payables adjusted by +${newOpening.toFixed(2)}`, glJournalId, adjRows[0].id]
      );
    } else if (newOpening > 0) {
      const today = new Date().toISOString().slice(0, 10);
      await connection.execute(
        `INSERT INTO fuel_supplier_ledger
         (fuel_supplier_id, entry_date, transaction_type, description, credit_amount, debit_amount, advance_amount, payables_balance_after, gl_journal_id, active)
         VALUES (?, ?, 'ADJUSTMENT', ?, ?, 0, 0, ?, ?, 1)`,
        [supplierId, today, `Opening payables adjusted by +${newOpening.toFixed(2)}`, newOpening, newOpening, glJournalId]
      );
    }

    // Recompute chronological payables_balance_after snapshots for all active rows
    const [allRows] = await connection.execute(
      `SELECT id, transaction_type, credit_amount, debit_amount
       FROM fuel_supplier_ledger
       WHERE fuel_supplier_id = ? AND (active = 1 OR active IS NULL)
       ORDER BY entry_date ASC, COALESCE(gl_journal_id, 0) ASC, id ASC`,
      [supplierId]
    );
    let running = 0;
    for (const r of allRows) {
      if (String(r.transaction_type || '').toUpperCase() !== 'CREDIT_LIMIT_ADJUST') {
        running = round2(running + (Number(r.credit_amount) || 0) - (Number(r.debit_amount) || 0));
        await connection.execute(`UPDATE fuel_supplier_ledger SET payables_balance_after = ? WHERE id = ?`, [running, r.id]);
      }
    }

    await connection.execute(
      `UPDATE fuel_suppliers SET opening_payables = ?, payables_balance = ?, md = NOW() WHERE id = ?`,
      [newOpening, running, supplierId]
    );

    await assertGlBalanced(connection);
    await connection.commit();

    return res.status(200).json({
      success: true,
      message: 'Supplier opening payables updated and ledger/GL reconciled.',
      supplierId,
      oldOpening,
      newOpening,
      newPayablesBalance: running
    });
  } catch (err) {
    if (connection) {
      try { await connection.rollback(); } catch (_) {}
    }
    console.error('updateSupplierOpeningPayables error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update supplier opening payables.' });
  } finally {
    if (connection) connection.release();
  }
};

// PUT /api/fuel-station-customers/:id/opening-dues
exports.updateCustomerOpeningDues = async (req, res) => {
  const customerId = parseInt(req.params.id, 10);
  const newOpening = round2(req.body?.previous_dues ?? req.body?.Previous_Dues ?? req.body?.opening_dues);
  const updatedBy = String(req.body?.MB || req.body?.updated_by || 'Admin').trim().slice(0, 45) || 'Admin';
  if (!customerId || customerId <= 0) {
    return res.status(400).json({ success: false, message: 'Valid customer ID is required.' });
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [custRows] = await connection.execute(
      `SELECT customer_id AS id, customer_name AS name, Previous_Dues FROM fuel_station_customer WHERE customer_id = ? FOR UPDATE`,
      [customerId]
    );
    if (!custRows.length) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }
    const cust = custRows[0];
    const oldOpening = round2(cust.Previous_Dues);

    await connection.execute(
      `UPDATE fuel_station_customer SET Previous_Dues = ?, MD = NOW() WHERE customer_id = ?`,
      [newOpening, customerId]
    );

    const arGlId = await ensureGlAccount(connection, '1100', 'Accounts Receivable (Customers)', 'ASSET', 'Accounts Receivable', 'DEBIT');
    const advGlId = await ensureGlAccount(connection, '2100', 'Customer Advances', 'LIABILITY', 'Current Liabilities', 'CREDIT');
    const equityGlId = await ensureGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');

    const [obJournals] = await connection.execute(
      `SELECT id FROM gl_journals WHERE module_source = 'CUSTOMER_OPENING_DUES' AND module_link_id = ? ORDER BY id DESC LIMIT 1`,
      [customerId]
    );
    const absAmt = Math.abs(newOpening);
    const debitAccId = newOpening >= 0 ? arGlId : equityGlId;
    const creditAccId = newOpening >= 0 ? equityGlId : advGlId;

    if (obJournals.length > 0) {
      const jId = Number(obJournals[0].id);
      await connection.execute(`DELETE FROM gl_journal_lines WHERE journal_id = ?`, [jId]);
      if (absAmt > 0) {
        await connection.execute(`UPDATE gl_journals SET total_amount = ? WHERE id = ?`, [absAmt, jId]);
        await connection.execute(
          `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
          [jId, debitAccId, absAmt, jId, creditAccId, absAmt]
        );
      } else {
        await connection.execute(`DELETE FROM gl_journals WHERE id = ?`, [jId]);
      }
    } else if (absAmt > 0) {
      const today = new Date().toISOString().slice(0, 10);
      const [jRes] = await connection.execute(
        `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, status, CB)
         VALUES (?, ?, 'CUSTOMER_OPENING_DUES', ?, ?, 'POSTED', ?)`,
        [today, `Opening Balance Adjustment - Customer ${cust.name || customerId}`, customerId, absAmt, updatedBy]
      );
      const jId = Number(jRes.insertId);
      await connection.execute(
        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
        [jId, debitAccId, absAmt, jId, creditAccId, absAmt]
      );
    }

    await assertGlBalanced(connection);
    await connection.commit();

    return res.status(200).json({
      success: true,
      message: 'Customer opening dues updated and GL balanced.',
      customerId,
      oldOpening,
      newOpening
    });
  } catch (err) {
    if (connection) {
      try { await connection.rollback(); } catch (_) {}
    }
    console.error('updateCustomerOpeningDues error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to update customer opening dues.' });
  } finally {
    if (connection) connection.release();
  }
};

