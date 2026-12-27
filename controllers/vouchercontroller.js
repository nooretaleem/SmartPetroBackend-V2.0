const db = require('../models/db');
const { resolveBankGlAccountId } = require('../helpers/glHelper');

let voucherSchemaReady = false;

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? (Math.round(n * 100) / 100 || 0) : 0;
}

function normalizeDate(input) {
  if (!input) return new Date().toISOString().slice(0, 10);
  const str = String(input).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(str);
  return isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
}

async function ensureVoucherSchema(connection) {
  if (voucherSchemaReady) return;
  const alters = [
    `ALTER TABLE gl_journals ADD COLUMN voucher_no VARCHAR(40) NULL`,
    `ALTER TABLE gl_journals ADD COLUMN voucher_type VARCHAR(10) NULL`,
    `ALTER TABLE gl_journals ADD COLUMN shift_no VARCHAR(30) NULL`,
    `ALTER TABLE gl_journals ADD COLUMN status VARCHAR(20) NULL DEFAULT 'POSTED'`,
    `ALTER TABLE gl_journals ADD COLUMN reversed_journal_id INT NULL`
  ];
  for (const sql of alters) {
    try {
      await connection.execute(sql);
    } catch (err) {
      if (err.code !== 'ER_DUP_FIELDNAME' && err.code !== 'ER_NO_SUCH_TABLE') {
        throw err;
      }
    }
  }

  // Ensure Bank Card Clearing (1011), Shell Card Clearing (1012) & Card Charges (6020) exist idempotently
  const [cardAcc] = await connection.execute(
    `SELECT id FROM gl_accounts WHERE account_code = '1011' LIMIT 1`
  );
  if (!cardAcc.length) {
    await connection.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
       VALUES ('1011', 'Bank Card Settlement', 'ASSET', 'Cash & Bank', 'DEBIT')`
    );
  }

  const [shellAcc] = await connection.execute(
    `SELECT id FROM gl_accounts WHERE account_code = '1012' LIMIT 1`
  );
  if (!shellAcc.length) {
    await connection.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
       VALUES ('1012', 'Shell Card Clearing', 'ASSET', 'Cash & Bank', 'DEBIT')`
    );
  }

  const [mdrAcc] = await connection.execute(
    `SELECT id FROM gl_accounts WHERE account_code = '6020' LIMIT 1`
  );
  if (!mdrAcc.length) {
    await connection.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
       VALUES ('6020', 'Bank & Card Processing Charges', 'EXPENSE', 'Operating Expenses', 'DEBIT')`
    );
  }

  const [subsidyAcc] = await connection.execute(
    `SELECT id FROM gl_accounts WHERE account_code = '1120' LIMIT 1`
  );
  if (!subsidyAcc.length) {
    await connection.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
       VALUES ('1120', 'Govt Subsidy Receivable', 'ASSET', 'Current Assets', 'DEBIT')`
    );
  }

  voucherSchemaReady = true;
}

// GET /api/vouchers/card-clearing-summary
exports.getCardClearingSummary = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    await ensureVoucherSchema(connection);

    const [clearingRows] = await connection.execute(
      `SELECT ga.id, ga.account_code, ga.account_name,
              COALESCE(SUM(CASE WHEN gj.id IS NOT NULL THEN gjl.debit - gjl.credit ELSE 0 END), 0) AS unsettled_balance
       FROM gl_accounts ga
       LEFT JOIN gl_journal_lines gjl ON gjl.account_id = ga.id
       LEFT JOIN gl_journals gj ON gj.id = gjl.journal_id AND COALESCE(gj.status, 'POSTED') = 'POSTED'
       WHERE ga.account_code IN ('1011', '1012', '1013', '1120')
       GROUP BY ga.id, ga.account_code, ga.account_name`
    );
    const cardRow = clearingRows.find((r) => String(r.account_code) === '1011') || { id: null, account_code: '1011', account_name: 'Bank Card Settlement', unsettled_balance: 0 };
    const shellRow = clearingRows.find((r) => String(r.account_code) === '1012') || { id: null, account_code: '1012', account_name: 'Shell Card Clearing', unsettled_balance: 0 };
    const qrRow = clearingRows.find((r) => String(r.account_code) === '1013') || { id: null, account_code: '1013', account_name: 'QR Pay Settlement', unsettled_balance: 0 };
    const subsidyRow = clearingRows.find((r) => String(r.account_code) === '1120') || { id: null, account_code: '1120', account_name: 'Govt Subsidy Receivable', unsettled_balance: 0 };

    const [glAccounts] = await connection.execute(
      `SELECT id, account_code, account_name, account_type, statement_group, normal_balance
       FROM gl_accounts
       WHERE (Active = 1 OR Active IS NULL)
       ORDER BY account_code ASC`
    );

    const [bankAccounts] = await connection.execute(
      `SELECT a.ID AS id, a.AccountTitle AS account_title, a.AccountNo AS account_no,
              COALESCE(a.Balance, 0) AS balance, COALESCE(b.Name, '') AS bank_name
       FROM accounts a
       LEFT JOIN bank b ON b.ID = a.BankID
       WHERE (a.active = 1 OR a.active IS NULL)
       ORDER BY a.AccountTitle ASC`
    );

    const requestedSource = String(req.query.module_source || '').trim().toUpperCase();
    const allowedSources = ['JOURNAL_VOUCHER', 'BANK_VOUCHER'];
    const sourceFilterSql = allowedSources.includes(requestedSource)
      ? `module_source = ?`
      : `module_source IN ('JOURNAL_VOUCHER', 'BANK_VOUCHER', 'VOUCHER_REVERSAL', 'CLEARING_SETTLEMENT')`;
    const sourceParams = allowedSources.includes(requestedSource) ? [requestedSource] : [];

    const [recentVouchers] = await connection.execute(
      `SELECT id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date,
              voucher_no, voucher_type, shift_no, description,
              module_source, total_amount, COALESCE(status, 'POSTED') AS status,
              reversed_journal_id, CB
       FROM gl_journals
       WHERE ${sourceFilterSql}
       ORDER BY id DESC
       LIMIT 30`,
      sourceParams
    );

    return res.status(200).json({
      creditCardClearing: {
        accountId: cardRow.id ? Number(cardRow.id) : null,
        accountCode: cardRow.account_code,
        accountName: cardRow.account_name,
        unsettledBalance: round2(cardRow.unsettled_balance)
      },
      shellClearing: {
        accountId: shellRow.id ? Number(shellRow.id) : null,
        accountCode: shellRow.account_code,
        accountName: shellRow.account_name,
        unsettledBalance: round2(shellRow.unsettled_balance)
      },
      qrPayClearing: {
        accountId: qrRow.id ? Number(qrRow.id) : null,
        accountCode: qrRow.account_code,
        accountName: qrRow.account_name,
        unsettledBalance: round2(qrRow.unsettled_balance)
      },
      govtSubsidyClearing: {
        accountId: subsidyRow.id ? Number(subsidyRow.id) : null,
        accountCode: subsidyRow.account_code,
        accountName: subsidyRow.account_name,
        unsettledBalance: round2(subsidyRow.unsettled_balance)
      },
      glAccounts,
      bankAccounts: bankAccounts.map((b) => ({
        id: Number(b.id),
        label: b.bank_name ? `${b.bank_name} — ${b.account_title}` : b.account_title,
        accountNo: b.account_no || '',
        balance: round2(b.balance)
      })),
      recentVouchers
    });
  } catch (err) {
    console.error('getCardClearingSummary error:', err);
    return res.status(500).json({ message: 'Failed to load voucher summary', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

// POST /api/vouchers
exports.createVoucher = async (req, res) => {
  let connection;
  let txStarted = false;
  try {
    const body = req.body || {};
    const voucherType = ['JV', 'BPV', 'BRV'].includes(String(body.voucher_type || 'JV').toUpperCase())
      ? String(body.voucher_type || 'JV').toUpperCase()
      : 'JV';
    const entryDate = normalizeDate(body.entry_date);
    const shiftNo = body.shift_no ? String(body.shift_no).trim().slice(0, 30) : null;
    const description = String(body.description || `${voucherType} Entry`).trim().slice(0, 255);
    const createdBy = String(body.CB || body.created_by || 'System').trim().slice(0, 45) || 'System';
    const rawLines = Array.isArray(body.lines) ? body.lines : [];

    if (rawLines.length < 2) {
      return res.status(400).json({ message: 'At least 2 journal lines are required.' });
    }

    const parsedLines = [];
    let totalDebit = 0;
    let totalCredit = 0;

    for (let i = 0; i < rawLines.length; i++) {
      const l = rawLines[i] || {};
      const debit = round2(l.debit);
      const credit = round2(l.credit);
      const accountId = parseInt(l.account_id, 10) || null;
      const bankAccountId = parseInt(l.bank_account_id, 10) || null;

      if (debit < 0 || credit < 0) {
        return res.status(400).json({ message: `Line ${i + 1}: debit and credit cannot be negative.` });
      }
      if (debit > 0 && credit > 0) {
        return res.status(400).json({ message: `Line ${i + 1}: cannot have both debit and credit on the same line.` });
      }
      if (debit === 0 && credit === 0) {
        return res.status(400).json({ message: `Line ${i + 1}: enter a debit or credit amount.` });
      }
      if (!accountId && !bankAccountId) {
        return res.status(400).json({ message: `Line ${i + 1}: GL account or bank account is required.` });
      }

      totalDebit = round2(totalDebit + debit);
      totalCredit = round2(totalCredit + credit);
      parsedLines.push({
        accountId,
        bankAccountId,
        debit,
        credit,
        memo: l.memo ? String(l.memo).trim().slice(0, 200) : ''
      });
    }

    if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) > 0.005) {
      return res.status(400).json({
        message: `Voucher is out of balance (Dr: ${totalDebit.toFixed(2)}, Cr: ${totalCredit.toFixed(2)}).`
      });
    }

    connection = await db.getConnection();
    await ensureVoucherSchema(connection);
    await connection.beginTransaction();
    txStarted = true;

    const explicitSource = String(body.module_source || '').trim().toUpperCase();
    const moduleSource = ['JOURNAL_VOUCHER', 'BANK_VOUCHER'].includes(explicitSource)
      ? explicitSource
      : (voucherType === 'JV' ? 'JOURNAL_VOUCHER' : 'BANK_VOUCHER');

    if (moduleSource === 'BANK_VOUCHER' && !parsedLines.some((l) => Boolean(l.bankAccountId))) {
      await connection.rollback();
      txStarted = false;
      return res.status(400).json({ message: 'Bank Voucher requires at least one line with an active Bank Account selected.' });
    }

    // Safeguard 1: Inspect referenced GL accounts for BPV inverted-normal-balance, clearing duplicate, and JV negative-cash guards
    const lineAccountIds = [...new Set(parsedLines.map((l) => l.accountId).filter(Boolean))];
    const glMetaById = new Map();
    if (lineAccountIds.length > 0) {
      const ph = lineAccountIds.map(() => '?').join(',');
      const [metaRows] = await connection.execute(
        `SELECT id, account_code, account_name, account_type, normal_balance FROM gl_accounts WHERE id IN (${ph})`,
        lineAccountIds
      );
      for (const m of metaRows) {
        glMetaById.set(Number(m.id), m);
      }
    }

    if (voucherType === 'BPV') {
      for (const l of parsedLines) {
        const meta = l.accountId ? glMetaById.get(Number(l.accountId)) : null;
        if (meta && String(meta.account_type).toUpperCase() === 'EXPENSE' && String(meta.normal_balance).toUpperCase() === 'CREDIT') {
          await connection.rollback();
          txStarted = false;
          return res.status(400).json({
            message: `Blocked BPV: Expense account ${meta.account_code} (${meta.account_name}) has an inverted CREDIT normal balance. Fix it in Chart of Accounts first.`
          });
        }
      }
    }

    // Safeguard 2: Block duplicate clearing settlement (1011 / 1013 / 1120) on same date + amount + description unless explicitly overridden
    const settlesClearing = parsedLines.some((l) => {
      const meta = l.accountId ? glMetaById.get(Number(l.accountId)) : null;
      return l.credit > 0 && meta && ['1011', '1013', '1120'].includes(String(meta.account_code));
    });
    if (settlesClearing && !body.allowDuplicate) {
      const [dupRows] = await connection.execute(
        `SELECT id, voucher_no FROM gl_journals
         WHERE entry_date = ? AND ABS(total_amount - ?) < 0.01 AND description = ? AND COALESCE(status, 'POSTED') = 'POSTED'
         LIMIT 1`,
        [entryDate, totalDebit, description]
      );
      if (dupRows.length > 0) {
        await connection.rollback();
        txStarted = false;
        return res.status(409).json({
          message: `Duplicate clearing settlement detected (${dupRows[0].voucher_no || `GL-${dupRows[0].id}`}) for the same date, amount, and description.`
        });
      }
    }

    // Safeguard 3: Block manual JV crediting 1000 Cash in Hand into negative balance unless explicitly confirmed with reason
    if (voucherType === 'JV') {
      const cashCreditTotal = parsedLines.reduce((sum, l) => {
        const meta = l.accountId ? glMetaById.get(Number(l.accountId)) : null;
        return (l.credit > 0 && meta && String(meta.account_code) === '1000') ? round2(sum + l.credit) : sum;
      }, 0);
      if (cashCreditTotal > 0 && !body.allowNegativeCash) {
        const [[cashBalRow]] = await connection.execute(
          `SELECT COALESCE(SUM(gjl.debit - gjl.credit), 0) AS bal
           FROM gl_accounts ga
           LEFT JOIN gl_journal_lines gjl ON gjl.account_id = ga.id
           WHERE ga.account_code = '1000'`
        );
        const curCash = round2(cashBalRow?.bal || 0);
        if (curCash - cashCreditTotal < -0.005) {
          await connection.rollback();
          txStarted = false;
          return res.status(400).json({
            message: `Blocked JV: Crediting 1000 Cash in Hand by PKR ${cashCreditTotal.toFixed(2)} would push balance negative (current: PKR ${curCash.toFixed(2)}).`
          });
        }
      }
    }

    const voucherNo = body.voucher_no
      ? String(body.voucher_no).trim().slice(0, 40)
      : `${voucherType}-${entryDate.replace(/-/g, '')}-${Date.now().toString().slice(-4)}`;

    const [jRes] = await connection.execute(
      `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB, voucher_no, voucher_type, shift_no, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'POSTED')`,
      [entryDate, description, moduleSource, totalDebit, createdBy, voucherNo, voucherType, shiftNo]
    );
    const journalId = Number(jRes.insertId);

    for (const line of parsedLines) {
      let resolvedGlId = line.accountId;

      if (line.bankAccountId) {
        const [accRows] = await connection.execute(
          `SELECT ID, AccountTitle, COALESCE(Balance, 0) AS Balance FROM accounts WHERE ID = ? AND (active = 1 OR active IS NULL) FOR UPDATE`,
          [line.bankAccountId]
        );
        if (!accRows.length) {
          await connection.rollback();
          txStarted = false;
          return res.status(400).json({ message: `Bank account #${line.bankAccountId} not found or inactive.` });
        }
        const curBal = round2(accRows[0].Balance);
        const delta = round2(line.debit - line.credit);
        if (delta < 0 && curBal + delta < -0.005) {
          await connection.rollback();
          txStarted = false;
          return res.status(400).json({ message: `Insufficient balance in ${accRows[0].AccountTitle}.` });
        }
        await connection.execute(
          `UPDATE accounts SET Balance = COALESCE(Balance, 0) + ?, MB = ?, MD = NOW() WHERE ID = ?`,
          [delta, createdBy, line.bankAccountId]
        );
        await connection.execute(
          `INSERT INTO transactions (AccountID, Purpose, Debit, Credit, Date, PaymentMode, ReferenceNo, CB, MB, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            line.bankAccountId,
            line.memo || description,
            line.credit > 0 ? line.credit : 0,
            line.debit > 0 ? line.debit : 0,
            entryDate,
            voucherType,
            voucherNo,
            createdBy,
            createdBy
          ]
        );
        if (!resolvedGlId) {
          resolvedGlId = await resolveBankGlAccountId(connection, line.bankAccountId);
        }
      }

      await connection.execute(
        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit)
         VALUES (?, ?, ?, ?)`,
        [journalId, resolvedGlId, line.debit, line.credit]
      );
    }

    await connection.commit();
    txStarted = false;

    return res.status(201).json({
      message: `Voucher ${voucherNo} posted successfully.`,
      journalId,
      voucherNo,
      totalAmount: totalDebit
    });
  } catch (err) {
    if (connection && txStarted) {
      try { await connection.rollback(); } catch (_) {}
    }
    console.error('createVoucher error:', err);
    return res.status(500).json({ message: 'Failed to post voucher', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};

// POST /api/vouchers/:id/reverse
exports.reverseVoucher = async (req, res) => {
  let connection;
  let txStarted = false;
  try {
    const originalId = parseInt(req.params.id, 10);
    if (!originalId || originalId <= 0) {
      return res.status(400).json({ message: 'Valid voucher journal ID is required.' });
    }
    const createdBy = String(req.body?.CB || req.body?.created_by || 'System').trim().slice(0, 45) || 'System';

    connection = await db.getConnection();
    await ensureVoucherSchema(connection);
    await connection.beginTransaction();
    txStarted = true;

    const [origRows] = await connection.execute(
      `SELECT id, entry_date, description, voucher_no, voucher_type, shift_no, total_amount, COALESCE(status, 'POSTED') AS status
       FROM gl_journals WHERE id = ? FOR UPDATE`,
      [originalId]
    );
    if (!origRows.length) {
      await connection.rollback();
      txStarted = false;
      return res.status(404).json({ message: 'Voucher not found.' });
    }
    const orig = origRows[0];
    if (String(orig.status).toUpperCase() === 'REVERSED') {
      await connection.rollback();
      txStarted = false;
      return res.status(400).json({ message: 'Voucher is already reversed.' });
    }

    const [origLines] = await connection.execute(
      `SELECT account_id, debit, credit FROM gl_journal_lines WHERE journal_id = ?`,
      [originalId]
    );
    if (origLines.length < 2) {
      await connection.rollback();
      txStarted = false;
      return res.status(400).json({ message: 'Original voucher has no valid lines to reverse.' });
    }

    const revDate = new Date().toISOString().slice(0, 10);
    const revVoucherNo = orig.voucher_no ? `REV-${orig.voucher_no}`.slice(0, 40) : `REV-${originalId}`;
    const revDesc = `REVERSAL of ${orig.voucher_no || `GL-${originalId}`}: ${orig.description || ''}`.slice(0, 255);

    const [revRes] = await connection.execute(
      `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, CB, voucher_no, voucher_type, shift_no, status)
       VALUES (?, ?, 'VOUCHER_REVERSAL', ?, ?, ?, ?, ?, ?, 'POSTED')`,
      [revDate, revDesc, originalId, round2(orig.total_amount), createdBy, revVoucherNo, orig.voucher_type || 'JV', orig.shift_no || null]
    );
    const reversalJournalId = Number(revRes.insertId);

    for (const l of origLines) {
      await connection.execute(
        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit)
         VALUES (?, ?, ?, ?)`,
        [reversalJournalId, l.account_id, round2(l.credit), round2(l.debit)]
      );
    }

    await connection.execute(
      `UPDATE gl_journals SET status = 'REVERSED', reversed_journal_id = ? WHERE id = ?`,
      [reversalJournalId, originalId]
    );

    // Atomic bank subledger sync: deactivate linked bank transactions & recompute accounts.Balance
    if (orig.voucher_no) {
      const [linkedTxs] = await connection.execute(
        `SELECT DISTINCT AccountID FROM transactions WHERE ReferenceNo = ? AND (Active = 1 OR Active IS NULL) AND AccountID IS NOT NULL`,
        [orig.voucher_no]
      );
      if (linkedTxs.length > 0) {
        await connection.execute(
          `UPDATE transactions SET Active = 0, MD = NOW() WHERE ReferenceNo = ? AND (Active = 1 OR Active IS NULL)`,
          [orig.voucher_no]
        );
        for (const txRow of linkedTxs) {
          const accId = Number(txRow.AccountID);
          if (!accId) continue;
          const [[accInfo]] = await connection.execute(
            `SELECT a.OpeningBalance,
                    (SELECT MAX(gjl.debit) FROM gl_journals gj JOIN gl_journal_lines gjl ON gjl.journal_id = gj.id AND gjl.debit > 0
                     WHERE gj.module_source = 'OPENING_BANK' AND gj.module_link_id = a.ID) AS gl_opening
             FROM accounts a WHERE a.ID = ? FOR UPDATE`,
            [accId]
          );
          const opening = Number(accInfo?.OpeningBalance ?? accInfo?.gl_opening ?? 0) || 0;
          const [[txSum]] = await connection.execute(
            `SELECT COALESCE(SUM(Credit - Debit), 0) AS net FROM transactions WHERE AccountID = ? AND (Active = 1 OR Active IS NULL)`,
            [accId]
          );
          const newBal = round2(opening + (Number(txSum?.net) || 0));
          await connection.execute(
            `UPDATE accounts SET Balance = ?, MD = NOW() WHERE ID = ?`,
            [newBal, accId]
          );
        }
      }
    }

    await connection.commit();
    txStarted = false;

    return res.status(201).json({
      message: `Voucher reversed cleanly via ${revVoucherNo}.`,
      originalJournalId: originalId,
      reversalJournalId,
      voucherNo: revVoucherNo
    });
  } catch (err) {
    if (connection && txStarted) {
      try { await connection.rollback(); } catch (_) {}
    }
    console.error('reverseVoucher error:', err);
    return res.status(500).json({ message: 'Failed to reverse voucher', error: err.message });
  } finally {
    if (connection) connection.release();
  }
};


const VALID_ACCOUNT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'];
const VALID_NORMAL_BALANCES = ['DEBIT', 'CREDIT'];

// GET /api/gl-accounts
exports.getGlAccounts = async (req, res) => {
  try {
    const [rows] = await db.execute(
      `SELECT id, account_code, account_name, account_type, statement_group, normal_balance,
              COALESCE(Active, 1) AS Active
       FROM gl_accounts
       ORDER BY account_code ASC`
    );
    return res.status(200).json(rows || []);
  } catch (err) {
    console.error('getGlAccounts error:', err);
    return res.status(500).json({ message: 'Failed to load Chart of Accounts', error: err.message });
  }
};

// POST /api/gl-accounts (Create or Update when body.id is provided)
exports.saveGlAccount = async (req, res) => {
  try {
    const body = req.body || {};
    const id = parseInt(body.id, 10) || null;
    const accountCode = String(body.account_code || '').trim().slice(0, 30);
    const accountName = String(body.account_name || '').trim().slice(0, 120);
    const accountType = String(body.account_type || '').trim().toUpperCase();
    const normalBalance = String(body.normal_balance || '').trim().toUpperCase();
    const statementGroup = String(body.statement_group || '').trim().slice(0, 80) || 'General';
    const active = body.Active === 0 || body.Active === false ? 0 : 1;

    if (!accountCode || !accountName) {
      return res.status(400).json({ message: 'account_code and account_name are required.' });
    }
    if (!VALID_ACCOUNT_TYPES.includes(accountType)) {
      return res.status(400).json({ message: `account_type must be one of: ${VALID_ACCOUNT_TYPES.join(', ')}` });
    }
    if (!VALID_NORMAL_BALANCES.includes(normalBalance)) {
      return res.status(400).json({ message: 'normal_balance must be DEBIT or CREDIT.' });
    }

    const dupSql = id
      ? `SELECT id FROM gl_accounts WHERE account_code = ? AND id <> ? LIMIT 1`
      : `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`;
    const dupParams = id ? [accountCode, id] : [accountCode];
    const [dupRows] = await db.execute(dupSql, dupParams);
    if (dupRows.length > 0) {
      return res.status(409).json({ message: `Account code '${accountCode}' already exists.` });
    }

    if (id) {
      await db.execute(
        `UPDATE gl_accounts
         SET account_code = ?, account_name = ?, account_type = ?, statement_group = ?, normal_balance = ?, Active = ?
         WHERE id = ?`,
        [accountCode, accountName, accountType, statementGroup, normalBalance, active, id]
      );
      return res.status(200).json({ message: `Account ${accountCode} updated.`, id });
    }

    const [ins] = await db.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance, Active)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accountCode, accountName, accountType, statementGroup, normalBalance, active]
    );
    return res.status(201).json({ message: `Account ${accountCode} created.`, id: Number(ins.insertId) });
  } catch (err) {
    console.error('saveGlAccount error:', err);
    return res.status(500).json({ message: 'Failed to save GL account', error: err.message });
  }
};

// PATCH /api/gl-accounts/:id/active
exports.toggleGlAccountActive = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id || id <= 0) {
      return res.status(400).json({ message: 'Valid GL account ID is required.' });
    }
    const nextActive = req.body?.Active === 0 || req.body?.Active === false ? 0 : 1;
    await db.execute(`UPDATE gl_accounts SET Active = ? WHERE id = ?`, [nextActive, id]);
    return res.status(200).json({ message: nextActive ? 'Account activated.' : 'Account deactivated.', id, Active: nextActive });
  } catch (err) {
    console.error('toggleGlAccountActive error:', err);
    return res.status(500).json({ message: 'Failed to update account status', error: err.message });
  }
};
