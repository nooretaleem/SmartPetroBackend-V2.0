const db = require('../models/db');
const { processFIFOCogs } = require('../helpers/fifoEngine');
const { resolveBankGlAccountId } = require('../helpers/glHelper');

function resolveAuditUser(body) {
  const b = body || {};
  return b.MB || b.CB || b.userName || b.username || b.UserName || b.createdBy || b.modifiedBy || b.current_user || 'System';
}

function parsePositiveIntOrNull(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return null;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function resolveUserIdOrNull(body, req = null, extraKeys = []) {
  const b = body || {};
  const candidates = [
    ...extraKeys.map((k) => b[k]),
    b.userid,
    b.userId,
    b.user_id,
    b.cb_id,
    b.mb_id,
    b.created_by_id,
    b.modified_by_id,
    req?.user?.id,
    req?.user?.userid,
    req?.user?.userId,
    b.CB,
    b.cb,
    b.MB,
    b.mb,
    b.current_user,
    b.createdBy,
    b.modifiedBy
  ];
  for (const val of candidates) {
    const parsed = parsePositiveIntOrNull(val);
    if (parsed !== null) return parsed;
  }
  return null;
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

const PAYMENT_MODE_REFERENCE_MAX_LEN = 150;

function trimOrNull(value, maxLen = 150) {
  if (value == null) return null;
  const cleaned = String(value).trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.substring(0, maxLen) : cleaned;
}

/**
 * Normalizes cash_outflow_owner.person_type, mapping any case/spacing variant
 * of "Credit Customer" to "Local" as required by the DB/ledger contract.
 */
function normalizeOwnerWithdrawalPersonType(rawType, defaultType = 'Manager') {
  const trimmed = String(rawType ?? '').trim();
  if (!trimmed) return defaultType;
  if (trimmed.replace(/\s+/g, ' ').toLowerCase() === 'credit customer') {
    return 'Local';
  }
  return trimmed;
}

function resolveOwnerWithdrawalPersonId(withdrawal) {
  if (!withdrawal || typeof withdrawal !== 'object') return null;
  const raw = withdrawal.personId
    ?? withdrawal.person_id
    ?? withdrawal.creditCustomerId
    ?? withdrawal.credit_customer_id
    ?? withdrawal.dealerId
    ?? withdrawal.dealer_id
    ?? null;
  if (raw == null || raw === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Normalizes slip numbers from an array of entries or a comma-separated string
 * into an array of trimmed non-empty strings.
 */
function normalizeSlipNumbers(value) {
  if (value == null) return [];
  const rawItems = Array.isArray(value) ? value : [value];
  return rawItems
    .flatMap((entry) => (entry == null ? [] : String(entry).split(',')))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizeDailyPaymentMode(value) {
  if (value == null) return null;
  const key = String(value).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  if (key === 'CASH' || key === 'CASH_IN_HAND') return 'CASH';
  if (key === 'BANK_CARD' || key === 'CARD' || key === 'BANKCARD' || key === 'CREDIT_CARD' || key === 'DEBIT_CARD' || key === 'POS' || key === 'SWIPE' || key === 'CREDIT_DEBIT_SWIPE') {
    return 'BANK_CARD';
  }
  if (key === 'SHELL_CARD' || key === 'SHELL' || key === 'SHELLCARD') {
    return 'SHELL_CARD';
  }
  if (key === 'QR_PAY' || key === 'QR' || key === 'QRPAY' || key === 'RAAST' || key === 'JAZZCASH' || key === 'EASYPAISA') {
    return 'QR_PAY';
  }
  if (key === 'GOVT_SUBSIDY' || key === 'GOVT' || key === 'SUBSIDY' || key === 'GOVERNMENT_SUBSIDY' || key === 'GOV_SUBSIDY') {
    return 'GOVT_SUBSIDY';
  }
  return null;
}

function normalizePaymentModeRows(rawRows, defaultCbInt = null, defaultMbInt = null) {
  const list = Array.isArray(rawRows) ? rawRows : (rawRows ? [rawRows] : []);
  const rows = [];
  const totalsByMode = {
    CASH: 0,
    BANK_CARD: 0,
    SHELL_CARD: 0,
    QR_PAY: 0,
    GOVT_SUBSIDY: 0
  };
  let nonCashGrossTotal = 0;
  let nonCashNetTotal = 0;
  let totalServiceCharges = 0;

  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const rawModeInput = raw.payment_mode ?? raw.paymentMode ?? raw.mode ?? 'CASH';
    const paymentMode = normalizeDailyPaymentMode(rawModeInput);
    if (!paymentMode) {
      const err = new Error(`Unsupported payment_mode "${rawModeInput}". Expected CASH, BANK_CARD, SHELL_CARD, QR_PAY, or GOVT_SUBSIDY.`);
      err.statusCode = 400;
      throw err;
    }

    const parsedAmount = raw.amount ?? raw.gross_amount ?? raw.grossAmount;
    const parsedNetInput = raw.net_amount ?? raw.netAmount;
    const hasAmount = parsedAmount != null && parsedAmount !== '';
    const hasNet = parsedNetInput != null && parsedNetInput !== '';
    const hasExplicitServiceCharges = raw.service_charges !== undefined || raw.serviceCharges !== undefined;
    let serviceCharges = paymentMode === 'CASH'
      ? 0
      : (raw.service_charges != null || raw.serviceCharges != null
        ? roundMoney(Number(raw.service_charges ?? raw.serviceCharges ?? 0) || 0)
        : 0);
    let amount = hasAmount
      ? roundMoney(Number(parsedAmount) || 0)
      : (hasNet ? roundMoney((Number(parsedNetInput) || 0) + serviceCharges) : 0);

    if (amount <= 0 && !hasNet) {
      continue;
    }
    if (amount < 0 || serviceCharges < 0 || (hasNet && roundMoney(Number(parsedNetInput) || 0) < 0)) {
      const err = new Error(`Payment mode "${paymentMode}" cannot have negative amount or service charges.`);
      err.statusCode = 400;
      throw err;
    }
    if (serviceCharges > amount) {
      const err = new Error(`Service charges (${serviceCharges.toFixed(2)}) cannot exceed gross amount (${amount.toFixed(2)}) for ${paymentMode}.`);
      err.statusCode = 400;
      throw err;
    }

    if (amount <= 0) {
      continue;
    }

    let netAmount;
    if (paymentMode === 'CASH') {
      serviceCharges = 0;
      netAmount = amount;
    } else {
      netAmount = hasNet && !hasExplicitServiceCharges
        ? roundMoney(Math.max(0, Math.min(amount, Number(parsedNetInput) || 0)))
        : roundMoney(Math.max(0, amount - serviceCharges));
      if (!hasAmount || (!hasExplicitServiceCharges && hasNet)) {
        serviceCharges = roundMoney(Math.max(0, amount - netAmount));
      }
    }

    const customerId = parsePositiveIntOrNull(raw.customer_id ?? raw.customerId);
    const rawBankAccountId = raw.bank_account_id ?? raw.bankAccountId ?? raw.account_id ?? raw.accountId;
    const hasRawBankAccountId = rawBankAccountId !== undefined && rawBankAccountId !== null && String(rawBankAccountId).trim() !== '';
    const bankAccountId = (paymentMode === 'CASH' || paymentMode === 'GOVT_SUBSIDY') ? null : parsePositiveIntOrNull(rawBankAccountId);
    if (paymentMode !== 'CASH' && paymentMode !== 'GOVT_SUBSIDY' && hasRawBankAccountId && bankAccountId === null) {
      const err = new Error(`Invalid bank_account_id "${rawBankAccountId}" for ${paymentMode}. Expected a valid active Manage Banks account ID.`);
      err.statusCode = 400;
      throw err;
    }
    const txCount = parsePositiveIntOrNull(raw.tx_count ?? raw.txCount);
    const cb = parsePositiveIntOrNull(raw.cb ?? raw.CB) ?? defaultCbInt;
    const mb = defaultMbInt ?? parsePositiveIntOrNull(raw.mb ?? raw.MB) ?? cb;
    const rawSlipNumbers = raw.slip_numbers ?? raw.slipNumbers;
    const slipNumbers = rawSlipNumbers != null
      ? normalizeSlipNumbers(rawSlipNumbers)
      : [];
    const referenceNo = slipNumbers.length > 0
      ? trimOrNull(slipNumbers.join(', '), PAYMENT_MODE_REFERENCE_MAX_LEN)
      : trimOrNull(raw.reference_no ?? raw.referenceNo, PAYMENT_MODE_REFERENCE_MAX_LEN);

    const normalizedRow = {
      payment_mode: paymentMode,
      customer_id: customerId,
      bank_account_id: bankAccountId,
      amount,
      service_charges: serviceCharges,
      net_amount: netAmount,
      batch_no: trimOrNull(raw.batch_no ?? raw.batchNo, 100),
      tx_count: txCount,
      reference_no: referenceNo,
      notes: trimOrNull(raw.notes, 500),
      cb,
      mb
    };
    rows.push(normalizedRow);

    totalsByMode[paymentMode] = roundMoney((totalsByMode[paymentMode] || 0) + amount);
    if (paymentMode !== 'CASH') {
      nonCashGrossTotal = roundMoney(nonCashGrossTotal + amount);
      nonCashNetTotal = roundMoney(nonCashNetTotal + netAmount);
      totalServiceCharges = roundMoney(totalServiceCharges + serviceCharges);
    }
  }

  return {
    rows,
    totalsByMode,
    nonCashGrossTotal,
    nonCashNetTotal,
    totalServiceCharges
  };
}

let paymentModesSchemaReady = false;
let paymentModesSchemaMeta = { linkCol: 'daily_entry_id', hasGlJournalId: true };
async function ensurePaymentModesSchema(connection) {
  if (paymentModesSchemaReady) return paymentModesSchemaMeta;
  const [tableRows] = await connection.execute(`SHOW TABLES LIKE 'daily_sales_payment_modes'`);
  if (!tableRows || tableRows.length === 0) {
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS daily_sales_payment_modes (
        id INT NOT NULL AUTO_INCREMENT,
        daily_entry_id INT NOT NULL,
        pump_id INT NOT NULL,
        entry_date DATE NOT NULL,
        payment_mode ENUM('CASH','BANK_CARD','SHELL_CARD','QR_PAY','GOVT_SUBSIDY') NOT NULL DEFAULT 'CASH',
        customer_id INT DEFAULT NULL,
        bank_account_id INT UNSIGNED DEFAULT NULL,
        amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
        service_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00,
        net_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
        batch_no VARCHAR(100) DEFAULT NULL,
        tx_count INT DEFAULT NULL,
        reference_no VARCHAR(150) DEFAULT NULL,
        notes VARCHAR(500) DEFAULT NULL,
        gl_journal_id INT DEFAULT NULL,
        cb INT DEFAULT NULL,
        mb INT DEFAULT NULL,
        cd DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        md DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        active TINYINT(1) NOT NULL DEFAULT 1,
        PRIMARY KEY (id),
        KEY idx_dspm_daily_entry (daily_entry_id),
        KEY idx_dspm_pump_date (pump_id, entry_date),
        KEY idx_dspm_mode (payment_mode),
        KEY idx_dspm_bank_account (bank_account_id),
        CONSTRAINT fk_dspm_daily_entry FOREIGN KEY (daily_entry_id) REFERENCES daily_sales_entries (id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
    `);
    paymentModesSchemaMeta = { linkCol: 'daily_entry_id', hasGlJournalId: true };
    paymentModesSchemaReady = true;
    return paymentModesSchemaMeta;
  }

  const [colRows] = await connection.execute(`SHOW COLUMNS FROM daily_sales_payment_modes`);
  const colMap = new Map((colRows || []).map((c) => [String(c.Field).toLowerCase(), c]));
  const linkCol = colMap.has('daily_entry_id')
    ? 'daily_entry_id'
    : (colMap.has('daily_sale_id') ? 'daily_sale_id' : 'daily_entry_id');
  const hasGlJournalId = colMap.has('gl_journal_id');

  const safeAlter = async (sql) => {
    try {
      await connection.execute(sql);
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e;
    }
  };

    if (colMap.size > 0) {
      if (!colMap.has('pump_id')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN pump_id INT NOT NULL DEFAULT 0 AFTER \`${linkCol}\``);
      if (!colMap.has('entry_date')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN entry_date DATE NULL AFTER pump_id`);
      if (!colMap.has('customer_id')) {
        await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN customer_id INT DEFAULT NULL AFTER payment_mode`);
      } else if (String(colMap.get('customer_id')?.Null || '').toUpperCase() === 'NO') {
        await safeAlter(`ALTER TABLE daily_sales_payment_modes MODIFY COLUMN customer_id INT DEFAULT NULL`);
      }
      if (!colMap.has('bank_account_id')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN bank_account_id INT UNSIGNED DEFAULT NULL`);
      if (!colMap.has('amount')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN amount DECIMAL(12,2) NOT NULL DEFAULT 0.00`);
      if (!colMap.has('service_charges')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN service_charges DECIMAL(12,2) NOT NULL DEFAULT 0.00`);
      if (!colMap.has('net_amount')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN net_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00`);
      if (!colMap.has('batch_no')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN batch_no VARCHAR(100) DEFAULT NULL`);
      if (!colMap.has('tx_count')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN tx_count INT DEFAULT NULL`);
      if (!colMap.has('reference_no')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN reference_no VARCHAR(150) DEFAULT NULL`);
      if (!colMap.has('notes')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN notes VARCHAR(500) DEFAULT NULL`);
      if (!colMap.has('cb')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN cb INT DEFAULT NULL`);
      if (!colMap.has('mb')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN mb INT DEFAULT NULL`);
      if (!colMap.has('cd')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN cd DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP`);
      if (!colMap.has('md')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN md DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`);
      if (!colMap.has('active')) await safeAlter(`ALTER TABLE daily_sales_payment_modes ADD COLUMN active TINYINT(1) NOT NULL DEFAULT 1`);
      if (colMap.has('payment_mode') && !String(colMap.get('payment_mode')?.Type || '').toUpperCase().includes('GOVT_SUBSIDY')) {
        await safeAlter(`ALTER TABLE daily_sales_payment_modes MODIFY COLUMN payment_mode ENUM('CASH','BANK_CARD','SHELL_CARD','QR_PAY','GOVT_SUBSIDY') NOT NULL DEFAULT 'CASH'`);
      }
    }

    await ensureGlAccountByCode(connection, '1120', 'Govt Subsidy Receivable', 'ASSET', 'Current Assets', 'DEBIT');

    paymentModesSchemaMeta = { linkCol, hasGlJournalId };
    paymentModesSchemaReady = true;
    return paymentModesSchemaMeta;
  }

  async function ensureGlAccountByCode(connection, code, name, type, statementGroup, normalBalance) {
    const [rows] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`, [code]);
    if (rows && rows.length > 0) {
      return Number(rows[0].id);
    }
    const [ins] = await connection.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
     VALUES (?, ?, ?, ?, ?)`,
      [code, name, type, statementGroup, normalBalance]
    );
    return Number(ins.insertId);
  }

  async function resolveSettlementGlAccountForPaymentMode(connection, mode, bankAccountId = null) {
    if (mode === 'GOVT_SUBSIDY') {
      return ensureGlAccountByCode(connection, '1120', 'Govt Subsidy Receivable', 'ASSET', 'Current Assets', 'DEBIT');
    }
    if (bankAccountId && Number(bankAccountId) > 0) {
      const resolvedBankGlId = await resolveBankGlAccountId(connection, Number(bankAccountId));
      if (resolvedBankGlId) {
        return resolvedBankGlId;
      }
    }
    if (mode === 'BANK_CARD') {
      return ensureGlAccountByCode(connection, '1011', 'Bank Card Settlement', 'ASSET', 'Cash & Bank', 'DEBIT');
    }
    if (mode === 'SHELL_CARD') {
      return ensureGlAccountByCode(connection, '1012', 'Shell Card Receivable', 'ASSET', 'Cash & Bank', 'DEBIT');
    }
    if (mode === 'QR_PAY') {
      return ensureGlAccountByCode(connection, '1013', 'QR Pay Settlement', 'ASSET', 'Cash & Bank', 'DEBIT');
    }
    return ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
  }

  /**
   * Validates that every non-null bank_account_id on non-cash payment modes
   * references an existing active row in Manage Banks (`accounts.active = 1`).
   */
  async function validateActiveBankAccountsForPaymentModes(connection, paymentModeRows = []) {
    const bankAccountIds = [...new Set(
      (paymentModeRows || [])
        .filter((pm) => pm && pm.payment_mode !== 'CASH' && pm.bank_account_id != null)
        .map((pm) => Number(pm.bank_account_id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )];
    if (bankAccountIds.length === 0) {
      return new Map();
    }

    const placeholders = bankAccountIds.map(() => '?').join(', ');
    const [accountRows] = await connection.execute(
      `SELECT ID, active, AccountTitle, AccountNo
       FROM accounts
       WHERE ID IN (${placeholders})
       FOR UPDATE`,
      bankAccountIds
    );

    const accountMap = new Map();
    for (const row of (accountRows || [])) {
      accountMap.set(Number(row.ID), row);
    }

    for (const accountId of bankAccountIds) {
      const acc = accountMap.get(accountId);
      if (!acc) {
        const err = new Error(`Selected bank account (ID ${accountId}) does not exist.`);
        err.statusCode = 400;
        throw err;
      }
      const isActive = Number(acc.active ?? acc.Active ?? 0) === 1;
      if (!isActive) {
        const label = acc.AccountTitle ? `"${String(acc.AccountTitle).trim()}" (ID ${accountId})` : `ID ${accountId}`;
        const err = new Error(`Selected bank account ${label} is inactive. Please select an active Manage Banks account.`);
        err.statusCode = 400;
        throw err;
      }
    }

    return accountMap;
  }

  async function getLatestCashManagementIdByDailyEntryId(executor, dailyEntryId) {
    const [rows] = await executor.execute(
      `SELECT id
     FROM cash_management
     WHERE daily_entry_id = ? AND Active = 1
     ORDER BY id DESC
     LIMIT 1`,
      [dailyEntryId]
    );

    if (!rows || rows.length === 0) {
      return null;
    }

    const id = Number(rows[0].id);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  /**
   * Normalize date string to YYYY-MM-DD format
   * Accepts: YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, ISO string
   */
  function normalizeDateFormat(dateString) {
    if (!dateString) return null;
    if (typeof dateString === 'string') {
      dateString = dateString.trim();
      if (!dateString) return null;
    }

    // If already in YYYY-MM-DD format, return as is
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
      return dateString;
    }

    // Try to parse ISO string or JavaScript Date
    const date = new Date(dateString);
    if (!isNaN(date.getTime())) {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    // Try DD/MM/YYYY format
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(dateString)) {
      const [day, month, year] = dateString.split('/');
      return `${year}-${month}-${day}`;
    }

    // Try DD-MM-YYYY format
    if (/^\d{2}-\d{2}-\d{4}$/.test(dateString)) {
      const [day, month, year] = dateString.split('-');
      return `${year}-${month}-${day}`;
    }

    // Return as is if format is unrecognized
    return dateString;
  }

  /**
   * Returns true when entryDate (YYYY-MM-DD or Date/ISO) precedes the pump's creation date (DATE(CD)).
   */
  function isEntryDateBeforePumpCreation(entryDate, pumpRow) {
    if (!entryDate || !pumpRow) return false;
    const normalizedEntry = entryDate instanceof Date && !isNaN(entryDate.getTime())
      ? `${entryDate.getFullYear()}-${String(entryDate.getMonth() + 1).padStart(2, '0')}-${String(entryDate.getDate()).padStart(2, '0')}`
      : normalizeDateFormat(String(entryDate).trim());
    if (!normalizedEntry || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedEntry)) return false;

    const rawCd = pumpRow.pump_created_date || pumpRow.created_date || pumpRow.CD;
    if (!rawCd) return false;
    const pumpCreatedDate = rawCd instanceof Date && !isNaN(rawCd.getTime())
      ? `${rawCd.getFullYear()}-${String(rawCd.getMonth() + 1).padStart(2, '0')}-${String(rawCd.getDate()).padStart(2, '0')}`
      : normalizeDateFormat(String(rawCd).trim());
    if (!pumpCreatedDate || !/^\d{4}-\d{2}-\d{2}$/.test(pumpCreatedDate)) return false;

    return normalizedEntry < pumpCreatedDate;
  }

  /**
   * Returns { locked: true, latestEntryDate } if an active daily_sales_entries row
   * exists for pumpId with a newer entry_date than entryDate.
   */
  async function checkNewerDailyEntryExists(connection, pumpId, entryDate) {
    const numericPumpId = parsePositiveIntOrNull(pumpId);
    const normalizedEntryDate = entryDate instanceof Date && !isNaN(entryDate.getTime())
      ? `${entryDate.getFullYear()}-${String(entryDate.getMonth() + 1).padStart(2, '0')}-${String(entryDate.getDate()).padStart(2, '0')}`
      : normalizeDateFormat(entryDate);

    if (!numericPumpId || !normalizedEntryDate || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedEntryDate)) {
      return { locked: false, latestEntryDate: null };
    }

    const [rows] = await connection.execute(
      `SELECT DATE_FORMAT(MAX(DATE(entry_date)), '%Y-%m-%d') AS latest_entry_date
       FROM daily_sales_entries
       WHERE pump_id = ? AND Active = 1`,
      [numericPumpId]
    );
    const latestEntryDate = rows && rows[0] && rows[0].latest_entry_date
      ? String(rows[0].latest_entry_date).trim()
      : null;

    if (latestEntryDate && normalizedEntryDate && latestEntryDate > normalizedEntryDate) {
      return { locked: true, latestEntryDate };
    }

    return { locked: false, latestEntryDate };
  }

  /**
   * Guards daily-entry edit/update endpoints inside a transaction: if a newer active
   * daily_sales_entries row exists for the same pump, rolls back and sends HTTP 400.
   */
  async function guardDailyEntryEditLock(connection, res, { dailyEntryId = null, pumpId = null, entryDate = null } = {}) {
    let resolvedPumpId = pumpId;
    let resolvedEntryDate = entryDate;

    if ((!resolvedPumpId || !resolvedEntryDate) && dailyEntryId) {
      const [rows] = await connection.execute(
        `SELECT pump_id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date
         FROM daily_sales_entries
         WHERE id = ?
         LIMIT 1`,
        [dailyEntryId]
      );
      if (rows && rows[0]) {
        resolvedPumpId = resolvedPumpId || rows[0].pump_id;
        resolvedEntryDate = resolvedEntryDate || rows[0].entry_date;
      }
    }

    const lockCheck = await checkNewerDailyEntryExists(connection, resolvedPumpId, resolvedEntryDate);
    if (lockCheck.locked) {
      await connection.rollback();
      res.status(400).json({
        message: 'Cannot edit: a newer daily sales entry already exists',
        latestEntryDate: lockCheck.latestEntryDate
      });
      return true;
    }

    return false;
  }

  function normalizeTankFuelKey(value) {
    const key = String(value || '').trim().toLowerCase();
    if (!key) return 'unknown';
    if (key === 'petrol' || key === 'pmg' || key === 'ms' || key === 'super') return 'petrol';
    if (key === 'diesel' || key === 'hsd') return 'diesel';
    if (key.includes('mobile') || key.includes('lube')) return 'mobileOil';
    return key; // Preserve custom fuel types like 'v-power', 'hobc', 'hi-octane'
  }

  /**
   * Normalize credit sale fuel_type to match credit_sales.fuel_type ENUM('Petrol', 'Diesel', 'Mobile Oil').
   */
  function normalizeCreditSaleFuelType(value) {
    const key = String(value || '').trim().toLowerCase();
    if (!key) return 'Petrol';
    if (
      key.includes('mobile') ||
      key.includes('mobil') ||
      key.includes('lube') ||
      key === 'oil'
    ) {
      return 'Mobile Oil';
    }
    if (key.includes('diesel') || key.includes('hsd')) {
      return 'Diesel';
    }
    if (
      key.includes('petrol') ||
      key.includes('pmg') ||
      key.includes('super') ||
      key.includes('v-power') ||
      key.includes('vpower') ||
      key.includes('v power') ||
      key === 'ms' ||
      key.includes('hobc') ||
      key.includes('octane')
    ) {
      return 'Petrol';
    }
    if (key.includes('oil')) {
      return 'Mobile Oil';
    }
    return 'Petrol';
  }

  function normalizeContainerTypeKey(value) {
    return String(value || '').trim().toLowerCase();
  }

  function normalizeContainerLitersKey(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num.toFixed(2) : '0.00';
  }

  function formatContainerTypeLabel(value) {
    const cleaned = String(value || '').trim();
    if (!cleaned) return null;
    const lower = cleaned.toLowerCase();
    const canonical = {
      can: 'Can',
      carton: 'Carton',
      drum: 'Drum',
      dew: 'Dew',
      bottle: 'Bottle',
      bucket: 'Bucket'
    };
    if (canonical[lower]) return canonical[lower];
    return lower.replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  /** Round fuel quantity to 4 decimal places for DECIMAL(12,4) columns. */
  function roundQuantity4(value) {
    const num = Number(value || 0);
    return Number.isFinite(num) ? Number(num.toFixed(4)) : 0;
  }

  /** Safely release a pooled MySQL connection inside a finally block. */
  function releaseConnectionSafely(connection) {
    if (!connection) return;
    try {
      connection.release();
    } catch (releaseErr) {
      console.error('Error releasing connection:', releaseErr.message);
    }
  }

  function getTankBaseLevel(row) {
    const hasClosing = row.closing_level !== null && row.closing_level !== undefined;
    const hasOpening = row.opening_level !== null && row.opening_level !== undefined;
    const received = Number(row.received_quantity || 0);

    if (hasClosing) {
      return Number(row.closing_level || 0) + received;
    }

    if (hasOpening) {
      return Number(row.opening_level || 0) + received;
    }

    // If no dip-based level exists, keep current tank level as the source of truth.
    return Number(row.current_level || 0);
  }

  function resolveNozzleNetSold(nozzle) {
    const grossSold = Math.max(Number(nozzle?.digital?.sold || 0), Number(nozzle?.mechanical?.sold || 0));
    const tankReturn = Math.max(0, Number(nozzle?.tank_return ?? nozzle?.digital?.tankReturn ?? 0) || 0);
    const hasExplicitPositiveActual = nozzle?.actual_sale != null && Number(nozzle.actual_sale) > 0;
    if (tankReturn > 0) {
      return nozzle?.actual_sale != null
        ? Math.max(0, Number(nozzle.actual_sale))
        : Math.max(0, grossSold - tankReturn);
    }
    return hasExplicitPositiveActual ? Number(nozzle.actual_sale) : grossSold;
  }

  async function syncTankInventoryAndStockForDailyEntry(connection, {
    dailyEntryId,
    pumpId,
    machines,
    allowUnallocatedTankStock,
    cb,
    mb
  }) {


    const soldByFuel = {};
    const tanksByFuel = {};
    const unallocatedByFuel = {};

    for (const machine of machines || []) {
      for (const nozzle of machine.nozzles || []) {
        const sold = resolveNozzleNetSold(nozzle);
        const fuelKey = normalizeTankFuelKey(nozzle.nozzle_type || nozzle.fuelType || machine.fuelType || 'Petrol');
        if (fuelKey && fuelKey !== 'unknown') {
          soldByFuel[fuelKey] = (soldByFuel[fuelKey] || 0) + sold;
        }
      }
    }

    const [tankRows] = await connection.execute(
      `SELECT
        ft.id AS tank_id,
        ft.pump_id,
        ft.fuel_type,
        ft.current_level,
        ft.tank_number,
        dti.id AS inventory_id,
        dti.opening_level,
        dti.closing_level,
        dti.received_quantity,
        dti.purchase_reference
     FROM fuel_tanks ft
     LEFT JOIN daily_tank_inventory dti
       ON dti.daily_entry_id = ?
      AND dti.tank_id = ft.id
      AND dti.Active = 1
     WHERE ft.pump_id = ?
       AND ft.Active = 1
     ORDER BY ft.fuel_type, ft.tank_number, ft.id`,
      [dailyEntryId, pumpId]
    );

    for (const row of tankRows || []) {
      const fuelKey = normalizeTankFuelKey(row.fuel_type);
      if (fuelKey && fuelKey !== 'unknown') {
        if (!tanksByFuel[fuelKey]) tanksByFuel[fuelKey] = [];
        tanksByFuel[fuelKey].push(row);
      }
    }

    for (const fuelKey of Object.keys(tanksByFuel)) {
      const fuelTanks = tanksByFuel[fuelKey] || [];
      let remainingSold = Number(soldByFuel[fuelKey] || 0);
      let _fornextCurrentLevel = 0;// used to keep negative currrent level in case of insufficient stock and unallocated sold quantity for variance calculation
      for (const tank of fuelTanks) {
        // Requirement: opening snapshot must come from live fuel_tanks.current_level at submit time.
        const baseLevel = Math.max(0, Number(tank.current_level || 0));
        const soldQty = Math.min(baseLevel, remainingSold);
        remainingSold = Math.max(0, remainingSold - soldQty);
        const nextCurrentLevel = Math.max(0, baseLevel - soldQty);

        if (tank.inventory_id) {
          await connection.execute(
            `UPDATE daily_tank_inventory
           SET opening_level = ?,
               closing_level = ?,
               sold_quantity = ?,
               MB = ?,
               md = NOW()
           WHERE id = ?`,
            [baseLevel, nextCurrentLevel, soldQty, mb, tank.inventory_id]
          );
        } else {
          await connection.execute(
            `INSERT INTO daily_tank_inventory
             (daily_entry_id, tank_id, opening_level, closing_level, received_quantity, sold_quantity, purchase_reference, cd, md, CB, MB, Active)
           VALUES (?, ?, ?, ?, 0, ?, NULL, NOW(), NOW(), ?, ?, 1)`,
            [dailyEntryId, tank.tank_id, baseLevel, nextCurrentLevel, soldQty, cb, mb]
          );
        }

        await connection.execute(
          `UPDATE fuel_tanks
         SET current_level = ?,
             MB = ?,
             MD = NOW()
         WHERE id = ?
           AND pump_id = ?
           AND Active = 1`,
          [nextCurrentLevel, mb, tank.tank_id, pumpId]
        );
      }

      if (remainingSold > 0.0001) {
        const exceededQty = Number(remainingSold);
        unallocatedByFuel[fuelKey] = exceededQty;

        // Store exceeded sold quantity as negative variance on this fuel's last tank for the day.
        const varianceTank = fuelTanks.length > 0 ? fuelTanks[fuelTanks.length - 1] : null;
        if (varianceTank && varianceTank.tank_id) {
          await connection.execute(
            `UPDATE daily_tank_inventory
           SET stock_variance = COALESCE(stock_variance, 0) - ?,
               MB = ?,
               md = NOW()
           WHERE daily_entry_id = ?
             AND tank_id = ?
             AND Active = 1`,
            [exceededQty, mb, dailyEntryId, varianceTank.tank_id]
          );
          console.log('exceededQty' + exceededQty);
          await connection.execute(
            `UPDATE fuel_tanks
         SET current_level = ?,
             MB = ?,
             MD = NOW()
         WHERE id = ?
           AND pump_id = ?
           AND Active = 1`,
            [-exceededQty, mb, varianceTank.tank_id, pumpId]
          );
        }

        if (!allowUnallocatedTankStock) {
          throw new Error(`Insufficient ${fuelKey} tank stock for daily sales. Remaining unallocated sold quantity: ${remainingSold} L`);
        }
      }
    }

    // tank_returns liters were already excluded via resolveNozzleNetSold(nozzle) above,
    // so fuel_tanks.current_level and daily_tank_inventory.closing_level already reflect net liters sold
    // without adding tank_returns back a second time.
    return { unallocatedByFuel };
  }

  function getRateFromFuelTypeAndPayloadRates(fuelType, rates, fuelRatesList = []) {
    const clean = String(fuelType || '').trim();
    const lower = clean.toLowerCase();
    const token = lower.replace(/[\s_-]+/g, '');
    const payloadRates = rates || {};
    const byFuelTypeRates = payloadRates.byFuelType || {};

    const matchedDynamicKey = Object.keys(byFuelTypeRates).find((k) => {
      const kLower = String(k || '').trim().toLowerCase();
      return kLower === lower || kLower.replace(/[\s_-]+/g, '') === token;
    });
    if (matchedDynamicKey && Number(byFuelTypeRates[matchedDynamicKey]) > 0) {
      return Number(byFuelTypeRates[matchedDynamicKey]);
    }

    if (Array.isArray(fuelRatesList) && fuelRatesList.length > 0) {
      const matchedCard = fuelRatesList.find((item) => {
        const nameLower = String(item?.name || item?.fuel_type_name || '').trim().toLowerCase();
        return nameLower === lower || nameLower.replace(/[\s_-]+/g, '') === token;
      });
      const cardRate = Number(matchedCard?.rate ?? matchedCard?.rate_per_liter ?? 0);
      if (cardRate > 0) {
        return cardRate;
      }
    }

    const key = normalizeTankFuelKey(clean);
    if (key === 'diesel') return Number(payloadRates.diesel || 0) || 0;
    if (key === 'mobileOil') return Number(payloadRates.mobileOil || 0) || 0;
    if (key === 'petrol') return Number(payloadRates.petrol || 0) || 0;
    if (normalizeCreditSaleFuelType(clean) === 'Petrol') return Number(payloadRates.petrol || 0) || 0;
    return 0;
  }

  function normalizeRecoveryPaymentMode(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return 'Cash in Hand';

    if (raw === 'daily_sales_cash' || raw === 'daily sales cash' || raw === 'daily-sales-cash') {
      return 'Daily Sales Cash';
    }
    if (raw === 'bank_account' || raw === 'bank account' || raw === 'bank-account' || raw === 'bank') {
      return 'Bank Account';
    }
    if (raw === 'cash_in_hand' || raw === 'cash in hand' || raw === 'cash-in-hand' || raw === 'cash') {
      return 'Cash in Hand';
    }
    if (raw === 'account') return 'account';
    if (raw === 'depo') return 'depo';

    if (raw.includes('daily') && raw.includes('cash')) return 'Daily Sales Cash';
    if (raw.includes('bank')) return 'Bank Account';
    if (raw.includes('cash')) return 'Cash in Hand';
    if (raw.includes('depo')) return 'depo';
    if (raw.includes('account')) return 'account';

    return 'Cash in Hand';
  }

  function getRecoveryPaymentMode(recovery) {
    const candidates = [recovery?.payment_mode, recovery?.received_in, recovery?.payment_method];
    const normalized = candidates
      .filter((val) => val != null && String(val).trim() !== '')
      .map((val) => normalizeRecoveryPaymentMode(val));

    if (normalized.includes('Bank Account')) return 'Bank Account';
    if (normalized.includes('Daily Sales Cash')) return 'Daily Sales Cash';
    return normalized[0] || 'Cash in Hand';
  }

  function isRecoveryCashMode(normalizedMode) {
    return normalizedMode === 'Daily Sales Cash' || normalizedMode === 'Cash in Hand';
  }

  function formatCustomerLedgerRecoveryReceivedIn(normalizedMode) {
    const mode = String(normalizedMode || '').trim().toLowerCase();
    if (mode === 'bank account' || mode === 'bank_account' || mode === 'account' || mode === 'bank') return 'Bank Account';
    if (mode === 'daily sales cash' || mode === 'daily_sales_cash') return 'Daily Sales Cash';
    if (mode === 'depo') return 'Dealer / Depo';
    return 'Cash in Hand';
  }

  /**
   * Validates that every Bank Account recovery with positive amount provides a valid
   * active Manage Banks account ID (`accounts.active = 1`) and locks those rows.
   */
  async function validateActiveBankAccountsForRecoveries(connection, recoveries = []) {
    const bankAccountIds = [];
    for (let idx = 0; idx < (recoveries || []).length; idx++) {
      const recovery = recoveries[idx];
      const amount = Number(recovery?.amount || 0) || 0;
      if (amount <= 0) continue;
      if (getRecoveryPaymentMode(recovery) !== 'Bank Account') continue;

      const rawBankAccountId = recovery?.bank_account_id ?? recovery?.bankAccountId ?? recovery?.account_id ?? recovery?.accountId;
      const bankAccountId = parsePositiveIntOrNull(rawBankAccountId);
      if (!bankAccountId) {
        const err = new Error(`Recovery #${idx + 1}: valid active bank_account_id is required when payment_mode is Bank Account.`);
        err.statusCode = 400;
        throw err;
      }
      bankAccountIds.push(bankAccountId);
    }

    if (bankAccountIds.length === 0) {
      return new Map();
    }

    return validateActiveBankAccountsForPaymentModes(
      connection,
      [...new Set(bankAccountIds)].map((id) => ({ payment_mode: 'BANK', bank_account_id: id }))
    );
  }

  async function creditBankAccountForRecovery(connection, {
    bankAccountId,
    amount,
    entryDate,
    purpose,
    referenceNo,
    cb,
    mb
  }) {
    const safeCb = cb != null && String(cb).trim() !== '' ? String(cb).trim().slice(0, 45) : null;
    const safeMb = mb != null && String(mb).trim() !== '' ? String(mb).trim().slice(0, 45) : safeCb;
    const [accUpdateRes] = await connection.execute(
      `UPDATE accounts SET Balance = COALESCE(Balance, 0) + ?, MB = ?, MD = NOW() WHERE ID = ? AND active = 1`,
      [amount, safeMb, bankAccountId]
    );
    if (!accUpdateRes || Number(accUpdateRes.affectedRows || 0) === 0) {
      const err = new Error(`Selected bank account (ID ${bankAccountId}) is invalid or inactive.`);
      err.statusCode = 400;
      throw err;
    }

    const [txRes] = await connection.execute(
      `INSERT INTO transactions (AccountID, Purpose, Debit, Credit, Date, PaymentMode, ReferenceNo, CB, MB, active)
       VALUES (?, ?, 0, ?, ?, 'Bank Account', ?, ?, ?, 1)`,
      [bankAccountId, purpose, amount, entryDate, referenceNo, safeCb, safeMb]
    );
    return txRes?.insertId ? Number(txRes.insertId) : null;
  }

  async function insertFuelStationRecoveryRow(connection, hasBankAccountIdCol, {
    customerId,
    wsCustomerId,
    pumpId,
    transactionId,
    bankAccountId,
    recoveryDate,
    amount,
    paymentMode,
    reference,
    cb,
    mb
  }) {
    if (hasBankAccountIdCol) {
      await connection.execute(
        `INSERT INTO fuel_station_customer_recoveries
         (customer_id, ws_customer_id, station_id, transactionID, bank_account_id, fuel_type, recovery_date, amount, payment_mode, reference, CB, MB, CD, MD, Active)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
        [customerId, wsCustomerId, pumpId, transactionId, bankAccountId, recoveryDate, amount, paymentMode, reference, cb, mb]
      );
      return;
    }

    await connection.execute(
      `INSERT INTO fuel_station_customer_recoveries
       (customer_id, ws_customer_id, station_id, transactionID, fuel_type, recovery_date, amount, payment_mode, reference, CB, MB, CD, MD, Active)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
      [customerId, wsCustomerId, pumpId, transactionId, recoveryDate, amount, paymentMode, reference, cb, mb]
    );
  }

  async function appendCustomerLedgerEntry(connection, {
    customerId,
    refType,
    receivedIn,
    purpose,
    debit = 0,
    credit = 0,
    cb = null,
    mb = null
  }) {
    if (!customerId || Number(customerId) <= 0) return null;
    const normalizedRefType = String(refType || '').trim().toUpperCase() === 'RECOVERY' ? 'RECOVERY' : 'SALE';
    const safeReceivedIn = String(receivedIn || (normalizedRefType === 'RECOVERY' ? 'Cash in Hand' : 'Credit Sale')).trim().substring(0, 100);
    const safePurpose = String(purpose || (normalizedRefType === 'RECOVERY' ? 'Customer Recovery' : 'Fuel Sale')).trim().substring(0, 250);
    const debitAmt = roundMoney(Math.max(0, Number(debit) || 0));
    const creditAmt = roundMoney(Math.max(0, Number(credit) || 0));

    const [lastLedgerRows] = await connection.execute(
      `SELECT balance FROM customer_ledger WHERE customer_id = ? AND Active = 1 ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [customerId]
    );
    const currentLedgerBal = lastLedgerRows && lastLedgerRows.length > 0 ? Number(lastLedgerRows[0].balance) || 0 : 0;
    const newLedgerBal = roundMoney(currentLedgerBal + debitAmt - creditAmt);

    const [insResult] = await connection.execute(
      `INSERT INTO customer_ledger (customer_id, ref_type, received_in, purpose, debit, credit, balance, CB, MB, CD, Active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), 1)`,
      [customerId, normalizedRefType, safeReceivedIn, safePurpose, debitAmt, creditAmt, newLedgerBal, cb, mb]
    );

    return {
      id: insResult?.insertId || null,
      previousBalance: currentLedgerBal,
      newBalance: newLedgerBal
    };
  }

  async function deactivateCustomerLedgerForEntry(connection, dailyEntryId, mb = null) {
    if (!dailyEntryId || Number(dailyEntryId) <= 0) return;
    await connection.execute(
      `UPDATE customer_ledger
     SET Active = 0, MB = ?, MD = NOW()
     WHERE Active = 1 AND purpose LIKE ?`,
      [mb, `%| Entry #${Number(dailyEntryId)}`]
    );
  }

  async function getLocalCustomerLedgerState(connection, customerId) {
    if (!customerId || Number(customerId) <= 0) {
      return {
        previousDues: 0,
        ledgerDebit: 0,
        ledgerCredit: 0,
        ledgerRowCount: 0,
        netBalance: 0,
        currentDue: 0,
        advanceBalance: 0
      };
    }

    const [custRows] = await connection.execute(
      `SELECT COALESCE(Previous_Dues, 0) AS previous_dues
       FROM fuel_station_customer
       WHERE customer_id = ?
       LIMIT 1
       FOR UPDATE`,
      [customerId]
    );
    const previousDues = roundMoney(Number(custRows?.[0]?.previous_dues || 0) || 0);

    const [ledgerRows] = await connection.execute(
      `SELECT
         COUNT(*) AS row_count,
         COALESCE(SUM(debit), 0) AS total_debit,
         COALESCE(SUM(credit), 0) AS total_credit
       FROM customer_ledger
       WHERE customer_id = ? AND Active = 1
       FOR UPDATE`,
      [customerId]
    );
    const rowCount = Number(ledgerRows?.[0]?.row_count || 0) || 0;
    const totalDebit = roundMoney(Number(ledgerRows?.[0]?.total_debit || 0) || 0);
    const totalCredit = roundMoney(Number(ledgerRows?.[0]?.total_credit || 0) || 0);
    const netBalance = rowCount > 0
      ? roundMoney(previousDues + totalDebit - totalCredit)
      : previousDues;

    return {
      previousDues,
      ledgerDebit: totalDebit,
      ledgerCredit: totalCredit,
      ledgerRowCount: rowCount,
      netBalance,
      currentDue: roundMoney(Math.max(0, netBalance)),
      advanceBalance: roundMoney(Math.max(0, -netBalance))
    };
  }

  async function getSupplierFuelStationBalance(connection, wsCustomerId) {
    if (!wsCustomerId || Number(wsCustomerId) <= 0) {
      return { netBalance: 0, currentDue: 0, advanceBalance: 0 };
    }
    const [salesRows] = await connection.execute(
      `SELECT COALESCE(SUM(total_amount), 0) AS total_sales
       FROM credit_sales
       WHERE ws_customer_id = ? AND Active = 1
       FOR UPDATE`,
      [wsCustomerId]
    );
    const [recRows] = await connection.execute(
      `SELECT COALESCE(SUM(amount), 0) AS total_recovered
       FROM fuel_station_customer_recoveries
       WHERE ws_customer_id = ? AND Active = 1
       FOR UPDATE`,
      [wsCustomerId]
    );
    const totalSales = roundMoney(Number(salesRows?.[0]?.total_sales || 0) || 0);
    const totalRecovered = roundMoney(Number(recRows?.[0]?.total_recovered || 0) || 0);
    const netBalance = roundMoney(totalSales - totalRecovered);
    return {
      netBalance,
      currentDue: roundMoney(Math.max(0, netBalance)),
      advanceBalance: roundMoney(Math.max(0, -netBalance))
    };
  }

  async function getSupplierTripDue(connection, wsCustomerId) {
    if (!wsCustomerId || Number(wsCustomerId) <= 0) return 0;
    const [custRows] = await connection.execute(
      `SELECT COALESCE(Previous_Dues, 0) AS previous_dues
       FROM customers
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [wsCustomerId]
    );
    const previousDues = roundMoney(Number(custRows?.[0]?.previous_dues || 0) || 0);

    const [saleRows] = await connection.execute(
      `SELECT COALESCE(SUM(total_amount), 0) AS total_sales
       FROM pol_sale
       WHERE client_id = ? AND Active = 1`,
      [wsCustomerId]
    );
    const [recRows] = await connection.execute(
      `SELECT COALESCE(SUM(Amount), 0) AS total_paid
       FROM recoveries
       WHERE ClientID = ? AND Active = 1`,
      [wsCustomerId]
    );
    const polSales = roundMoney(Number(saleRows?.[0]?.total_sales || 0) || 0);
    const priorPaid = roundMoney(Number(recRows?.[0]?.total_paid || 0) || 0);
    const tripDue = roundMoney(
      previousDues + Math.max(0, polSales - Math.max(0, priorPaid - previousDues))
    );
    return tripDue;
  }

  /**
   * Get latest closing_digital_reading and closing_mechanical_reading from nozzle_readings
   * for each active nozzle of a pump (from the most recent daily entry on or before entry_date).
   * Falls back to nozzles.initial_reading_digital / nozzles.initial_reading_mechanical
   * when no prior nozzle_readings row exists.
   * Used to pre-fill Opening fields in Step 2 (Meter Readings).
   * Query params: pump_id, entry_date (YYYY-MM-DD).
   */
  exports.getLatestNozzleReadings = async (req, res) => {

    let connection;

    try {

      connection = await db.getConnection();
      const pumpId = Number(req.query.pump_id);
      const rawEntryDate = req.query.entry_date; // YYYY-MM-DD
      if (!Number.isInteger(pumpId) || pumpId <= 0 || !rawEntryDate) {
        return res.status(400).json({ message: 'pump_id and entry_date are required' });
      }

      const entryDate = normalizeDateFormat(String(rawEntryDate).trim());
      if (!entryDate || !/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
        return res.status(400).json({ message: 'Valid entry_date (YYYY-MM-DD) is required' });
      }

      const [nozzleRows] = await connection.execute(
        `SELECT nz.id AS nozzle_id,
                nz.initial_reading_digital,
                nz.initial_reading_mechanical,
                (
                  SELECT nr.id
                  FROM nozzle_readings nr
                  INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id
                  WHERE nr.nozzle_id = nz.id
                    AND dse.pump_id = ?
                    AND DATE(dse.entry_date) <= DATE(?)
                    AND (dse.Active = 1 OR dse.Active IS NULL)
                    AND (nr.Active = 1 OR nr.Active IS NULL)
                  ORDER BY dse.entry_date DESC, dse.id DESC, nr.id DESC
                  LIMIT 1
                ) AS latest_reading_id
         FROM nozzles nz
         INNER JOIN machines mc ON mc.id = nz.machine_id
         WHERE mc.pump_id = ?
           AND (mc.Active = 1 OR mc.Active IS NULL)
           AND (nz.Active = 1 OR nz.Active IS NULL)
         ORDER BY mc.machine_number, nz.nozzle_number, nz.id`,
        [pumpId, entryDate, pumpId]
      );

      if (!nozzleRows || nozzleRows.length === 0) {
        return res.status(200).json({ readings: [] });
      }

      const latestReadingIds = [...new Set(
        nozzleRows
          .map((row) => row.latest_reading_id)
          .filter((id) => id != null)
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0)
      )];

      const latestReadingsMap = new Map();
      if (latestReadingIds.length > 0) {
        const placeholders = latestReadingIds.map(() => '?').join(',');
        const [readingRows] = await connection.execute(
          `SELECT id, nozzle_id, closing_digital_reading, closing_mechanical_reading
           FROM nozzle_readings
           WHERE id IN (${placeholders})`,
          latestReadingIds
        );

        (readingRows || []).forEach((r) => {
          latestReadingsMap.set(Number(r.nozzle_id), r);
        });
      }

      const readings = nozzleRows.map((nz) => {
        const nozzleId = Number(nz.nozzle_id);
        const initDigital = nz.initial_reading_digital != null ? Number(nz.initial_reading_digital) : null;
        const initMechanical = nz.initial_reading_mechanical != null ? Number(nz.initial_reading_mechanical) : null;
        const priorReading = latestReadingsMap.get(nozzleId);

        if (!priorReading) {
          return {
            nozzle_id: nozzleId,
            closing_digital_reading: initDigital,
            closing_mechanical_reading: initMechanical
          };
        }

        let closingDigital = priorReading.closing_digital_reading != null
          ? Number(priorReading.closing_digital_reading)
          : initDigital;
        let closingMechanical = priorReading.closing_mechanical_reading != null
          ? Number(priorReading.closing_mechanical_reading)
          : initMechanical;

        // If a prior row recorded 0/0, avoid masking a configured initial reading with 0
        if (closingDigital === 0 && closingMechanical === 0) {
          if (initDigital != null) closingDigital = initDigital;
          if (initMechanical != null) closingMechanical = initMechanical;
        }

        return {
          nozzle_id: nozzleId,
          closing_digital_reading: closingDigital,
          closing_mechanical_reading: closingMechanical
        };
      });

      return res.status(200).json({ readings });
    } catch (err) {
      console.error('getLatestNozzleReadings error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) { connection.release(); }
    }

  };
  /* exports.getLatestNozzleReadings = async (req, res) => {
    try {
      const pumpId = req.query.pump_id;
      const entryDate = req.query.entry_date; // YYYY-MM-DD
      if (!pumpId || !entryDate) {
        return res.status(400).json({ message: 'pump_id and entry_date are required' });
      }
  
      const connection = await db.getConnection();
      const [latestEntry] = await connection.execute(
        `SELECT dse.id
         FROM daily_sales_entries dse
         WHERE dse.pump_id = ? AND dse.entry_date <= ? AND dse.Active = 1
         ORDER BY dse.entry_date DESC, dse.id DESC
         LIMIT 1`,
        [pumpId, entryDate]
      );
      connection.release();
  
      if (!latestEntry || latestEntry.length === 0) {
        return res.status(200).json({ readings: [] });
      }
  
      const dailyEntryId = latestEntry[0].id;
      //console.log('getLatestNozzleReadings dailyEntryId:', dailyEntryId);
      const conn2 = await db.getConnection();
      const [rows] = await conn2.execute(
        `SELECT nozzle_id, closing_digital_reading, closing_mechanical_reading
         FROM nozzle_readings
         WHERE daily_entry_id = ? AND Active = 1`,
        [dailyEntryId]
      );
      //console.log('getLatestNozzleReadings rows for dailyEntryId', dailyEntryId, ':', rows);
      conn2.release();
  
      const readings = (rows || []).map((r) => ({
  
        
        nozzle_id: r.nozzle_id,
        closing_digital_reading: r.closing_digital_reading != null ? Number(r.closing_digital_reading) : null,
        closing_mechanical_reading: r.closing_mechanical_reading != null ? Number(r.closing_mechanical_reading) : null
      }));
  
  
      return res.status(200).json({ readings });
    } catch (err) {
      console.error('getLatestNozzleReadings error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    }
  }; */

  /**
   * Check if a pump already has an active daily_sales_entries row for entry_date.
   * Query params: pump_id, entry_date (YYYY-MM-DD).
   * Returns: { hasToday: boolean, hasReadings: boolean, exists: boolean, dailyEntryId: number | null }
   */
  exports.checkTodayNozzleReadings = async (req, res) => {

    let connection;
    try {
      const rawPumpId = req.query.pump_id ?? req.query.pumpId;
      const rawEntryDate = req.query.entry_date ?? req.query.date; // YYYY-MM-DD
      if (!rawPumpId || !rawEntryDate) {
        return res.status(400).json({ message: 'pump_id and entry_date are required' });
      }

      const pumpId = parsePositiveIntOrNull(rawPumpId);
      const entryDate = normalizeDateFormat(String(rawEntryDate).trim());
      if (!pumpId || !entryDate || !/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
        return res.status(400).json({ message: 'Valid pump_id and entry_date (YYYY-MM-DD) are required' });
      }

      connection = await db.getConnection();

      // Check active daily_sales_entries row for this pump + date
      const [entryRows] = await connection.execute(
        `SELECT id
         FROM daily_sales_entries
         WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1
         ORDER BY id DESC
         LIMIT 1`,
        [pumpId, entryDate]
      );

      const dailyEntryId = entryRows && entryRows.length > 0 ? Number(entryRows[0].id) : null;
      const hasEntry = Boolean(dailyEntryId);

      return res.status(200).json({
        hasToday: hasEntry,
        hasReadings: hasEntry,
        exists: hasEntry,
        dailyEntryId
      });
    } catch (err) {
      console.error('checkTodayNozzleReadings error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) { connection.release(); }
    }

  };

  exports.getPumpAssignedStaff = async (req, res) => {
    let connection;
    try {
      connection = await db.getConnection();
      const pumpId = Number(req.query.pump_id || 0);
      if (!pumpId) {
        return res.status(400).json({ message: 'pump_id is required' });
      }

      const [rows] = await connection.execute(
        `SELECT DISTINCT
         s.id AS staffid,
         s.name,
         s.phone,
         s.designation,
         s.role
       FROM staff s
       LEFT JOIN pump_staff ps
         ON ps.staffid = s.id
         AND ps.Active = 1
       WHERE s.Active = 1
         AND (ps.pumpid = ? OR s.pump_id = ?)
       ORDER BY s.name`,
        [pumpId, pumpId]
      );

      return res.status(200).json(rows || []);
    } catch (err) {
      console.error('getPumpAssignedStaff error:', err);
      if (err.code === 'ER_NO_SUCH_TABLE') {
        return res.status(200).json([]);
      }
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) connection.release();
    }
  };

  /**
   * Get latest active Cash in Hand balance from cash_in_hand table.
   */
  exports.getCashInHandBalance = async (req, res) => {
    let connection;
    try {
      connection = await db.getConnection();
      const [rows] = await connection.execute(
        `SELECT COALESCE(balance, 0) AS balance
         FROM cash_in_hand
         WHERE active = 1
         ORDER BY id DESC
         LIMIT 1`
      );
      const rawBalance = rows && rows.length > 0 && rows[0].balance != null ? rows[0].balance : 0;
      const parsedBalance = Number(rawBalance);
      const balance = Number.isFinite(parsedBalance) ? parsedBalance : 0;
      return res.status(200).json({ balance: Number(balance) });
    } catch (err) {
      console.error('getCashInHandBalance error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) { connection.release(); }
    }
  };

  /**
   * Get previous cash values from cash_management for a pump (for Step 4 opening balance).
   * Query params: pump_id, entry_date (YYYY-MM-DD).
   */
  // Previous stable version of getPreviousDayCash
  exports.getPreviousDayCash = async (req, res) => {

    let connection;
    try {

      connection = await db.getConnection();
      const pumpId = req.query.pump_id;
      if (!pumpId) {
        return res.status(400).json({ message: 'pump_id is required' });
      }


      // Load latest cash_management row for the selected pump.
      const [rows] = await connection.execute(
        `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day, cm.cash_from_previous_night
       FROM cash_management cm
       INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id
       WHERE dse.pump_id = ?
         AND dse.Active = 1
         AND (cm.Active = 1 OR cm.Active IS NULL)
       ORDER BY cm.id DESC
       LIMIT 1`,
        [pumpId]
      );


      let finalCash = 0;
      let previousDay = null;
      let previousNight = null;
      if (rows && rows.length > 0) {
        finalCash = rows[0].final_cash_in_hand != null ? Number(rows[0].final_cash_in_hand) : 0;
        previousDay = rows[0].cash_from_previous_day != null ? Number(rows[0].cash_from_previous_day) : null;
        previousNight = rows[0].cash_from_previous_night != null ? Number(rows[0].cash_from_previous_night) : null;
      }

      return res.status(200).json({
        final_cash_in_hand: finalCash,
        cash_from_previous_day: previousDay,
        cash_from_previous_night: previousNight
      });

    } catch (err) {
      console.error('getPreviousDayCash error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) { connection.release(); }
    }

  };

  function isValidCalendarDateStr(dateStr) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
  }

  function parseSupplierPaymentMode(rawMode, rawBankAccountId) {
    const hasBankInput =
      rawBankAccountId !== undefined &&
      rawBankAccountId !== null &&
      String(rawBankAccountId).trim() !== '';
    const parsedBankId = hasBankInput ? parsePositiveIntOrNull(rawBankAccountId) : null;

    const trimmed = typeof rawMode === 'string' ? rawMode.trim() : '';
    const modeKey = trimmed.toLowerCase();

    if (modeKey === 'cash in hand') {
      return {
        isValid: true,
        isCashInHand: true,
        isDailySalesCash: false,
        isCash: true,
        isBank: false,
        paymentMode: 'Cash in Hand',
        bankAccountId: null,
        hasBankInput,
        parsedBankId
      };
    }

    if (modeKey === 'daily sales cash') {
      return {
        isValid: true,
        isCashInHand: false,
        isDailySalesCash: true,
        isCash: true,
        isBank: false,
        paymentMode: 'Daily Sales Cash',
        bankAccountId: null,
        hasBankInput,
        parsedBankId
      };
    }

    if (modeKey === 'bank account') {
      return {
        isValid: true,
        isCashInHand: false,
        isDailySalesCash: false,
        isCash: false,
        isBank: true,
        paymentMode: 'Bank Account',
        bankAccountId: parsedBankId,
        hasBankInput,
        parsedBankId
      };
    }

    return {
      isValid: false,
      isCashInHand: false,
      isDailySalesCash: false,
      isCash: false,
      isBank: false,
      paymentMode: trimmed.slice(0, 50),
      bankAccountId: null,
      hasBankInput,
      parsedBankId
    };
  }

  function normalizeSupplierPaymentsPayload(rawSupplierPayments, defaultEntryDate) {
    if (rawSupplierPayments === undefined || rawSupplierPayments === null) {
      return { items: [], cashTotal: 0 };
    }
    if (!Array.isArray(rawSupplierPayments)) {
      const err = new Error('supplier_payments must be an array.');
      err.statusCode = 400;
      throw err;
    }

    const items = [];
    let cashTotal = 0;

    for (let idx = 0; idx < rawSupplierPayments.length; idx++) {
      const raw = rawSupplierPayments[idx];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        const err = new Error(`Supplier payment item #${idx + 1} must be an object.`);
        err.statusCode = 400;
        throw err;
      }

      const supplierId = parsePositiveIntOrNull(raw.supplier_id ?? raw.fuel_supplier_id ?? raw.supplierId);
      if (!supplierId) {
        const err = new Error(`Supplier payment item #${idx + 1}: valid positive integer supplier_id is required.`);
        err.statusCode = 400;
        throw err;
      }

      const rawTxType = raw.transaction_type ?? raw.transactionType ?? 'PAYMENT';
      const txType = String(rawTxType || 'PAYMENT').trim().toUpperCase();
      if (!['PAYMENT', 'ADJUSTMENT', 'CREDIT_PURCHASE'].includes(txType)) {
        const err = new Error(
          `Supplier payment item #${idx + 1}: invalid transaction_type "${rawTxType}". Expected PAYMENT, ADJUSTMENT, or CREDIT_PURCHASE.`
        );
        err.statusCode = 400;
        throw err;
      }

      const rawDate = raw.entry_date ?? raw.entryDate;
      let txEntryDate = defaultEntryDate;
      if (rawDate !== undefined && rawDate !== null && String(rawDate).trim() !== '') {
        txEntryDate = normalizeDateFormat(String(rawDate).trim());
        if (!isValidCalendarDateStr(txEntryDate)) {
          const err = new Error(`Supplier payment item #${idx + 1}: valid entry_date (YYYY-MM-DD) is required.`);
          err.statusCode = 400;
          throw err;
        }
      }

      const rawAmount = raw.amount;
      const isAmountMissingOrBool =
        rawAmount === undefined ||
        rawAmount === null ||
        typeof rawAmount === 'boolean' ||
        String(rawAmount).trim() === '';
      const parsedAmount = isAmountMissingOrBool ? NaN : Number(rawAmount);
      const amount = Number.isFinite(parsedAmount) ? roundMoney(parsedAmount) : NaN;
      if (!Number.isFinite(amount) || amount <= 0) {
        const err = new Error(`Supplier payment item #${idx + 1}: amount must be a number greater than 0.`);
        err.statusCode = 400;
        throw err;
      }

      const rawMode = raw.payment_mode ?? raw.paymentMode;
      const rawBankAccountId = raw.bank_account_id ?? raw.bankAccountId ?? raw.account_id ?? raw.accountId ?? raw.payment_account_id;
      const modeInfo = parseSupplierPaymentMode(rawMode, rawBankAccountId);

      let finalPaymentMode = modeInfo.paymentMode;
      let isCashInHand = false;
      let isDailySalesCash = false;
      let isCash = false;
      let isBank = false;
      let bankAccountId = null;

      if (txType === 'PAYMENT') {
        if (!modeInfo.isValid) {
          const err = new Error(
            `Supplier payment item #${idx + 1}: invalid payment_mode "${rawMode ?? ''}". Allowed modes are "Cash in Hand", "Bank Account", or "Daily Sales Cash".`
          );
          err.statusCode = 400;
          throw err;
        }
        if (modeInfo.isBank && (!modeInfo.bankAccountId || modeInfo.bankAccountId === 999999)) {
          const err = new Error(
            `Supplier payment item #${idx + 1}: valid active bank_account_id is required for payment mode "Bank Account".`
          );
          err.statusCode = 400;
          throw err;
        }
        isCashInHand = modeInfo.isCashInHand;
        isDailySalesCash = modeInfo.isDailySalesCash;
        isCash = modeInfo.isCash;
        isBank = modeInfo.isBank;
        bankAccountId = isBank ? modeInfo.bankAccountId : null;
        if (isDailySalesCash) {
          cashTotal = roundMoney(cashTotal + amount);
        }
      } else if (txType === 'CREDIT_PURCHASE') {
        finalPaymentMode = trimOrNull(rawMode, 50) || 'Credit';
      } else {
        finalPaymentMode = trimOrNull(rawMode, 50) || 'Adjustment';
      }

      const rawDirection = String(raw.adjustment_type ?? raw.adjustmentType ?? raw.direction ?? raw.type ?? '')
        .trim()
        .toLowerCase();
      const adjustmentDirection = ['increase', 'credit', 'add'].includes(rawDirection) ? 'increase' : 'decrease';

      items.push({
        supplier_id: supplierId,
        transaction_type: txType,
        entry_date: txEntryDate,
        amount,
        payment_mode: finalPaymentMode,
        isCashInHand,
        isDailySalesCash,
        isCash,
        isBank,
        bank_account_id: bankAccountId,
        adjustment_direction: adjustmentDirection,
        reference_no: trimOrNull(raw.reference_no ?? raw.referenceNo, 100),
        description: trimOrNull(raw.description ?? raw.notes, 500)
      });
    }

    return { items, cashTotal };
  }

  async function ensureFuelSupplierTablesIfMissing(connection) {
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS fuel_suppliers (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        name VARCHAR(150) NOT NULL,
        company_id INT UNSIGNED NULL,
        code VARCHAR(50) NULL,
        contact_phone VARCHAR(50) NULL,
        credit_balance DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        advance_balance DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        payables_balance DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        active TINYINT(1) NOT NULL DEFAULT 1,
        cd DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        md DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        cb INT NULL,
        mb INT NULL,
        PRIMARY KEY (id),
        INDEX idx_fuel_suppliers_active (active),
        INDEX idx_fuel_suppliers_company_id (company_id),
        INDEX idx_fuel_suppliers_code (code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await connection.execute(`
      CREATE TABLE IF NOT EXISTS fuel_supplier_ledger (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT,
        fuel_supplier_id INT UNSIGNED NOT NULL,
        transaction_type VARCHAR(50) NOT NULL,
        reference_type VARCHAR(50) NULL,
        reference_id INT UNSIGNED NULL,
        reference_no VARCHAR(100) NULL,
        entry_date DATE NOT NULL,
        description VARCHAR(500) NULL,
        payment_mode VARCHAR(50) NULL,
        payment_account_id INT NULL,
        credit_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        debit_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        advance_amount DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        credit_balance_after DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        advance_balance_after DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        payables_balance_after DECIMAL(14,2) NOT NULL DEFAULT 0.00,
        gl_journal_id INT UNSIGNED NULL,
        active TINYINT(1) NOT NULL DEFAULT 1,
        cd DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        md DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        cb INT NULL,
        mb INT NULL,
        PRIMARY KEY (id),
        INDEX idx_fsl_supplier_date (fuel_supplier_id, entry_date),
        INDEX idx_fsl_gl_journal (gl_journal_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  }

  async function detectFuelSupplierLedgerColumns(connection) {
    let hasDailyEntryIdCol = false;
    try {
      const [cols] = await connection.execute(`SHOW COLUMNS FROM fuel_supplier_ledger`);
      if (Array.isArray(cols)) {
        hasDailyEntryIdCol = cols.some(
          (c) => String(c.Field || c.COLUMN_NAME || c.field || '').trim().toLowerCase() === 'daily_entry_id'
        );
      }
    } catch (err) {
      if (err && err.code === 'ER_NO_SUCH_TABLE') {
        await connection.commit();
        await ensureFuelSupplierTablesIfMissing(connection);
        await connection.beginTransaction();
        const [colsAfterCreate] = await connection.execute(`SHOW COLUMNS FROM fuel_supplier_ledger`);
        if (Array.isArray(colsAfterCreate)) {
          hasDailyEntryIdCol = colsAfterCreate.some(
            (c) => String(c.Field || c.COLUMN_NAME || c.field || '').trim().toLowerCase() === 'daily_entry_id'
          );
        }
      } else if (err && err.code !== 'ER_BAD_FIELD_ERROR') {
        throw err;
      }
    }
    return { hasDailyEntryIdCol };
  }

  async function lockAndValidateSupplierPaymentEntities(connection, items) {
    const supplierStateMap = new Map();
    const bankRequiredTotals = new Map();
    let cashInHandRequiredTotal = 0;

    for (const item of items) {
      if (!supplierStateMap.has(item.supplier_id)) {
        const [supRows] = await connection.execute(
          `SELECT id, name, credit_balance, advance_balance, payables_balance
           FROM fuel_suppliers
           WHERE id = ? AND active = 1
           FOR UPDATE`,
          [item.supplier_id]
        );
        if (!supRows || supRows.length === 0) {
          const err = new Error(`Active fuel supplier (ID ${item.supplier_id}) not found.`);
          err.statusCode = 400;
          throw err;
        }
        const sup = supRows[0];
        supplierStateMap.set(item.supplier_id, {
          id: Number(sup.id),
          name: String(sup.name || `Supplier #${item.supplier_id}`).trim(),
          curCredit: roundMoney(sup.credit_balance),
          curAdvance: roundMoney(sup.advance_balance),
          curPayables: roundMoney(sup.payables_balance)
        });
      }

      if (item.transaction_type === 'PAYMENT' && item.isBank && item.bank_account_id) {
        bankRequiredTotals.set(
          item.bank_account_id,
          roundMoney((bankRequiredTotals.get(item.bank_account_id) || 0) + item.amount)
        );
      } else if (item.transaction_type === 'PAYMENT' && item.isCashInHand) {
        cashInHandRequiredTotal = roundMoney(cashInHandRequiredTotal + item.amount);
      }
    }

    for (const [bankId, neededTotal] of bankRequiredTotals.entries()) {
      const [bankRows] = await connection.execute(
        `SELECT ID, Balance, AccountTitle FROM accounts WHERE ID = ? AND active = 1 FOR UPDATE`,
        [bankId]
      );
      if (!bankRows || bankRows.length === 0) {
        const err = new Error(`Selected bank account (ID ${bankId}) not found or inactive.`);
        err.statusCode = 400;
        throw err;
      }
      const bankRow = bankRows[0];
      const availableBal = roundMoney(bankRow.Balance ?? bankRow.balance);
      if (availableBal < neededTotal) {
        const label = bankRow.AccountTitle ? String(bankRow.AccountTitle).trim() : `ID ${bankId}`;
        const err = new Error(
          `Insufficient funds in bank account (${label}). Available: ${availableBal.toFixed(2)}, Required: ${neededTotal.toFixed(2)}`
        );
        err.statusCode = 400;
        throw err;
      }
    }

    if (cashInHandRequiredTotal > 0) {
      const [cashRows] = await connection.execute(
        `SELECT COALESCE(balance, 0) AS balance
         FROM cash_in_hand
         WHERE active = 1
         ORDER BY id DESC
         LIMIT 1 FOR UPDATE`
      );
      const currentCashInHandBalance = cashRows && cashRows.length > 0 && cashRows[0].balance != null
        ? roundMoney(cashRows[0].balance)
        : 0;
      if (currentCashInHandBalance < cashInHandRequiredTotal) {
        const err = new Error('Insufficient Cash in Hand balance for supplier payment.');
        err.statusCode = 400;
        throw err;
      }
    }

    return supplierStateMap;
  }

  async function postSupplierGlJournal(connection, { entryDate, description, moduleSource, moduleLinkId, totalAmount, lines, createdBy }) {
    const validLines = (lines || []).filter((l) => roundMoney(l.debit) > 0 || roundMoney(l.credit) > 0);
    if (validLines.length < 2) {
      throw new Error('Supplier GL journal requires at least two non-zero lines');
    }

    const debitTotal = roundMoney(validLines.reduce((sum, l) => sum + roundMoney(l.debit), 0));
    const creditTotal = roundMoney(validLines.reduce((sum, l) => sum + roundMoney(l.credit), 0));
    if (debitTotal <= 0 || Math.abs(roundMoney(debitTotal - creditTotal)) > 0.005) {
      throw new Error(`Unbalanced supplier GL journal (Debits: ${debitTotal.toFixed(2)}, Credits: ${creditTotal.toFixed(2)})`);
    }

    const safeDesc = String(description || moduleSource || 'Fuel Supplier Transaction').trim().slice(0, 255);
    const safeCb = String(createdBy || 'System').trim().slice(0, 45) || 'System';
    const [journalRes] = await connection.execute(
      `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, CB)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [entryDate, safeDesc, moduleSource, moduleLinkId || null, roundMoney(totalAmount != null ? totalAmount : debitTotal), safeCb]
    );
    const journalId = Number(journalRes.insertId);
    if (!journalId) {
      throw new Error('Failed to create GL journal header for supplier payment');
    }

    for (const line of validLines) {
      await connection.execute(
        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, ?)`,
        [journalId, Number(line.accountId), roundMoney(line.debit), roundMoney(line.credit)]
      );
    }

    return journalId;
  }

  async function insertFuelSupplierLedgerEntry(connection, entry) {
    const cols = [
      'fuel_supplier_id',
      ...(entry.hasDailyEntryIdCol ? ['daily_entry_id'] : []),
      'transaction_type',
      'reference_type',
      'reference_id',
      'reference_no',
      'entry_date',
      'description',
      'payment_mode',
      'payment_account_id',
      'credit_amount',
      'debit_amount',
      'advance_amount',
      'credit_balance_after',
      'advance_balance_after',
      'payables_balance_after',
      'gl_journal_id',
      'active',
      'cd',
      'md',
      'cb',
      'mb'
    ];
    const placeholders = [
      '?',
      ...(entry.hasDailyEntryIdCol ? ['?'] : []),
      '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?', '?',
      '1', 'NOW()', 'NOW()', '?', '?'
    ];
    const params = [
      entry.fuel_supplier_id,
      ...(entry.hasDailyEntryIdCol ? [entry.daily_entry_id] : []),
      entry.transaction_type,
      entry.reference_type,
      entry.reference_id,
      entry.reference_no || null,
      entry.entry_date,
      entry.description || null,
      entry.payment_mode || null,
      entry.payment_account_id || null,
      roundMoney(entry.credit_amount),
      roundMoney(entry.debit_amount),
      roundMoney(entry.advance_amount),
      roundMoney(entry.credit_balance_after),
      roundMoney(entry.advance_balance_after),
      roundMoney(entry.payables_balance_after),
      entry.gl_journal_id || null,
      entry.cbUserId ?? null,
      entry.mbUserId ?? null
    ];

    const [res] = await connection.execute(
      `INSERT INTO fuel_supplier_ledger (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`,
      params
    );
    return Number(res.insertId);
  }

  async function applySupplierPaymentsForDailyEntry(connection, {
    items,
    supplierStateMap,
    hasDailyEntryIdCol,
    dailyEntryId,
    cb,
    mb,
    cbUserId,
    mbUserId
  }) {
    if (!items || items.length === 0) return;

    const safeCb = String(cb || 'System').trim().slice(0, 45) || 'System';
    const safeMb = String(mb || cb || 'System').trim().slice(0, 45) || 'System';
    const apAccId = await ensureGlAccountByCode(connection, '2000', 'Accounts Payable', 'LIABILITY', 'Current Liabilities', 'CREDIT');
    let runningCashInHandBalance = null;

    for (const item of items) {
      const state = supplierStateMap.get(item.supplier_id);
      const refSuffix = item.reference_no ? ` (${item.reference_no})` : '';

      if (item.transaction_type === 'PAYMENT') {
        const payableSettlement = roundMoney(Math.min(item.amount, state.curPayables));
        const excessAdvance = roundMoney(item.amount - payableSettlement);
        const nextPayables = roundMoney(state.curPayables - payableSettlement);
        const nextAdvance = roundMoney(state.curAdvance + excessAdvance);

        let settlementGlAccountId;
        const txPurpose = item.description || `Payment to Fuel Supplier ${state.name}${refSuffix} (Daily Entry #${dailyEntryId})`;

        if (item.isCashInHand) {
          if (runningCashInHandBalance === null) {
            const [cashRows] = await connection.execute(
              `SELECT COALESCE(balance, 0) AS balance
               FROM cash_in_hand
               WHERE active = 1
               ORDER BY id DESC
               LIMIT 1 FOR UPDATE`
            );
            const rawBal = cashRows && cashRows.length > 0 && cashRows[0].balance != null
              ? cashRows[0].balance
              : 0;
            runningCashInHandBalance = roundMoney(rawBal);
          }
          if (runningCashInHandBalance < item.amount) {
            const err = new Error('Insufficient Cash in Hand balance for supplier payment.');
            err.statusCode = 400;
            throw err;
          }
          const newCashInHandBalance = roundMoney(runningCashInHandBalance - item.amount);
          await connection.execute(
            `INSERT INTO cash_in_hand (debit, credit, balance, purpose, entry_date, created_at, active, CB, MB)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              item.amount,
              0,
              newCashInHandBalance,
              txPurpose.slice(0, 255),
              item.entry_date,
              item.entry_date,
              1,
              safeCb,
              safeMb
            ]
          );
          runningCashInHandBalance = newCashInHandBalance;
          settlementGlAccountId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
        } else if (!item.isBank) {
          settlementGlAccountId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
        } else {
          const [accUpdateRes] = await connection.execute(
            `UPDATE accounts SET Balance = COALESCE(Balance, 0) - ?, MB = ?, MD = NOW() WHERE ID = ? AND active = 1`,
            [item.amount, safeMb, item.bank_account_id]
          );
          if (accUpdateRes && accUpdateRes.affectedRows !== undefined && Number(accUpdateRes.affectedRows) === 0) {
            const err = new Error(`Failed to update balance for bank account ID ${item.bank_account_id}`);
            err.statusCode = 400;
            throw err;
          }

          await connection.execute(
            `INSERT INTO transactions (AccountID, Purpose, Debit, Credit, Date, PaymentMode, ReferenceNo, CB, MB, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              item.bank_account_id,
              txPurpose.slice(0, 255),
              item.amount,
              0,
              item.entry_date,
              String(item.payment_mode || 'Bank Account').slice(0, 100),
              item.reference_no || null,
              safeCb,
              safeMb
            ]
          );

          settlementGlAccountId = await resolveBankGlAccountId(connection, item.bank_account_id);
        }

        const glLines = [];
        if (payableSettlement > 0) {
          glLines.push({ accountId: apAccId, debit: payableSettlement, credit: 0 });
        }
        if (excessAdvance > 0) {
          const supAdvAccId = await ensureGlAccountByCode(connection, '1400', 'Supplier Advances', 'ASSET', 'Current Assets', 'DEBIT');
          glLines.push({ accountId: supAdvAccId, debit: excessAdvance, credit: 0 });
        }
        glLines.push({ accountId: settlementGlAccountId, debit: 0, credit: item.amount });

        const journalId = await postSupplierGlJournal(connection, {
          entryDate: item.entry_date,
          description: txPurpose,
          moduleSource: 'FUEL_SUPPLIER_PAYMENT',
          moduleLinkId: item.supplier_id,
          totalAmount: item.amount,
          lines: glLines,
          createdBy: safeCb
        });

        await connection.execute(
          `UPDATE fuel_suppliers SET advance_balance = ?, payables_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
          [nextAdvance, nextPayables, mbUserId, item.supplier_id]
        );

        const defaultDesc = excessAdvance > 0
          ? `Payment (${payableSettlement.toFixed(2)} AP + ${excessAdvance.toFixed(2)} Advance) - Daily Entry #${dailyEntryId}`
          : `Payment to supplier (Daily Entry #${dailyEntryId})`;

        await insertFuelSupplierLedgerEntry(connection, {
          hasDailyEntryIdCol,
          daily_entry_id: dailyEntryId,
          fuel_supplier_id: item.supplier_id,
          transaction_type: 'PAYMENT',
          reference_type: 'DAILY_SALES_ENTRY',
          reference_id: dailyEntryId,
          reference_no: item.reference_no,
          entry_date: item.entry_date,
          description: item.description || defaultDesc,
          payment_mode: item.payment_mode,
          payment_account_id: item.isBank ? item.bank_account_id : (item.isCashInHand ? 999999 : null),
          credit_amount: 0,
          debit_amount: payableSettlement,
          advance_amount: excessAdvance,
          credit_balance_after: state.curCredit,
          advance_balance_after: nextAdvance,
          payables_balance_after: nextPayables,
          gl_journal_id: journalId,
          cbUserId,
          mbUserId
        });

        state.curAdvance = nextAdvance;
        state.curPayables = nextPayables;
      } else if (item.transaction_type === 'CREDIT_PURCHASE') {
        const nextPayables = roundMoney(state.curPayables + item.amount);
        const invAccId = await ensureGlAccountByCode(connection, '1200', 'Fuel Inventory', 'ASSET', 'Inventory', 'DEBIT');
        const txPurpose = item.description || `Credit Purchase from ${state.name}${refSuffix} (Daily Entry #${dailyEntryId})`;

        const journalId = await postSupplierGlJournal(connection, {
          entryDate: item.entry_date,
          description: txPurpose,
          moduleSource: 'FUEL_SUPPLIER_CREDIT_PURCHASE',
          moduleLinkId: item.supplier_id,
          totalAmount: item.amount,
          lines: [
            { accountId: invAccId, debit: item.amount, credit: 0 },
            { accountId: apAccId, debit: 0, credit: item.amount }
          ],
          createdBy: safeCb
        });

        await connection.execute(
          `UPDATE fuel_suppliers SET payables_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
          [nextPayables, mbUserId, item.supplier_id]
        );

        await insertFuelSupplierLedgerEntry(connection, {
          hasDailyEntryIdCol,
          daily_entry_id: dailyEntryId,
          fuel_supplier_id: item.supplier_id,
          transaction_type: 'CREDIT_PURCHASE',
          reference_type: 'DAILY_SALES_ENTRY',
          reference_id: dailyEntryId,
          reference_no: item.reference_no,
          entry_date: item.entry_date,
          description: txPurpose,
          payment_mode: item.payment_mode || 'Credit',
          payment_account_id: null,
          credit_amount: item.amount,
          debit_amount: 0,
          advance_amount: 0,
          credit_balance_after: state.curCredit,
          advance_balance_after: state.curAdvance,
          payables_balance_after: nextPayables,
          gl_journal_id: journalId,
          cbUserId,
          mbUserId
        });

        state.curPayables = nextPayables;
      } else if (item.transaction_type === 'ADJUSTMENT') {
        const isIncrease = item.adjustment_direction === 'increase';
        if (!isIncrease && item.amount > state.curPayables) {
          const err = new Error(
            `Adjustment reduction (${item.amount.toFixed(2)}) exceeds current payables (${state.curPayables.toFixed(2)}) for supplier ${state.name}.`
          );
          err.statusCode = 400;
          throw err;
        }

        const nextPayables = isIncrease
          ? roundMoney(state.curPayables + item.amount)
          : roundMoney(state.curPayables - item.amount);
        const equityAccId = await ensureGlAccountByCode(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');
        const txPurpose = item.description || `Payables Adjustment (${isIncrease ? '+' : '-'}${item.amount.toFixed(2)}) - ${state.name}${refSuffix} (Daily Entry #${dailyEntryId})`;

        const journalId = await postSupplierGlJournal(connection, {
          entryDate: item.entry_date,
          description: txPurpose,
          moduleSource: 'FUEL_SUPPLIER_ADJUSTMENT',
          moduleLinkId: item.supplier_id,
          totalAmount: item.amount,
          lines: isIncrease
            ? [
                { accountId: equityAccId, debit: item.amount, credit: 0 },
                { accountId: apAccId, debit: 0, credit: item.amount }
              ]
            : [
                { accountId: apAccId, debit: item.amount, credit: 0 },
                { accountId: equityAccId, debit: 0, credit: item.amount }
              ],
          createdBy: safeCb
        });

        await connection.execute(
          `UPDATE fuel_suppliers SET payables_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
          [nextPayables, mbUserId, item.supplier_id]
        );

        await insertFuelSupplierLedgerEntry(connection, {
          hasDailyEntryIdCol,
          daily_entry_id: dailyEntryId,
          fuel_supplier_id: item.supplier_id,
          transaction_type: 'ADJUSTMENT',
          reference_type: 'DAILY_SALES_ENTRY',
          reference_id: dailyEntryId,
          reference_no: item.reference_no,
          entry_date: item.entry_date,
          description: txPurpose,
          payment_mode: item.payment_mode || 'Adjustment',
          payment_account_id: null,
          credit_amount: isIncrease ? item.amount : 0,
          debit_amount: isIncrease ? 0 : item.amount,
          advance_amount: 0,
          credit_balance_after: state.curCredit,
          advance_balance_after: state.curAdvance,
          payables_balance_after: nextPayables,
          gl_journal_id: journalId,
          cbUserId,
          mbUserId
        });

        state.curPayables = nextPayables;
      }
    }
  }

  /**
   * Submit daily sales entry - saves to:
   * daily_sales_entries, nozzle_readings, machine_readings, mobile_oil_cash_sales,
   * daily_expenses, cash_management, credit_sales, daily_tank_inventory
   */
  exports.submitDailyEntry = async (req, res) => {
    let connection;
    try {

      const body = req.body || {};

      const rawPumpId = body.pump_id;
      const rawEntryDate = body.entry_date; // YYYY-MM-DD
      const pumpId = parsePositiveIntOrNull(rawPumpId);
      const entryDate = rawEntryDate != null ? normalizeDateFormat(String(rawEntryDate).trim()) : null;
      console.log(entryDate);
      //console.error('submitDailyEntry error:', err);


      const allowUnallocatedTankStock = body.allow_unallocated_tank_stock === true
        || body.allow_unallocated_tank_stock === 1
        || String(body.allow_unallocated_tank_stock || '').toLowerCase() === 'true';
      // CB/MB = username from frontend only (no default)
      const cb = (body.CB != null && String(body.CB).trim() !== '') ? String(body.CB).trim()
        : (body.MB != null && String(body.MB).trim() !== '') ? String(body.MB).trim()
          : (body.username != null && String(body.username).trim() !== '') ? String(body.username).trim()
            : (body.userName != null && String(body.userName).trim() !== '') ? String(body.userName).trim()
              : '';
      const mb = (body.MB != null && String(body.MB).trim() !== '') ? String(body.MB).trim()
        : (body.CB != null && String(body.CB).trim() !== '') ? String(body.CB).trim()
          : (body.username != null && String(body.username).trim() !== '') ? String(body.username).trim()
            : (body.userName != null && String(body.userName).trim() !== '') ? String(body.userName).trim()
              : '';

      if (!cb || !mb) {

        return res.status(400).json({ message: 'Username is required for CB/MB. Please log in and try again.' });
      }
      if (!rawPumpId || !rawEntryDate) {
        return res.status(400).json({ message: 'pump_id and entry_date are required' });
      }
      if (!pumpId || !entryDate || !/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
        return res.status(400).json({ message: 'Valid pump_id and entry_date (YYYY-MM-DD) are required' });
      }

      const cbUserId = resolveUserIdOrNull(body, req, ['cb', 'CB', 'created_by', 'createdBy']);
      const mbUserId = resolveUserIdOrNull(body, req, ['mb', 'MB', 'modified_by', 'modifiedBy']) ?? cbUserId;
      let normalizedPaymentModes;
      try {
        normalizedPaymentModes = normalizePaymentModeRows(
          body.payment_modes ?? body.paymentModes ?? [],
          cbUserId,
          mbUserId
        );
      } catch (pmErr) {
        return res.status(pmErr.statusCode || 400).json({ message: pmErr.message });
      }

      connection = await db.getConnection();
      await connection.beginTransaction();

      let pumpName = '';
      const [pumpRows] = await connection.execute(
        `SELECT name, DATE_FORMAT(CD, '%Y-%m-%d') AS pump_created_date, CD FROM petrol_pumps WHERE id = ? LIMIT 1`,
        [pumpId]
      );
      if (isEntryDateBeforePumpCreation(entryDate, pumpRows && pumpRows[0])) {
        await connection.rollback();
        return res.status(400).json({
          message: 'Daily sales entry date cannot be earlier than the pump creation date'
        });
      }
      pumpName = pumpRows && pumpRows[0] && pumpRows[0].name
        ? String(pumpRows[0].name).trim()
        : 'Unknown Pump';

      // Guard against duplicate active daily_sales_entries for the same pump and date
      const [existingEntries] = await connection.execute(
        `SELECT id
         FROM daily_sales_entries
         WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1
         ORDER BY id DESC
         LIMIT 1 FOR UPDATE`,
        [pumpId, entryDate]
      );
      if (existingEntries && existingEntries.length > 0) {
        await connection.rollback();
        return res.status(409).json({
          message: 'A daily sales entry for this pump and date already exists. Please edit the existing daily sale data instead of creating a duplicate entry.',
          code: 'DUPLICATE_ENTRY',
          dailyEntryId: Number(existingEntries[0].id) || existingEntries[0].id
        });
      }

      if (!paymentModesSchemaReady) {
        // Ensure DDL runs outside an active write transaction to prevent implicit MySQL commit.
        await connection.commit();
        await ensurePaymentModesSchema(connection);
        await connection.beginTransaction();
      }
      const pmSchema = await ensurePaymentModesSchema(connection);

      // Validate active Manage Banks accounts for any selected non-cash bank_account_id
      await validateActiveBankAccountsForPaymentModes(connection, normalizedPaymentModes.rows);
      await validateActiveBankAccountsForRecoveries(connection, body.recoveries);

      // Parse, validate, and lock entities for optional fuel supplier payments inside the transaction
      const supplierPaymentsData = normalizeSupplierPaymentsPayload(
        body.supplier_payments ?? body.supplierPayments,
        entryDate
      );
      let supplierLedgerSchemaMeta = { hasDailyEntryIdCol: false };
      let supplierStateMap = new Map();
      if (supplierPaymentsData.items.length > 0) {
        supplierLedgerSchemaMeta = await detectFuelSupplierLedgerColumns(connection);
        supplierStateMap = await lockAndValidateSupplierPaymentEntities(connection, supplierPaymentsData.items);
      }

      // 1. Insert the new daily_sales_entries row (one active entry per pump and date).
      const [entryResult] = await connection.execute(
        `INSERT INTO daily_sales_entries (pump_id, entry_date, status, submitted_at, CB, MB, cd, md, Active)
       VALUES (?, ?, 'submitted', NOW(), ?, ?, NOW(), NOW(), 1)`,
        [pumpId, entryDate, cb, mb]
      );

      const dailyEntryId = entryResult.insertId ? Number(entryResult.insertId) : null;
      if (!dailyEntryId) {
        throw new Error('Failed to create daily_sales_entries record');
      }

      // --- INSERT FUEL RATES using dynamic fuel_type lookup (deduplicated per fuel_type_id) ---
      const rates = body.rates || {};
      const insertedFuelTypeIds = new Set();

      const insertFuelRateRow = async (fuelTypeId, rateValue) => {
        const idNum = Number(fuelTypeId || 0);
        const rateNum = Number(rateValue || 0);
        if (idNum <= 0 || rateNum <= 0 || insertedFuelTypeIds.has(idNum)) {
          return;
        }
        insertedFuelTypeIds.add(idNum);
        await connection.execute(
          `INSERT INTO fuel_rates
            (daily_entry_id, fuel_type_id, rate_per_liter, effective_date, CB, CD, MB, MD, Active)
         VALUES (?, ?, ?, ?, ?, NOW(), ?, NOW(), 1)`,
          [dailyEntryId, idNum, rateNum, entryDate, cb, mb]
        );
      };

      const resolveFuelTypeIdByAliases = async (aliases) => {
        const cleanAliases = [...new Set((aliases || []).map((a) => String(a || '').trim().toLowerCase()).filter(Boolean))];
        if (cleanAliases.length === 0) return null;
        const placeholders = cleanAliases.map(() => '?').join(', ');
        const [rows] = await connection.execute(
          `SELECT id, name FROM fuel_types WHERE LOWER(TRIM(name)) IN (${placeholders}) AND Active = 1`,
          cleanAliases
        );
        for (const alias of cleanAliases) {
          const hit = (rows || []).find((r) => String(r.name || '').trim().toLowerCase() === alias);
          if (hit) return Number(hit.id);
        }
        return null;
      };

      const dynamicFuelRates = Array.isArray(body.fuel_rates) ? body.fuel_rates : [];
      for (const item of dynamicFuelRates) {
        const rateNum = Number(item?.rate ?? item?.rate_per_liter ?? 0);
        if (rateNum <= 0) continue;
        let resolvedId = Number(item?.fuel_type_id || 0);
        if (resolvedId > 0) {
          const [[existingFt]] = await connection.execute(
            `SELECT id FROM fuel_types WHERE id = ? AND Active = 1 LIMIT 1`,
            [resolvedId]
          );
          resolvedId = existingFt ? Number(existingFt.id) : 0;
        }
        if (!resolvedId && item?.name) {
          resolvedId = (await resolveFuelTypeIdByAliases([item.name])) || 0;
        }
        if (resolvedId > 0) {
          await insertFuelRateRow(resolvedId, rateNum);
        }
      }

      for (const [fuelName, rateVal] of Object.entries(rates.byFuelType || {})) {
        const rateNum = Number(rateVal || 0);
        if (rateNum <= 0) continue;
        const fuelTypeId = await resolveFuelTypeIdByAliases([fuelName]);
        if (fuelTypeId) {
          await insertFuelRateRow(fuelTypeId, rateNum);
        }
      }

      const legacyFuelAliases = [
        { rate: rates.petrol, aliases: ['Petrol', 'PMG', 'Super'] },
        { rate: rates.diesel, aliases: ['Diesel', 'HSD'] },
        { rate: rates.vpower, aliases: ['V-Power', 'VPower', 'V Power'] },
        { rate: rates.mobileOil, aliases: ['Mobile Oil'] }
      ];
      for (const entry of legacyFuelAliases) {
        const rateNum = Number(entry.rate || 0);
        if (rateNum <= 0) continue;
        const fuelTypeId = await resolveFuelTypeIdByAliases(entry.aliases);
        if (fuelTypeId) {
          await insertFuelRateRow(fuelTypeId, rateNum);
        }
      }
      // --- END FUEL RATES INSERT ---
      // 1b. Save selected daily entry staff linked from Step 1.
      const dailyEntryStaff = Array.isArray(body.daily_entry_staff) ? body.daily_entry_staff : [];
      for (const staffItem of dailyEntryStaff) {
        const staffId = Number(staffItem?.staffid || 0);
        const staffPumpId = Number(staffItem?.pumpid || pumpId || 0);
        if (!staffId || !staffPumpId) continue;

        await connection.execute(
          `INSERT INTO daily_sales_entry_staff (daily_entry_id, pumpid, staffid, CB, MB, CD, MD, Active)
         VALUES (?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [dailyEntryId, staffPumpId, staffId, cb, mb]
        );
      }

      // 2. Nozzle readings (one row per nozzle: use max of digital/mechanical sold)
      const machines = body.machines || [];
      const nozzleIds = [];
      for (const machine of machines) {
        for (const nozzle of machine.nozzles || []) {
          const id = Number(nozzle?.id || 0);
          if (id > 0) nozzleIds.push(id);
        }
      }

      const nozzleTankIdMap = new Map();
      if (nozzleIds.length > 0) {
        const uniqueNozzleIds = [...new Set(nozzleIds)];
        const placeholders = uniqueNozzleIds.map(() => '?').join(', ');
        const [nozzleRows] = await connection.execute(
          `SELECT id, tank_id FROM nozzles WHERE id IN (${placeholders})`,
          uniqueNozzleIds
        );
        for (const row of (nozzleRows || [])) {
          nozzleTankIdMap.set(Number(row.id), row.tank_id != null ? Number(row.tank_id) : null);
        }
      }

      const nowTs = new Date();
      const nozzleReadingValues = [];
      const tankReturnValues = [];
      const nozzleUpdateMap = new Map();
      const machineReadingValues = [];
      let nozzleGrossSalesAmount = 0;
      let nozzleTankReturnAmount = 0;

      for (const machine of machines) {
        const machineId = machine.id;
        let totalDigital = 0;
        let totalMechanical = 0;

        for (const nozzle of machine.nozzles || []) {
          const nozzleFuelType = String(nozzle.nozzle_type || nozzle.fuelType || machine.fuelType || 'Petrol').trim() || 'Petrol';
          const ratePerLiter = getRateFromFuelTypeAndPayloadRates(nozzleFuelType, body.rates, body.fuel_rates);
          const nozzleId = nozzle.id;
          const digital = nozzle.digital || {};
          const mechanical = nozzle.mechanical || {};
          const openingDigital = digital.opening ?? 0;
          let closingDigital = digital.closing ?? 0;
          const openingMechanical = mechanical.opening ?? 0;
          let closingMechanical = mechanical.closing ?? 0;
          const totalSold = Math.max(digital.sold || 0, mechanical.sold || 0);
          totalDigital += digital.sold || 0;
          totalMechanical += mechanical.sold || 0;

          const tankReturnLiters = Math.max(0, Number(nozzle?.tank_return ?? nozzle?.digital?.tankReturn ?? 0) || 0);
          const tankReturnReason = (
            nozzle?.tank_return_reason ??
            nozzle?.tankReturnReason ??
            nozzle?.reason ??
            ''
          ).toString().trim() || null;
          const fuelTankId = nozzle?.tank_id != null
            ? Number(nozzle.tank_id)
            : (nozzleTankIdMap.get(Number(nozzleId)) ?? null);
          const salesAmount = resolveNozzleNetSold(nozzle) * ratePerLiter;
          nozzleGrossSalesAmount += totalSold * ratePerLiter;
          if (tankReturnLiters > 0) {
            nozzleTankReturnAmount += tankReturnLiters * ratePerLiter;
          }

          // If closingDigital is 0, use openingDigital
          if (closingDigital === 0 || closingDigital === undefined || closingDigital === null) {
            closingDigital = openingDigital;
          }

          // If closingMechanical is 0, use openingMechanical
          if (closingMechanical === 0 || closingMechanical === undefined || closingMechanical === null) {
            closingMechanical = openingMechanical;
          }

          // Collect for bulk insert into nozzle_readings
          nozzleReadingValues.push([
            dailyEntryId, nozzleId, openingDigital, closingDigital,
            openingMechanical, closingMechanical, totalSold, salesAmount,
            nowTs, nowTs, cb, mb, 1
          ]);

          // Collect for bulk insert into tank_returns
          if (nozzleId && tankReturnLiters > 0) {
            tankReturnValues.push([
              nozzleId, fuelTankId, dailyEntryId, tankReturnReason,
              tankReturnLiters, nowTs, cb, mb, nowTs, nowTs, 1
            ]);
          }

          // Collect for batched nozzles update
          if (nozzleId && ((closingDigital != null && closingDigital > 0) || (closingMechanical != null && closingMechanical > 0))) {
            nozzleUpdateMap.set(Number(nozzleId), {
              digital: (closingDigital != null && closingDigital > 0) ? closingDigital : null,
              mechanical: (closingMechanical != null && closingMechanical > 0) ? closingMechanical : null
            });
          }
        }

        const totalSales = Math.max(totalDigital, totalMechanical);
        machineReadingValues.push([
          dailyEntryId, machineId, totalDigital, totalMechanical, totalSales,
          nowTs, nowTs, cb, mb, 1
        ]);
      }

      // Bulk Insert nozzle_readings
      if (nozzleReadingValues.length > 0) {
        await connection.query(
          `INSERT INTO nozzle_readings (daily_entry_id, nozzle_id, opening_digital_reading, closing_digital_reading, opening_mechanical_reading, closing_mechanical_reading, total_sold, sales_amount, cd, md, CB, MB, Active)
         VALUES ?`,
          [nozzleReadingValues]
        );
      }

      // Bulk Insert tank_returns
      if (tankReturnValues.length > 0) {
        await connection.query(
          `INSERT INTO tank_returns (nozzle_id, fuel_tank_id, daily_entry_id, reason, liters_returned, recorded_at, CB, MB, CD, MD, Active)
         VALUES ?`,
          [tankReturnValues]
        );
      }

      // Batched UPDATE nozzles
      if (nozzleUpdateMap.size > 0) {
        const ids = Array.from(nozzleUpdateMap.keys());
        const digCases = [];
        const digParams = [];
        const mechCases = [];
        const mechParams = [];

        for (const [nId, vals] of nozzleUpdateMap.entries()) {
          if (vals.digital !== null) {
            digCases.push('WHEN ? THEN ?');
            digParams.push(nId, vals.digital);
          }
          if (vals.mechanical !== null) {
            mechCases.push('WHEN ? THEN ?');
            mechParams.push(nId, vals.mechanical);
          }
        }

        const setClauses = [];
        const queryParams = [];
        if (digCases.length > 0) {
          setClauses.push(`current_reading_digital = CASE id ${digCases.join(' ')} ELSE current_reading_digital END`);
          queryParams.push(...digParams);
        }
        if (mechCases.length > 0) {
          setClauses.push(`current_reading_mechanical = CASE id ${mechCases.join(' ')} ELSE current_reading_mechanical END`);
          queryParams.push(...mechParams);
        }
        if (setClauses.length > 0) {
          setClauses.push('MB = ?', 'MD = NOW()');
          queryParams.push(mb, ids);
          await connection.query(`UPDATE nozzles SET ${setClauses.join(', ')} WHERE id IN (?)`, queryParams);
        }
      }

      // 3. Bulk Insert machine_readings
      if (machineReadingValues.length > 0) {
        await connection.query(
          `INSERT INTO machine_readings (daily_entry_id, machine_id, total_digital_sales, total_mechanical_sales, total_sales, cd, md, CB, MB, Active)
         VALUES ?`,
          [machineReadingValues]
        );
      }

      // 4. Mobile oil sales (Cash + Uncovered Credit-Only, with stock validation & zero double-deduction)
      const mobileOilRows = Array.isArray(body.mobile_oil_cash_sales)
        ? body.mobile_oil_cash_sales
        : (body.mobile_oil_cash_sales ? [body.mobile_oil_cash_sales] : []);
      const creditSales = Array.isArray(body.credit_sales) ? body.credit_sales : [];

      // Preload lube_products metadata when lube_product_id is supplied
      const lubeProductIds = new Set();
      for (const mobileOil of mobileOilRows) {
        const lpId = Number(mobileOil?.lube_product_id || 0);
        if (lpId > 0) lubeProductIds.add(lpId);
      }
      for (const cs of creditSales) {
        if (normalizeCreditSaleFuelType(cs?.fuelType ?? cs?.fuel_type) === 'Mobile Oil') {
          const lpId = Number(cs?.lube_product_id || 0);
          if (lpId > 0) lubeProductIds.add(lpId);
        }
      }

      const lubeProductMap = new Map();
      if (lubeProductIds.size > 0) {
        const lpIdsArr = Array.from(lubeProductIds);
        const lpPlaceholders = lpIdsArr.map(() => '?').join(', ');
        try {
          const [lpRows] = await connection.execute(
            `SELECT id, brand_name, container_type, container_size, default_rate
           FROM lube_products
           WHERE id IN (${lpPlaceholders})`,
            lpIdsArr
          );
          for (const lp of (lpRows || [])) {
            lubeProductMap.set(Number(lp.id), lp);
          }
        } catch (lpErr) {
          if (lpErr.code !== 'ER_NO_SUCH_TABLE' && lpErr.code !== 'ER_BAD_FIELD_ERROR') {
            throw lpErr;
          }
        }
      }

      const effectiveMobileOilItems = [];
      let totalCashSectionMobileOilLiters = 0;
      const cashSectionLitersByKey = new Map();

      for (const mobileOil of mobileOilRows) {
        const lpId = Number(mobileOil?.lube_product_id || 0) || null;
        const lpMeta = lpId ? lubeProductMap.get(lpId) : null;

        const parsedContainerLiters = Number(mobileOil?.container_liters ?? lpMeta?.container_size ?? 0);
        const containerLiters = Number.isFinite(parsedContainerLiters) && parsedContainerLiters > 0 ? parsedContainerLiters : null;
        const noOfContainersRaw = Number(mobileOil?.no_of_containers ?? 0);

        const parsedLitersSold = mobileOil?.liters_sold != null ? Number(mobileOil.liters_sold) : NaN;
        const litersSold = Number.isFinite(parsedLitersSold)
          ? parsedLitersSold
          : ((containerLiters && Number.isFinite(noOfContainersRaw) && noOfContainersRaw > 0)
            ? noOfContainersRaw * containerLiters
            : 0);

        const rawRatePerCan = Number(mobileOil?.rate_per_can ?? mobileOil?.ratePerCan ?? 0);
        const hasRatePerCan = Number.isFinite(rawRatePerCan) && rawRatePerCan > 0;
        const explicitTotalAmount = Number(mobileOil?.total_amount ?? mobileOil?.totalAmount ?? 0);
        let ratePerLiter = Number(mobileOil?.rate_per_liter ?? body.rates?.mobileOil ?? lpMeta?.default_rate ?? 0) || 0;
        if (litersSold <= 0 && (!Number.isFinite(noOfContainersRaw) || noOfContainersRaw <= 0) && ratePerLiter <= 0 && !hasRatePerCan) {
          continue;
        }

        const totalAmount = hasRatePerCan && Number.isFinite(noOfContainersRaw) && noOfContainersRaw > 0
          ? roundMoney(noOfContainersRaw * rawRatePerCan)
          : (Number.isFinite(explicitTotalAmount) && explicitTotalAmount > 0
            ? roundMoney(explicitTotalAmount)
            : roundMoney(litersSold * ratePerLiter));

        if (hasRatePerCan) {
          ratePerLiter = litersSold > 0
            ? Number((totalAmount / litersSold).toFixed(4))
            : rawRatePerCan;
        }
        const rawTypeInput = mobileOil?.container_type ?? lpMeta?.container_type ?? '';
        const rawTypeKey = normalizeContainerTypeKey(rawTypeInput);
        const hasExplicitContainerType = Boolean(rawTypeKey);
        const containerType = formatContainerTypeLabel(rawTypeInput) || 'Can';
        const noOfContainers = Number.isFinite(noOfContainersRaw) && noOfContainersRaw > 0
          ? Math.round(noOfContainersRaw)
          : (containerLiters && litersSold > 0 && Math.abs((litersSold / containerLiters) - Math.round(litersSold / containerLiters)) < 0.001
            ? Math.round(litersSold / containerLiters)
            : null);

        effectiveMobileOilItems.push({
          lube_product_id: lpId,
          liters_sold: litersSold,
          rate_per_liter: ratePerLiter,
          total_amount: totalAmount,
          container_type: containerType,
          container_liters: containerLiters,
          no_of_containers: noOfContainers,
          hasExplicitContainerType,
          typeKey: rawTypeKey,
          litersKey: normalizeContainerLitersKey(containerLiters)
        });

        if (litersSold > 0) {
          totalCashSectionMobileOilLiters += litersSold;
          if (hasExplicitContainerType) {
            const k = `${rawTypeKey}-${normalizeContainerLitersKey(containerLiters)}`;
            cashSectionLitersByKey.set(k, (cashSectionLitersByKey.get(k) || 0) + litersSold);
          }
        }
      }

      // Query available pump Mobile Oil stock (mobile_oil_purchase minus mobile_oil_cash_sales)
      let hasMobileOilPurchaseRecords = false;
      let totalPurchasedLiters = 0;
      let totalSoldLiters = 0;
      const stockBucketByKey = new Map();
      const stockBucketByType = new Map();

      if (pumpId) {
        try {
          const [moPurchaseRows] = await connection.execute(
            `SELECT
             LOWER(TRIM(COALESCE(container_type, ''))) AS container_type_key,
             MAX(TRIM(container_type)) AS raw_container_type,
             ROUND(COALESCE(container_liters, 0), 2) AS container_liters_norm,
             COALESCE(SUM(liters_purchased), 0) AS total_purchased_liters,
             COALESCE(SUM(no_of_containers), 0) AS total_purchased_containers
           FROM mobile_oil_purchase
           WHERE pump_id = ?
             AND (active = 1 OR active IS NULL)
           GROUP BY LOWER(TRIM(COALESCE(container_type, ''))), ROUND(COALESCE(container_liters, 0), 2)`,
            [pumpId]
          );

          hasMobileOilPurchaseRecords = Array.isArray(moPurchaseRows) && moPurchaseRows.length > 0;

          if (hasMobileOilPurchaseRecords) {
            const [moSaleRows] = await connection.execute(
              `SELECT
               LOWER(TRIM(COALESCE(container_type, ''))) AS container_type_key,
               ROUND(COALESCE(container_liters, 0), 2) AS container_liters_norm,
               COALESCE(SUM(liters_sold), 0) AS total_sold_liters,
               COALESCE(SUM(
                 CASE
                   WHEN no_of_containers IS NOT NULL THEN no_of_containers
                   WHEN COALESCE(container_liters, 0) > 0 THEN ROUND(liters_sold / container_liters)
                   ELSE 0
                 END
               ), 0) AS total_sold_containers
             FROM mobile_oil_cash_sales
             WHERE pump_id = ?
               AND (Active = 1 OR Active IS NULL)
             GROUP BY LOWER(TRIM(COALESCE(container_type, ''))), ROUND(COALESCE(container_liters, 0), 2)`,
              [pumpId]
            );

            const existingSaleByKey = new Map();
            for (const saleRow of (moSaleRows || [])) {
              const typeKey = normalizeContainerTypeKey(saleRow.container_type_key);
              const litersKey = normalizeContainerLitersKey(saleRow.container_liters_norm);
              const key = `${typeKey}-${litersKey}`;
              const prev = existingSaleByKey.get(key) || { soldLiters: 0, soldContainers: 0 };
              const soldL = Number(saleRow.total_sold_liters) || 0;
              const soldC = Number(saleRow.total_sold_containers) || 0;
              prev.soldLiters += soldL;
              prev.soldContainers += soldC;
              existingSaleByKey.set(key, prev);
              totalSoldLiters += soldL;
            }

            for (const purchRow of moPurchaseRows) {
              const typeKey = normalizeContainerTypeKey(purchRow.container_type_key);
              const litersKey = normalizeContainerLitersKey(purchRow.container_liters_norm);
              const key = `${typeKey}-${litersKey}`;
              const purchL = Number(purchRow.total_purchased_liters) || 0;
              const purchC = Number(purchRow.total_purchased_containers) || 0;
              totalPurchasedLiters += purchL;

              const bucket = stockBucketByKey.get(key) || {
                key,
                typeKey,
                litersKey,
                displayType: formatContainerTypeLabel(purchRow.raw_container_type || typeKey) || 'Can',
                containerLiters: Number(litersKey) || 0,
                purchasedLiters: 0,
                soldLiters: 0,
                purchasedContainers: 0,
                soldContainers: 0,
                availableLiters: 0,
                availableContainers: 0
              };
              bucket.purchasedLiters += purchL;
              bucket.purchasedContainers += purchC;
              const soldData = existingSaleByKey.get(key) || { soldLiters: 0, soldContainers: 0 };
              bucket.soldLiters = soldData.soldLiters;
              bucket.soldContainers = soldData.soldContainers;
              bucket.availableLiters = Math.max(0, bucket.purchasedLiters - bucket.soldLiters);
              bucket.availableContainers = Math.max(0, bucket.purchasedContainers - bucket.soldContainers);
              stockBucketByKey.set(key, bucket);
            }

            for (const bucket of stockBucketByKey.values()) {
              const typeAgg = stockBucketByType.get(bucket.typeKey) || {
                displayType: bucket.displayType,
                availableLiters: 0,
                availableContainers: 0
              };
              typeAgg.availableLiters += bucket.availableLiters;
              typeAgg.availableContainers += bucket.availableContainers;
              stockBucketByType.set(bucket.typeKey, typeAgg);
            }
          }
        } catch (stockCheckErr) {
          if (stockCheckErr.code !== 'ER_NO_SUCH_TABLE' && stockCheckErr.code !== 'ER_BAD_FIELD_ERROR') {
            throw stockCheckErr;
          }
        }
      }

      // Handle credit-only Mobile Oil sales without double-deducting if already present in mobile_oil_cash_sales
      let remainingUnmatchedCashLiters = totalCashSectionMobileOilLiters;
      const remainingCashByKey = new Map(cashSectionLitersByKey);
      const mobileOilCreditEntries = [];

      for (const cs of creditSales) {
        const rawFuelType = cs?.fuelType ?? cs?.fuel_type;
        if (normalizeCreditSaleFuelType(rawFuelType) !== 'Mobile Oil') continue;
        const qty = roundQuantity4(cs?.quantity ?? cs?.quantity_liters);
        if (qty <= 0) continue;

        const lpId = Number(cs?.lube_product_id || 0) || null;
        const lpMeta = lpId ? lubeProductMap.get(lpId) : null;
        const rawTypeInput = cs?.container_type ?? lpMeta?.container_type ?? '';
        const rawTypeKey = normalizeContainerTypeKey(rawTypeInput);
        const parsedContainerLiters = Number(cs?.container_liters ?? lpMeta?.container_size ?? 0);
        const containerLiters = Number.isFinite(parsedContainerLiters) && parsedContainerLiters > 0 ? parsedContainerLiters : null;
        const hasExplicitContainer = Boolean(rawTypeKey);
        const key = hasExplicitContainer ? `${rawTypeKey}-${normalizeContainerLitersKey(containerLiters)}` : null;

        mobileOilCreditEntries.push({
          cs,
          qty,
          lpId,
          lpMeta,
          rawFuelType,
          rawTypeInput,
          rawTypeKey,
          containerLiters,
          hasExplicitContainer,
          key,
          covered: 0
        });
      }

      // First pass: explicit container matches
      for (const item of mobileOilCreditEntries) {
        if (item.hasExplicitContainer && remainingCashByKey.has(item.key)) {
          const availKeyCash = remainingCashByKey.get(item.key) || 0;
          const covered = Math.min(item.qty, availKeyCash);
          remainingCashByKey.set(item.key, availKeyCash - covered);
          remainingUnmatchedCashLiters = Math.max(0, remainingUnmatchedCashLiters - covered);
          item.covered = covered;
        }
      }

      // Second pass: general cash-section Mobile Oil liters cover credit Mobile Oil entries without explicit container info
      const uncoveredCreditMobileOilItems = [];
      for (const item of mobileOilCreditEntries) {
        let uncoveredQty = item.qty - item.covered;
        if (uncoveredQty > 0.0001 && !item.hasExplicitContainer && remainingUnmatchedCashLiters > 0) {
          const generalCovered = Math.min(uncoveredQty, remainingUnmatchedCashLiters);
          remainingUnmatchedCashLiters -= generalCovered;
          uncoveredQty -= generalCovered;
        }

        if (uncoveredQty <= 0.0001) continue;

        const cs = item.cs;
        const priceTypeRaw = String(cs?.priceType ?? cs?.price_type ?? 'Regular').trim().toLowerCase();
        const priceType = priceTypeRaw === 'specific' ? 'Specific' : 'Regular';
        const baseRate = priceType === 'Regular'
          ? getRateFromFuelTypeAndPayloadRates(item.rawFuelType || 'Mobile Oil', body.rates, body.fuel_rates)
          : (Number(cs?.price || 0) || 0);
        const csTotal = cs?.total != null ? Number(cs.total) : (cs?.total_amount != null ? Number(cs.total_amount) : null);
        const ratePerLiter = baseRate > 0
          ? baseRate
          : (csTotal != null && item.qty > 0 ? csTotal / item.qty : 0);
        const totalAmount = (uncoveredQty === item.qty && csTotal != null && Number.isFinite(csTotal))
          ? csTotal
          : uncoveredQty * ratePerLiter;

        let containerType = formatContainerTypeLabel(item.rawTypeInput);
        let containerLiters = item.containerLiters;
        const hasExplicitContainerType = item.hasExplicitContainer;
        let typeKey = item.rawTypeKey;

        if (!hasExplicitContainerType && stockBucketByKey.size > 0) {
          const positiveBuckets = Array.from(stockBucketByKey.values()).filter((b) => b.availableLiters > 0.0001);
          const candidates = positiveBuckets.length > 0 ? positiveBuckets : Array.from(stockBucketByKey.values());
          let matchedBucket = null;
          if (candidates.length === 1) {
            matchedBucket = candidates[0];
          } else {
            const exactFit = candidates.find(
              (b) => b.availableLiters >= uncoveredQty - 0.0001 &&
                b.containerLiters > 0 &&
                Math.abs((uncoveredQty / b.containerLiters) - Math.round(uncoveredQty / b.containerLiters)) < 0.001
            );
            if (exactFit) matchedBucket = exactFit;
          }
          if (matchedBucket) {
            containerType = matchedBucket.displayType;
            containerLiters = matchedBucket.containerLiters > 0 ? matchedBucket.containerLiters : null;
            typeKey = matchedBucket.typeKey;
          }
        }

        if (!containerType) containerType = 'Can';
        const noOfContainersRaw = Number(cs?.no_of_containers ?? 0);
        const noOfContainers = Number.isFinite(noOfContainersRaw) && noOfContainersRaw > 0
          ? Math.round(noOfContainersRaw)
          : (containerLiters && uncoveredQty > 0 && Math.abs((uncoveredQty / containerLiters) - Math.round(uncoveredQty / containerLiters)) < 0.001
            ? Math.round(uncoveredQty / containerLiters)
            : null);

        uncoveredCreditMobileOilItems.push({
          lube_product_id: item.lpId,
          liters_sold: uncoveredQty,
          rate_per_liter: ratePerLiter,
          total_amount: totalAmount,
          container_type: containerType,
          container_liters: containerLiters,
          no_of_containers: noOfContainers,
          hasExplicitContainerType,
          typeKey,
          litersKey: normalizeContainerLitersKey(containerLiters)
        });
      }

      const allMobileOilSaleItems = [...effectiveMobileOilItems, ...uncoveredCreditMobileOilItems];

      // Validate available Mobile Oil stock before inserting mobile_oil_cash_sales
      if (
        pumpId &&
        hasMobileOilPurchaseRecords &&
        allMobileOilSaleItems.some((item) => item.liters_sold > 0 || (item.no_of_containers || 0) > 0)
      ) {
        const requestedByKey = new Map();
        const requestedByType = new Map();
        for (const item of allMobileOilSaleItems) {
          if (item.liters_sold <= 0 && (item.no_of_containers || 0) <= 0) continue;
          if (!item.hasExplicitContainerType) continue;

          if (item.container_liters != null && item.container_liters > 0) {
            const key = `${item.typeKey}-${item.litersKey}`;
            const prev = requestedByKey.get(key) || {
              displayType: item.container_type,
              litersKey: item.litersKey,
              liters: 0,
              containers: 0
            };
            prev.liters += item.liters_sold;
            prev.containers += Number(item.no_of_containers || 0);
            requestedByKey.set(key, prev);
          } else {
            const prevType = requestedByType.get(item.typeKey) || {
              displayType: item.container_type,
              liters: 0,
              containers: 0
            };
            prevType.liters += item.liters_sold;
            prevType.containers += Number(item.no_of_containers || 0);
            requestedByType.set(item.typeKey, prevType);
          }
        }

        for (const [key, reqItem] of requestedByKey.entries()) {
          const bucket = stockBucketByKey.get(key);
          const availLiters = bucket ? bucket.availableLiters : 0;
          const availContainers = bucket ? bucket.availableContainers : 0;
          if (reqItem.liters - availLiters > 0.0001) {
            await connection.rollback();
            return res.status(400).json({
              message: `Insufficient ${reqItem.displayType} (${reqItem.litersKey}L) Mobile Oil stock. Requested ${reqItem.liters.toFixed(2)} L exceeds available stock (${availLiters.toFixed(2)} L).`
            });
          }
          if (bucket && bucket.purchasedContainers > 0 && reqItem.containers > availContainers) {
            await connection.rollback();
            return res.status(400).json({
              message: `Insufficient ${reqItem.displayType} (${reqItem.litersKey}L) containers in stock. Requested ${reqItem.containers} exceeds available (${availContainers}).`
            });
          }
        }

        for (const [typeKey, reqTypeItem] of requestedByType.entries()) {
          const typeBucket = stockBucketByType.get(typeKey);
          const availLiters = typeBucket ? typeBucket.availableLiters : 0;
          if (reqTypeItem.liters - availLiters > 0.0001) {
            await connection.rollback();
            return res.status(400).json({
              message: `Insufficient ${reqTypeItem.displayType} Mobile Oil stock. Requested ${reqTypeItem.liters.toFixed(2)} L exceeds available stock (${availLiters.toFixed(2)} L).`
            });
          }
        }

        const totalAvailablePumpLiters = Math.max(0, totalPurchasedLiters - totalSoldLiters);
        const totalRequestedLiters = allMobileOilSaleItems.reduce((sum, item) => sum + (item.liters_sold || 0), 0);

        if (totalRequestedLiters - totalAvailablePumpLiters > 0.0001) {
          await connection.rollback();
          return res.status(400).json({
            message: `Insufficient Mobile Oil stock for pump. Requested ${totalRequestedLiters.toFixed(2)} L exceeds available stock (${totalAvailablePumpLiters.toFixed(2)} L).`
          });
        }
      }

      if (allMobileOilSaleItems.length > 0) {
        let hasLubeProductIdCol = false;
        try {
          const [mocCols] = await connection.execute(`SHOW COLUMNS FROM mobile_oil_cash_sales LIKE 'lube_product_id'`);
          hasLubeProductIdCol = Array.isArray(mocCols) && mocCols.length > 0;
        } catch (_) {
          hasLubeProductIdCol = false;
        }

        if (hasLubeProductIdCol) {
          const mobileOilSaleValuesWithLube = allMobileOilSaleItems.map((item) => [
            dailyEntryId, pumpId, item.lube_product_id || null, item.liters_sold, item.rate_per_liter,
            item.total_amount, item.container_type, item.container_liters, item.no_of_containers,
            nowTs, nowTs, cb, mb, 1
          ]);
          await connection.query(
            `INSERT INTO mobile_oil_cash_sales
            (daily_entry_id, pump_id, lube_product_id, liters_sold, rate_per_liter, total_amount, container_type, container_liters, no_of_containers, cd, md, CB, MB, Active)
           VALUES ?`,
            [mobileOilSaleValuesWithLube]
          );
        } else {
          const mobileOilSaleValues = allMobileOilSaleItems.map((item) => [
            dailyEntryId, pumpId, item.liters_sold, item.rate_per_liter, item.total_amount,
            item.container_type, item.container_liters, item.no_of_containers,
            nowTs, nowTs, cb, mb, 1
          ]);
          await connection.query(
            `INSERT INTO mobile_oil_cash_sales
            (daily_entry_id, pump_id, liters_sold, rate_per_liter, total_amount, container_type, container_liters, no_of_containers, cd, md, CB, MB, Active)
           VALUES ?`,
            [mobileOilSaleValues]
          );
        }
      }

      // Deduct total mobile oil sales (cash + uncovered credit-only) from fuel_tanks
      if (allMobileOilSaleItems.length > 0 && pumpId) {
        const totalMobileOilLitersSold = allMobileOilSaleItems.reduce(
          (sum, mo) => sum + (Number(mo?.liters_sold ?? 0) || 0), 0
        );
        if (totalMobileOilLitersSold > 0) {
          const [mobileOilTanks] = await connection.execute(
            `SELECT id, current_level FROM fuel_tanks
           WHERE pump_id = ? AND Active = 1 AND (LOWER(fuel_type) LIKE '%mobile%' OR LOWER(fuel_type) LIKE '%lube%')
           ORDER BY id ASC LIMIT 1`,
            [pumpId]
          );
          if (mobileOilTanks && mobileOilTanks.length > 0) {
            const tank = mobileOilTanks[0];
            const newLevel = Math.max(0, Number(tank.current_level || 0) - totalMobileOilLitersSold);
            await connection.execute(
              `UPDATE fuel_tanks SET current_level = ?, MB = ?, MD = NOW() WHERE id = ? AND Active = 1`,
              [newLevel, mb, tank.id]
            );
          }
        }
      }

      // 5. Daily expenses (saved after cash_management so we can use cash_management_id)
      const expenses = Array.isArray(body.expenses) ? body.expenses : [];
      const expensesTotal = expenses.reduce((sum, exp) => {
        const amount = Number(exp?.amount || 0) || 0;
        return amount > 0 ? sum + amount : sum;
      }, 0);



      // 6. Shifts table (shift_date, shift_name, meter readings, totals, status, CB, MB, CD, MD, Active)
      let openingDigital = 0, closingDigital = 0, openingMechanical = 0, closingMechanical = 0, totalFuelSold = 0;
      for (const machine of machines) {
        for (const nozzle of machine.nozzles || []) {
          const d = nozzle.digital || {};
          const m = nozzle.mechanical || {};
          openingDigital += Number(d.opening ?? 0);
          closingDigital += Number(d.closing ?? 0);
          openingMechanical += Number(m.opening ?? 0);
          closingMechanical += Number(m.closing ?? 0);
          totalFuelSold += Math.max(d.sold ?? 0, m.sold ?? 0);
        }
      }
      const totalSalesAmount = Number(body.report?.totalSales ?? 0) || 0;
      const shiftName = (body.shift === 'Night') ? 'Night' : 'Morning'; // Day -> Morning
      const managerId = body.userid != null ? parseInt(body.userid, 10) : null;


      if (managerId == null || isNaN(managerId)) {
        await connection.rollback();

        //return res.status(400).json({ message: 'User ID (userid) is required for shift manager_id. Please log in and try again.' });
        throw new Error('User ID (userid) is required for shift manager_id. Please log in and try again.');
      }
      const [shiftResult] = await connection.execute(
        `INSERT INTO shifts (shift_date, shift_name, manager_id, opening_digital_meter_reading, closing_digital_meter_reading,
        opening_mechanical_meter_reading, closing_mechanical_meter_reading, total_fuel_sold_, total_sales_amount, status, CB, MB, CD, MD, Active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLOSED', ?, ?, NOW(), NOW(), 1)`,
        [entryDate, shiftName, managerId, openingDigital, closingDigital, openingMechanical, closingMechanical, totalFuelSold, totalSalesAmount, cb, mb]
      );
      const shiftId = shiftResult.insertId;

      // 7. Cash management (daily_entry_id, shift_id, cash_from_previous_day, cash_from_previous_night, other_income, other_income_description, total_cash_in_hand, total_cash_outflow, final_cash_in_hand, cd, md, CB, MB, Active)
      const cash = body.cash_management || body.cash || {};
      const previousDay = Number(cash.previousDay ?? cash.cash_from_previous_day ?? 0) || 0;
      const previousNight = Number(cash.previousNight ?? cash.cash_from_previous_night ?? 0) || 0;
      const otherIncome = Number(cash.otherIncome ?? cash.other_income ?? 0) || 0;
      const recoveries = Array.isArray(body.recoveries) ? body.recoveries : [];
      const totalRecoveriesCashInHand = roundMoney(recoveries.reduce((sum, r) => {
        const amount = Number(r?.amount || 0) || 0;
        if (amount <= 0) return sum;
        return isRecoveryCashMode(getRecoveryPaymentMode(r)) ? sum + amount : sum;
      }, 0));
      const hasPositiveRecoveries = recoveries.some((r) => (Number(r?.amount || 0) || 0) > 0);
      const cashFromRecovery = hasPositiveRecoveries
        ? totalRecoveriesCashInHand
        : (Number(cash.cashFromRecovery ?? cash.cash_from_recovery ?? 0) || 0);
      const totalCreditSalesAmount = (Array.isArray(body.credit_sales) ? body.credit_sales : [])
        .reduce((sum, cs) => sum + (Number(cs?.total ?? cs?.total_amount ?? 0) || 0), 0);
      const mobileOilGrossSalesAmount = allMobileOilSaleItems.reduce((sum, item) => sum + (Number(item?.total_amount ?? 0) || 0), 0);
      const inventoryTankReturnDeduction = (Array.isArray(body.daily_tank_inventory) ? body.daily_tank_inventory : [])
        .reduce((sum, row) => sum + (Number(row?.tank_return_amount ?? 0) || 0), 0);
      const effectiveTankReturnDeduction = inventoryTankReturnDeduction > 0 ? inventoryTankReturnDeduction : nozzleTankReturnAmount;
      const computedNetNonCreditSales = Math.max(0, (nozzleGrossSalesAmount + mobileOilGrossSalesAmount) - effectiveTankReturnDeduction - totalCreditSalesAmount);
      const nonCashPaymentModesGross = normalizedPaymentModes.nonCashGrossTotal;
      const effectiveNonCreditCeiling = Math.max(computedNetNonCreditSales, totalSalesAmount);

      if (nonCashPaymentModesGross > effectiveNonCreditCeiling + 0.01) {
        const validationErr = new Error(
          `Non-cash payment modes total (${nonCashPaymentModesGross.toFixed(2)}) cannot exceed net non-credit sales (${effectiveNonCreditCeiling.toFixed(2)}).`
        );
        validationErr.statusCode = 400;
        throw validationErr;
      }

      const hasTotalCashInHandInPayload = body.total_cash_in_hand != null && body.total_cash_in_hand !== '';
      const fallbackNonCreditSalesForCash = totalSalesAmount > 0
        ? Math.max(0, totalSalesAmount - nonCashPaymentModesGross)
        : Math.max(0, computedNetNonCreditSales - nonCashPaymentModesGross);
      const totalCashInHand = hasTotalCashInHandInPayload
        ? (Number(body.total_cash_in_hand) || 0)
        : Math.max(0, previousDay + otherIncome + fallbackNonCreditSalesForCash);
      const rawNetCashWithdrawals = Array.isArray(body.net_cash_withdrawals) ? body.net_cash_withdrawals : [];
      const positiveNetCashWithdrawals = rawNetCashWithdrawals.filter((cnwd) => {
        const amount = Number(cnwd?.amount || 0);
        return Number.isFinite(amount) && amount > 0;
      });
      const legacyCashOutflowDigital = Math.max(0, Number(cash.cashOutflow?.digital ?? cash.cash_outflow_digital ?? 0) || 0);
      const netCashWithdrawals = positiveNetCashWithdrawals.length > 0
        ? positiveNetCashWithdrawals
        : (() => {
          const legacyNetCash = body.net_cash_withdrawal || {};
          const legacyAmount = Number(legacyNetCash.amount ?? legacyCashOutflowDigital) || 0;
          if (!Number.isFinite(legacyAmount) || legacyAmount <= 0) {
            return [];
          }
          return [{
            ...legacyNetCash,
            amount: legacyAmount
          }];
        })();
      const netCashWithdrawalTotal = netCashWithdrawals.reduce((sum, cnwd) => {
        const amount = Number(cnwd?.amount || 0);
        return Number.isFinite(amount) && amount > 0 ? sum + amount : sum;
      }, 0);
      const cashOutflowDigital = netCashWithdrawalTotal;

      const bankWithdrawls = Array.isArray(body.bank_withdrawals) ? body.bank_withdrawals : [];
      const bankWithdrawlsTotal = bankWithdrawls.reduce((sum, bw) => {
        const amount = Number(bw?.amount || 0);
        return Number.isFinite(amount) && amount > 0 ? sum + amount : sum;
      }, 0);
      const legacyCashOutflowBank = Math.max(0, Number(cash.cashOutflow?.bankDeposit ?? cash.cash_outflow_bank ?? 0) || 0);
      const cashOutflowBank = bankWithdrawlsTotal > 0 ? bankWithdrawlsTotal : legacyCashOutflowBank;

      const legacyCashOutflowOwner = Math.max(0, Number(cash.cashOutflow?.ownerWithdrawal ?? cash.cash_outflow_owner ?? 0) || 0);
      const legacyCashOutflowPumpAdvance = Math.max(0, Number(cash.cashOutflow?.pumpAdvance ?? cash.cash_outflow_pump_advance ?? 0) || 0);
      const ownerWithdrawalEntries = Array.isArray(body.owner_withdrawals) && body.owner_withdrawals.length > 0
        ? body.owner_withdrawals
        : (() => {
          const legacyOwnerWithdrawal = body.owner_withdrawal || {};
          const legacyAmount = Number(legacyOwnerWithdrawal.amount ?? legacyCashOutflowOwner) || 0;
          if (!Number.isFinite(legacyAmount) || legacyAmount <= 0) {
            return [];
          }
          return [{
            ...legacyOwnerWithdrawal,
            amount: legacyAmount
          }];
        })();
      const pumpAdvanceEntries = Array.isArray(body.pump_advance)
        ? body.pump_advance
          .map((entry) => ({
            pump_id: Number(entry?.pump_id || 0) || 0,
            amount: Number(entry?.amount || 0) || 0,
            reference_name: (entry?.reference_name || '').toString().trim(),
            purpose: (entry?.purpose || '').toString().trim()
          }))
          .filter((entry) => entry.pump_id > 0 && Number.isFinite(entry.amount) && entry.amount > 0)
        : [];
      const pumpAdvanceTotal = pumpAdvanceEntries.reduce((sum, entry) => sum + (Number(entry?.amount || 0) || 0), 0);
      const cashOutflowPumpAdvance = pumpAdvanceTotal > 0 ? pumpAdvanceTotal : legacyCashOutflowPumpAdvance;
      const staffAdvanceEntries = Array.isArray(body.staff_advances)
        ? body.staff_advances
          .map((entry) => ({
            ...entry,
            _type: String(entry?.type || '').toLowerCase() === 'credit' ? 'credit' : 'debit'
          }))
          .filter((entry) => Number(entry?.staff_id || 0) > 0 && Number.isFinite(Number(entry?.amount || 0)) && Number(entry?.amount || 0) > 0)
        : [];
      const staffAdvanceDebitAmount = staffAdvanceEntries
        .filter((entry) => entry._type === 'debit')
        .reduce((sum, entry) => sum + (Number(entry?.amount || 0) || 0), 0);
      const staffAdvanceCreditAmount = staffAdvanceEntries
        .filter((entry) => entry._type === 'credit')
        .reduce((sum, entry) => sum + (Number(entry?.amount || 0) || 0), 0);
      const legacyCashOutflowStaffAdvance = Math.max(0, Number(cash.cashOutflow?.staffAdvance ?? cash.cash_outflow_staff_advance ?? 0) || 0);
      const cashOutflowStaffAdvance = staffAdvanceDebitAmount > 0 ? staffAdvanceDebitAmount : legacyCashOutflowStaffAdvance;
      const ownerWithdrawalsTotal = ownerWithdrawalEntries.reduce((sum, entry) => {
        const amount = Number(entry?.amount || 0);
        return Number.isFinite(amount) && amount > 0 ? sum + amount : sum;
      }, 0);
      const cashOutflowOwner = ownerWithdrawalsTotal > 0 ? ownerWithdrawalsTotal : legacyCashOutflowOwner;
      const legacyCashOutflowSupplierPayments = Math.max(
        0,
        Number(
          cash.cashOutflow?.supplierPayments ??
          cash.cashOutflow?.supplierPayment ??
          cash.cash_outflow_supplier_payments ??
          0
        ) || 0
      );
      const hasExplicitSupplierPaymentEntries = supplierPaymentsData.items.some(
        (item) => item.transaction_type === 'PAYMENT'
      );
      const cashOutflowSupplierPayments = roundMoney(
        hasExplicitSupplierPaymentEntries
          ? supplierPaymentsData.cashTotal
          : (supplierPaymentsData.cashTotal > 0 ? supplierPaymentsData.cashTotal : legacyCashOutflowSupplierPayments)
      );

      // Always derive total_cash_outflow from non-duplicated components when any component is present;
      // fall back to body.total_cash_outflow only when no itemized/legacy component amounts were supplied.
      const computedComponentsOutflow = roundMoney(
        cashOutflowDigital +
        cashOutflowBank +
        cashOutflowOwner +
        cashOutflowPumpAdvance +
        cashOutflowStaffAdvance +
        expensesTotal +
        cashOutflowSupplierPayments
      );
      const payloadTotalCashOutflow = Number(body.total_cash_outflow);
      const totalCashOutflow = computedComponentsOutflow > 0
        ? computedComponentsOutflow
        : (Number.isFinite(payloadTotalCashOutflow) && payloadTotalCashOutflow > 0 ? roundMoney(payloadTotalCashOutflow) : 0);

      const alreadySubtractedCredit = hasTotalCashInHandInPayload || !(totalSalesAmount > 0);
      let finalCashInHand = roundMoney(
        (Number(totalCashInHand) || 0)
        + totalRecoveriesCashInHand
        + staffAdvanceCreditAmount
        - totalCashOutflow
        - (alreadySubtractedCredit ? 0 : totalCreditSalesAmount)
      );
      console.log('[submitDailyEntry] Cash/Sales Breakdown:', {
        totalSalesAmount,
        nozzleGrossSalesAmount,
        mobileOilGrossSalesAmount,
        effectiveTankReturnDeduction,
        nonCashPaymentModesGross,
        paymentServiceCharges: normalizedPaymentModes.totalServiceCharges,
        previousDay,
        otherIncome,
        totalCashInHand,
        totalRecoveriesCashInHand,
        staffAdvanceCreditAmount,
        totalCreditSalesAmount,
        expensesTotal,
        cashOutflowSupplierPayments,
        totalCashOutflow,
        finalCashBeforePumpAdvance: finalCashInHand
      });
      const otherIncomeDescription = (cash.otherIncomeDescription != null && String(cash.otherIncomeDescription).trim() !== '') ? String(cash.otherIncomeDescription).trim() : null;

      // 1. Get pump advance of this pump for the current date (not adjusted)
      const [pumpAdvanceRows] = await connection.execute(
        `     SELECT
            COALESCE(SUM(pa.amount), 0) AS total_advance
            FROM pump_advance pa
            INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND cm.Active = 1
            INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
            WHERE pa.pump_id = ?
          AND DATE(dse.entry_date) = ?
          AND pa.pump_advance_adjusted = 0
          AND pa.Active = 1`,
        [pumpId, entryDate]
      );

      console.log('before pumpadvance added in finalCashInHand ' + finalCashInHand);
      let totalPumpAdvance = 0;
      if (pumpAdvanceRows && pumpAdvanceRows.length > 0) {
        totalPumpAdvance = parseFloat(pumpAdvanceRows[0].total_advance) || 0;
        finalCashInHand = roundMoney(finalCashInHand + totalPumpAdvance);
        console.log('Pump Advance: ' + totalPumpAdvance);
        console.log('after added pump advance in finalCashInHand ' + finalCashInHand);
      }

      // Enforce sufficient Daily Sales Cash before supplier payment deductions
      const finalCashBeforeSupplierCash = roundMoney(finalCashInHand + cashOutflowSupplierPayments);
      if (cashOutflowSupplierPayments > 0 && finalCashBeforeSupplierCash < cashOutflowSupplierPayments) {
        const err = new Error('Insufficient Daily Sales Cash balance for supplier payment.');
        err.statusCode = 400;
        throw err;
      }

      // Insert into cash_in_hand table (always create new row)

      if (cashOutflowDigital !== 0) {


        /* const [pumpRows] = await connection.execute(
          `SELECT name FROM petrol_pumps WHERE id = ? LIMIT 1`,
          [pumpId]
        );
        const pumpName = pumpRows && pumpRows[0] && pumpRows[0].name
          ? String(pumpRows[0].name).trim()
          : ''; */
        const purpose = pumpName
          ? `Cash Received from Pump:  ${pumpName}`
          : 'Cash Received from Pump';


        const [rows] = await connection.execute(`
        SELECT balance
        FROM cash_in_hand
        WHERE Active = 1
        ORDER BY entry_date DESC, id DESC
        LIMIT 1
      `);
        const currentBalance = rows.length > 0 ? parseFloat(rows[0].balance) : 0;
        const newBalance = currentBalance + cashOutflowDigital; // credit adds to balance

        const [cinhandInsert] = await connection.execute(
          `INSERT INTO cash_in_hand (
        debit,
        credit,
        balance,
        purpose,
        created_at,
        CB,
        MB
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [0, cashOutflowDigital, newBalance, purpose, entryDate, cb, mb]
        );
      }

      // 2. Update pump_advance to mark as adjusted (only for current date)
      if (totalPumpAdvance > 0) {
        await connection.execute(
          `UPDATE pump_advance pa
             INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND cm.Active = 1
            INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
             SET pa.pump_advance_adjusted = 1, 
                 pa.MB = ?, 
                 pa.MD = NOW()
             WHERE pa.pump_id = ? 
               AND pa.pump_advance_adjusted = 0 
               AND pa.Active = 1
               AND DATE(dse.entry_date) = DATE(?)`,
          [mb, pumpId, entryDate]
        );
      }
      console.log('Pump Advance updated for pumpid : ' + pumpId + ' dated" ' + entryDate);

      const [cmInsert] = await connection.execute(
        `INSERT INTO cash_management (daily_entry_id, shift_id, cash_from_previous_day, cash_from_previous_night, other_income, cash_from_recovery, other_income_description, total_cash_in_hand, total_cash_outflow, final_cash_in_hand, cd, md, CB, MB, Active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), ?, ?, 1)`,
        [dailyEntryId, shiftId, previousDay, previousNight, otherIncome, cashFromRecovery, otherIncomeDescription, totalCashInHand, totalCashOutflow, finalCashInHand, cb, mb]
      );


      const cashManagementId = cmInsert.insertId;



      // 7.1 Daily expenses (Bulk Insert)
      const expenseValues = [];
      for (const exp of expenses) {
        const categoryId = Number(exp?.category_id || 0) || 0;
        const amount = Number(exp?.amount || 0) || 0;
        const description = (exp?.description != null && String(exp.description).trim() !== '')
          ? String(exp.description).trim()
          : null;
        if (!categoryId || amount <= 0) continue;

        expenseValues.push([
          cashManagementId, categoryId, amount, description, nowTs, nowTs, cb, mb, 1
        ]);
      }

      if (expenseValues.length > 0) {
        await connection.query(
          `INSERT INTO daily_expenses (cash_management_id, expense_category, amount, description, cd, md, CB, MB, Active)
         VALUES ?`,
          [expenseValues]
        );
      }

      // TASK 2: Add Expenses to GL
      if (expensesTotal > 0) {
        const [expJournal] = await connection.execute(`
        INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
        VALUES (?, 'Daily Operating Expenses', 'EXPENSE', ?, ?)
      `, [entryDate, expensesTotal, cb || 'System']);
        const expJournalId = expJournal.insertId;

        const [expAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '6000' LIMIT 1`);
        const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);

        let expAccId = expAcc.length > 0 ? expAcc[0].id : null;
        if (!expAccId) {
          const [newExp] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('6000', 'Operating Expenses', 'EXPENSE', 'Operating Expenses', 'DEBIT')
        `);
          expAccId = newExp.insertId;
        }

        let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
        if (!cashAccId) {
          const [newCash] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')
        `);
          cashAccId = newCash.insertId;
        }

        if (expAccId && cashAccId) {
          await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`, [expJournalId, expAccId, expensesTotal]);
          await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`, [expJournalId, cashAccId, expensesTotal]);
        }
      }

      // 6. Net Cash Withdrawals & 7. Bank Withdrawals (parsed above before cash_management)
      // ============================================
      // BATCH INSERT INTO CASH_OUTFLOW_NET
      // ============================================
      if (netCashWithdrawals && netCashWithdrawals.length > 0) {
        const values = [];
        const placeholders = [];

        for (const cnwd of netCashWithdrawals) {
          const amount = Number(cnwd?.amount || 0);
          if (!Number.isFinite(amount) || amount <= 0) continue;

          const rawName = cnwd?.recipientName ?? cnwd?.recipient_name;
          const recipientName = (rawName != null && String(rawName).trim() !== '')
            ? String(rawName).trim()
            : 'Owner';
          const rawRole = cnwd?.recipientRole ?? cnwd?.recipient_role;
          const recipientRole = (rawRole != null && String(rawRole).trim() !== '')
            ? String(rawRole).trim()
            : 'Owner';
          const reason = (cnwd?.reason != null && String(cnwd.reason).trim() !== '')
            ? String(cnwd.reason).trim()
            : 'Transfer to Cash in Hand';
          const rawReceipt = cnwd?.receiptReference ?? cnwd?.receipt_number ?? cnwd?.receipt_reference ?? cnwd?.reiptReference;
          const receiptNumber = (rawReceipt != null && String(rawReceipt).trim() !== '')
            ? String(rawReceipt).trim()
            : 'Transfer to Cash in Hand';
          const approvedBy = cb;

          values.push(
            cashManagementId,
            amount,
            recipientName,
            recipientRole,
            reason,
            receiptNumber,
            approvedBy,
            cb,
            mb
          );
          placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)');
        }

        if (values.length > 0) {
          const query = `
            INSERT INTO cash_outflow_net 
            (cash_management_id, amount, recipient_name, recipient_role, reason, receipt_number, 
             approved_by, CB, MB, CD, MD, Active) 
            VALUES ${placeholders.join(', ')}
        `;
          await connection.execute(query, values);
          console.log(`✅ Inserted ${placeholders.length} net cash withdrawal entries`);
        }
      }


      // ============================================
      // BATCH INSERT INTO BANK_WITHDRAWALS
      // ============================================
      if (bankWithdrawls && bankWithdrawls.length > 0) {
        const values = [];
        const placeholders = [];
        const transactionValues = [];
        const transactionPlaceholders = [];

        for (const banktransfer of bankWithdrawls) {
          const amount = Number(banktransfer?.amount || 0);
          if (!Number.isFinite(amount) || amount <= 0) continue;

          const bankName = (banktransfer?.bankName != null && String(banktransfer.bankName).trim() !== '')
            ? String(banktransfer.bankName).trim()
            : '';

          const accountTitle = (banktransfer?.accountTitle != null && String(banktransfer.accountTitle).trim() !== '')
            ? String(banktransfer.accountTitle).trim()
            : '';

          const accountNumber = (banktransfer?.accountNumber != null && String(banktransfer.accountNumber).trim() !== '')
            ? String(banktransfer.accountNumber).trim()
            : '';

          const transactionType = (banktransfer?.transactionType != null && String(banktransfer.transactionType).trim() !== '')
            ? String(banktransfer.transactionType).trim()
            : 'Cash Deposit';

          const transactionRef = (banktransfer?.transactionReference != null && String(banktransfer.transactionReference).trim() !== '')
            ? String(banktransfer.transactionReference).trim()
            : '';

          const reason = (banktransfer?.reason != null && String(banktransfer.reason).trim() !== '')
            ? String(banktransfer.reason).trim()
            : 'Bank Transfer/Deposit from Daily Sales Entry';

          // Get account ID from the bank transfer
          const accountId = banktransfer?.accountId != null ? Number(banktransfer.accountId) : null;

          // 1. Insert into bank_withdrawals table
          values.push(
            cashManagementId,
            amount,
            bankName,
            accountTitle,
            accountNumber,
            transactionType,
            transactionRef,
            reason,
            cb,
            mb
          );
          placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)');

          // 2. Insert into transactions table (for each bank withdrawal)
          if (accountId && Number.isFinite(accountId)) {
            transactionValues.push(
              null, // trip_id
              null, // cash_in_hand_id
              transactionType,
              transactionRef || null,
              reason,
              0, // Debit (0 for credit transactions)
              amount, // Credit
              accountId,
              entryDate,
              cb
            );
            transactionPlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW(), 1)');
          }
        }

        // Execute bank_withdrawals insert
        if (values.length > 0) {
          const query = `
            INSERT INTO cash_outflow_bank
            (cash_management_id, amount, bank_name, account_title, account_number, 
             transaction_type, transaction_ref, reason, CB, MB, CD, MD, Active) 
            VALUES ${placeholders.join(', ')}
        `;
          await connection.execute(query, values);
          console.log(`✅ Inserted ${bankWithdrawls.length} bank withdrawal entries`);
        }

        // Execute transactions insert
        if (transactionValues.length > 0) {
          const transactionQuery = `
            INSERT INTO transactions
            (trip_id, cash_in_hand_id, PaymentMode, ReferenceNo, Purpose, Debit, Credit, AccountID, Date, CD, CB, MD, Active)
            VALUES ${transactionPlaceholders.join(', ')}
        `;
          await connection.execute(transactionQuery, transactionValues);
          console.log(`✅ Inserted ${bankWithdrawls.length} transaction entries for bank withdrawals`);

          // Update account balances (batch update)
          const accountMap = new Map();

          for (const withdrawal of bankWithdrawls) {
            if (withdrawal.accountId && withdrawal.amount && withdrawal.amount > 0) {
              const accountId = parseInt(withdrawal.accountId);
              const amount = parseFloat(withdrawal.amount);

              if (accountMap.has(accountId)) {
                // Add to existing total for this account
                accountMap.set(accountId, accountMap.get(accountId) + amount);
              } else {
                // New account
                accountMap.set(accountId, amount);
              }
            }
          }

          // Now update each account with the total amount
          let updatedCount = 0;
          for (const [accountId, totalAmount] of accountMap) {
            const updateQuery = `
        UPDATE accounts 
        SET Balance = Balance + ?, 
            MD = NOW() 
        WHERE ID = ?
    `;
            const [result] = await connection.execute(updateQuery, [totalAmount, accountId]);
            if (result.affectedRows > 0) {
              updatedCount++;
              console.log(`✅ Updated account ${accountId}: +${totalAmount}`);
            }
          }
          console.log(`✅ Updated ${updatedCount} account(s)`);

        }
      }

      // TASK 4: Add Bank Withdrawals to GL
      let totalBankAmount = 0;
      for (const bt of bankWithdrawls) {
        totalBankAmount += Number(bt?.amount || 0) || 0;
      }

      if (totalBankAmount > 0) {
        const [bankJournal] = await connection.execute(`
        INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
        VALUES (?, 'Bank Deposit / Withdrawal', 'BANK_OUTFLOW', ?, ?)
      `, [entryDate, totalBankAmount, cb || 'System']);
        const bankJournalId = bankJournal.insertId;

        const bankAccId = await resolveBankGlAccountId(connection, bankWithdrawls[0]?.accountId || null);
        const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);

        let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
        if (!cashAccId) {
          const [newCash] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')
        `);
          cashAccId = newCash.insertId;
        }

        if (bankAccId && cashAccId) {
          await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`, [bankJournalId, bankAccId, totalBankAmount]);
          await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`, [bankJournalId, cashAccId, totalBankAmount]);
        }
      }



      // 8.1 Staff advances (stored as debit entries in staff_advance_salary)
      for (const advance of staffAdvanceEntries) {
        const staffId = Number(advance?.staff_id || 0) || 0;
        const amount = Number(advance?.amount || 0) || 0;
        const type = String(advance?._type || 'debit') === 'credit' ? 'credit' : 'debit';
        if (staffId <= 0 || amount <= 0) {
          continue;
        }

        await connection.execute(
          `INSERT INTO staff_advance_salary
          (staff_id, pump_id, cash_management_id, credit, debit, reason, CB, MB, cd, md, Active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [
            staffId,
            pumpId,
            cashManagementId,
            type === 'credit' ? amount : 0,
            type === 'debit' ? amount : 0,
            (advance?.reason || '').toString().trim().substring(0, 200) || 'Advance Salary',
            cb,
            mb
          ]
        );
      }

      // --- NEW: GL Entry for Staff Advances ---
      let totalStaffAdvance = 0;
      for (const adv of staffAdvanceEntries) {
        // Only deduct 'debit' type advances from cash (credit type adds to cash)
        if (String(adv?._type || 'debit') === 'debit') {
          totalStaffAdvance += Number(adv?.amount || 0) || 0;
        }
      }

      if (totalStaffAdvance > 0) {
        // 1. Create Journal Header
        const [advJournal] = await connection.execute(`
        INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
        VALUES (?, 'Staff Advance Payment', 'STAFF_ADVANCE', ?, ?)
      `, [entryDate, totalStaffAdvance, cb || 'System']);
        const advJournalId = advJournal.insertId;

        // 2. Fetch Account IDs (1000 = Cash, 1300 = Staff Advances)
        const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);
        let [advAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1300' LIMIT 1`);

        let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
        if (!cashAccId) {
          const [newCash] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')
        `);
          cashAccId = newCash.insertId;
        }

        // 3. Ensure Account 1300 exists
        let advAccId = advAcc.length > 0 ? advAcc[0].id : null;
        if (!advAccId) {
          const [newAdv] = await connection.execute(`
          INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
          VALUES ('1300', 'Staff Advances', 'ASSET', 'Current Assets', 'DEBIT')
        `);
          advAccId = newAdv.insertId;
        }

        if (cashAccId && advAccId) {
          // Debit Staff Advances (1300) - Asset increases
          await connection.execute(`
          INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
          VALUES (?, ?, ?, 0)
        `, [advJournalId, advAccId, totalStaffAdvance]);

          // Credit Cash (1000) - Asset decreases
          await connection.execute(`
          INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
          VALUES (?, ?, 0, ?)
        `, [advJournalId, cashAccId, totalStaffAdvance]);
        }
      }
      // --- END GL Entry for Staff Advances ---

      // 8.2 Cash outflow child tables (CB, MB, CD, MD on all)
      // Only insert if there's actual data (amount > 0 or recipient name provided)
      /* const netCash = body.net_cash_withdrawal || {};
      //OLD Code commented as batch insertion is provided above
      if (cashOutflowDigital > 0 || (netCash.recipientName && netCash.recipientName.trim())) {
        await connection.execute(
          `INSERT INTO cash_outflow_net (cash_management_id, amount, recipient_name, recipient_role, reason, receipt_number, approved_by, CB, MB, CD, MD, Active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [
            cashManagementId,
            cashOutflowDigital,
            (netCash.recipientName || '').trim() || 'N/A',
            (netCash.recipientRole || '').trim() || 'N/A',
            (netCash.reason || '').trim() || 'Transfer to Cash in Hand',
            (netCash.receiptReference || netCash.reiptReference || '').trim() || 'N/A',
            cb,
            cb,
            mb
          ]
        );
      } */

      /* const bankTransfer = body.bank_transfer || {};
      if (cashOutflowBank > 0 || (bankTransfer.bankName && bankTransfer.bankName.trim())) {
        const selectedAccountId = bankTransfer.accountId != null && bankTransfer.accountId !== ''
          ? Number(bankTransfer.accountId)
          : null;
  
        let bankNameForInsert = (bankTransfer.bankName || '').trim() || 'N/A';
        let accountTitleForInsert = (bankTransfer.accountTitle || '').trim() || null;
        let accountNumberForInsert = (bankTransfer.accountNumber || '').trim() || null;
  
        // Prefer authoritative account/bank names from DB when AccountID is provided from dropdown.
        if (selectedAccountId && Number.isFinite(selectedAccountId)) {
          const [[accountRow]] = await connection.execute(
            `SELECT a.AccountTitle, a.AccountNo, b.Name AS BankName
             FROM accounts a
             LEFT JOIN bank b ON b.ID = a.BankID
             WHERE a.ID = ?
             LIMIT 1`,
            [selectedAccountId]
          );
  
          if (accountRow) {
            bankNameForInsert = String(accountRow.BankName || bankNameForInsert).trim() || 'N/A';
            accountTitleForInsert = String(accountRow.AccountTitle || accountTitleForInsert || '').trim() || null;
            accountNumberForInsert = String(accountRow.AccountNo || accountNumberForInsert || '').trim() || null;
          }
        }
  
        await connection.execute(
          `INSERT INTO cash_outflow_bank (cash_management_id, amount, bank_name, account_title, account_number, transaction_type, transaction_ref, reason, CB, MB, CD, MD, Active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [
            cashManagementId,
            cashOutflowBank,
            bankNameForInsert,
            accountTitleForInsert,
            accountNumberForInsert,
            (bankTransfer.transactionType || 'Cash Deposit').trim(),
            (bankTransfer.transactionReference || '').trim() || null,
            (bankTransfer.reason || '').trim() || null,
            cb,
            mb
          ]
        );
  
        // Mirror bank outflow in transactions table for audit trail.
        // Keep trip_id and cash_in_hand_id NULL as requested.
        await connection.execute(
          `INSERT INTO transactions
            (trip_id, cash_in_hand_id, PaymentMode, ReferenceNo, Purpose, Debit, Credit, AccountID, Date, CD, CB, MD, Active)
           VALUES (NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, NOW(), 1)`,
          [
            (bankTransfer.transactionType || 'Cash Deposit').trim(),
            (bankTransfer.transactionReference || '').trim() || null,
            (bankTransfer.reason || 'Bank Transfer/Deposit from Daily Sales Entry').trim(),
            0,
            cashOutflowBank,
            (selectedAccountId && Number.isFinite(selectedAccountId)) ? selectedAccountId : null,
            entryDate,
            cb
          ]
        );
      } */

      //console.log('ownerWithdrawals:', ownerWithdrawalEntries, 'cashOutflowOwner:', cashOutflowOwner);

      // Handle owner withdrawals (multiple entries supported)
      for (const ownerWithdrawal of ownerWithdrawalEntries) {
        const ownerWithdrawalAmount = Number(ownerWithdrawal?.amount || 0);
        if (!Number.isFinite(ownerWithdrawalAmount) || ownerWithdrawalAmount <= 0) {
          continue;
        }

        const rawPersonTypeInput = ownerWithdrawal.personType ?? ownerWithdrawal.person_type ?? '';
        const personTypeNormalized = normalizeOwnerWithdrawalPersonType(rawPersonTypeInput, 'Manager');
        if (String(rawPersonTypeInput).replace(/\s+/g, ' ').trim().toLowerCase() === 'credit customer') {
          console.log('Received personType "Credit Customer", normalizing to "Local" for database storage.');
        }
        const personId = resolveOwnerWithdrawalPersonId(ownerWithdrawal);
        const personName = String(ownerWithdrawal.personName ?? ownerWithdrawal.person_name ?? '').trim();

        const [ownerOutflowResult] = await connection.execute(
          `INSERT INTO cash_outflow_owner 
      (cash_management_id, amount, person_type, person_name, person_id, purpose, notes, approved_by, CB, MB, CD, MD, Active)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NOW(), NOW(), 1)`,
          [
            cashManagementId,
            ownerWithdrawalAmount,
            personTypeNormalized,
            personName || 'N/A',
            personId,
            String(ownerWithdrawal.purpose || '').trim() || null,
            String(ownerWithdrawal.notes ?? ownerWithdrawal.additionalNotes ?? '').trim() || null,
            cb,
            mb
          ]
        );

      }

      // TASK 5A: Post Net Cash Withdrawals (cash_outflow_net) to GL -> Dr 3100 Owner Drawings / Cr 1000 Cash in Hand
      let totalNetCashWithdrawalAmount = 0;
      for (const cnwd of (netCashWithdrawals || [])) {
        const amt = Number(cnwd?.amount || 0);
        if (Number.isFinite(amt) && amt > 0) {
          totalNetCashWithdrawalAmount = roundMoney(totalNetCashWithdrawalAmount + amt);
        }
      }

      if (totalNetCashWithdrawalAmount > 0) {
        const ownerDrawDesc = `Owner Withdrawal (Net Cash) - Entry #${dailyEntryId}`;
        const [existingOwnerDraw] = await connection.execute(
          `SELECT id FROM gl_journals WHERE entry_date = ? AND module_source = 'OWNER_DRAW' AND description = ? LIMIT 1`,
          [entryDate, ownerDrawDesc]
        );
        if (!existingOwnerDraw || existingOwnerDraw.length === 0) {
          const drawAccId = await ensureGlAccountByCode(connection, '3100', 'Owner Drawings', 'EQUITY', 'Owner Equity', 'DEBIT');
          const cashAccId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
          const [ownerJournal] = await connection.execute(
            `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB)
             VALUES (?, ?, 'OWNER_DRAW', ?, ?)`,
            [entryDate, ownerDrawDesc, totalNetCashWithdrawalAmount, cb || 'System']
          );
          const ownerJournalId = ownerJournal.insertId;
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
            [ownerJournalId, drawAccId, totalNetCashWithdrawalAmount]
          );
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
            [ownerJournalId, cashAccId, totalNetCashWithdrawalAmount]
          );
        }
      }

      // TASK 5B: Post Cash on Credit (cash_outflow_owner) to GL by normalized person_type
      // Manager/Staff -> Dr 1300 Staff Advances / Cr 1000 Cash in Hand (module_source = 'STAFF_ADVANCE')
      // Local/Wholesale -> Dr 1100 Accounts Receivable / Cr 1000 Cash in Hand (module_source = 'CASH_ON_CREDIT')
      let totalManagerCashOnCredit = 0;
      let totalCustomerCashOnCredit = 0;
      for (const ow of (ownerWithdrawalEntries || [])) {
        const owAmt = Number(ow?.amount || 0);
        if (!Number.isFinite(owAmt) || owAmt <= 0) continue;
        const pType = normalizeOwnerWithdrawalPersonType(ow?.personType ?? ow?.person_type ?? '', 'Manager');
        if (pType === 'Local' || pType === 'Wholesale') {
          totalCustomerCashOnCredit = roundMoney(totalCustomerCashOnCredit + owAmt);
        } else {
          totalManagerCashOnCredit = roundMoney(totalManagerCashOnCredit + owAmt);
        }
      }

      if (totalManagerCashOnCredit > 0) {
        const mgrDesc = `Cash on Credit (Manager/Staff Advance) - Entry #${dailyEntryId}`;
        const [existingMgrJournal] = await connection.execute(
          `SELECT id FROM gl_journals WHERE entry_date = ? AND module_source = 'STAFF_ADVANCE' AND description = ? LIMIT 1`,
          [entryDate, mgrDesc]
        );
        if (!existingMgrJournal || existingMgrJournal.length === 0) {
          const staffAdvAccId = await ensureGlAccountByCode(connection, '1300', 'Staff Advances', 'ASSET', 'Current Assets', 'DEBIT');
          const cashAccId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
          const [mgrJournal] = await connection.execute(
            `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB)
             VALUES (?, ?, 'STAFF_ADVANCE', ?, ?)`,
            [entryDate, mgrDesc, totalManagerCashOnCredit, cb || 'System']
          );
          const mgrJournalId = mgrJournal.insertId;
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
            [mgrJournalId, staffAdvAccId, totalManagerCashOnCredit]
          );
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
            [mgrJournalId, cashAccId, totalManagerCashOnCredit]
          );
        }
      }

      if (totalCustomerCashOnCredit > 0) {
        const custDesc = `Cash on Credit (Customer Receivable) - Entry #${dailyEntryId}`;
        const [existingCustJournal] = await connection.execute(
          `SELECT id FROM gl_journals WHERE entry_date = ? AND module_source = 'CASH_ON_CREDIT' AND description = ? LIMIT 1`,
          [entryDate, custDesc]
        );
        if (!existingCustJournal || existingCustJournal.length === 0) {
          const arAccId = await ensureGlAccountByCode(connection, '1100', 'Accounts Receivable', 'ASSET', 'Current Assets', 'DEBIT');
          const cashAccId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
          const [custJournal] = await connection.execute(
            `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB)
             VALUES (?, ?, 'CASH_ON_CREDIT', ?, ?)`,
            [entryDate, custDesc, totalCustomerCashOnCredit, cb || 'System']
          );
          const custJournalId = custJournal.insertId;
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
            [custJournalId, arAccId, totalCustomerCashOnCredit]
          );
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
            [custJournalId, cashAccId, totalCustomerCashOnCredit]
          );
        }
      }

      let pumpadvanceamount = 0;
      for (const advanceEntry of pumpAdvanceEntries) {
        const advancePumpId = Number(advanceEntry.pump_id || 0) || 0;
        const advanceAmount = Number(advanceEntry.amount || 0) || 0;
        pumpadvanceamount += advanceAmount;
        if (!advancePumpId || !(advanceAmount > 0)) {
          continue;
        }

        await connection.execute(
          `INSERT INTO pump_advance
          (cash_management_id, amount, pump_id, reference_name, purpose, CB, MB, CD, MD, Active)
         VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [
            cashManagementId,
            advanceAmount,
            advancePumpId,
            advanceEntry.reference_name || null,
            advanceEntry.purpose || null,
            cb,
            mb
          ]
        );


      }

      // 9. Credit sales (reuses parsed creditSales from section 4)
      const runningLocalNetBalance = new Map();
      const runningSupplierFsNetBalance = new Map();
      let totalCreditAdvanceApplied = 0;
      let totalCreditArIncrease = 0;

      for (const cs of creditSales) {
        const customerId = cs.customer_id || null;
        const wsCustomerId = cs.ws_customer_id || null;
        const rawFuelType = cs.fuelType ?? cs.fuel_type;
        const fuelType = normalizeCreditSaleFuelType(rawFuelType);
        const quantityLiters = roundQuantity4(cs.quantity ?? cs.quantity_liters);
        const priceTypeRaw = String(cs.priceType ?? cs.price_type ?? 'Regular').trim().toLowerCase();
        const priceType = priceTypeRaw === 'specific' ? 'Specific' : 'Regular';
        const ratePerLiter = priceType === 'Regular'
          ? getRateFromFuelTypeAndPayloadRates(rawFuelType || fuelType, body.rates, body.fuel_rates)
          : (cs.price || 0);
        const totalAmount = cs.total ?? quantityLiters * (ratePerLiter || 0);
        const csAmount = roundMoney(Math.max(0, Number(totalAmount) || 0));
        const specificPrice = priceType === 'Specific' ? (cs.price || 0) : null;
        const notes = cs.notes || null;
        const customerVehicleId = customerId ? (cs.customer_vehicle_id || null) : null;

        // Track self-customer fuel movement in fuel_purchased ledger.

        let fuelPurchasedId = null;
        console.log(`Received quantity: ${cs.quantity} (type: ${typeof cs.quantity})`);
        if (wsCustomerId !== null && wsCustomerId !== undefined) {
          const [fuelResult] = await connection.execute(
            `INSERT INTO fuel_purchased
         (fuel_type, purchase_reference, liters_purchased, CB, MB, Active)
          VALUES (?, ?, ?, ?, ?, 1)`,
            [
              fuelType,
              'Transferred from ' + pumpName,
              quantityLiters,
              cb,
              mb
            ]
          );
          fuelPurchasedId = fuelResult.insertId;
        }

        const couponNo = (cs.coupon_no != null && String(cs.coupon_no).trim() !== '') ? String(cs.coupon_no).trim() : null;
        const slipDate = (cs.slip_date != null && String(cs.slip_date).trim() !== '')
          ? normalizeDateFormat(cs.slip_date)
          : entryDate;
        const vehicleNo = (cs.vehicle_no != null && String(cs.vehicle_no).trim() !== '') ? String(cs.vehicle_no).trim() : null;
        const mileage = (cs.mileage != null && cs.mileage !== '' && Number.isFinite(Number(cs.mileage)))
          ? parseInt(cs.mileage, 10)
          : null;

        // Reject duplicate active coupon_no with HTTP 409
        if (couponNo) {
          const [dupCoupon] = await connection.execute(
            `SELECT id FROM credit_sales WHERE coupon_no = ? AND Active = 1 LIMIT 1`,
            [couponNo]
          );
          if (dupCoupon && dupCoupon.length > 0) {
            await connection.rollback();
            return res.status(409).json({
              message: `Duplicate coupon number "${couponNo}" already exists.`
            });
          }
        }

        // Compute how much of this credit sale is absorbed by pre-existing Customer Advance
        if (csAmount > 0) {
          if (customerId) {
            const cid = Number(customerId);
            if (!runningLocalNetBalance.has(cid)) {
              const custState = await getLocalCustomerLedgerState(connection, cid);
              runningLocalNetBalance.set(cid, custState.netBalance);
            }
            const currentNet = runningLocalNetBalance.get(cid);
            const availableAdvance = roundMoney(Math.max(0, -currentNet));
            const advanceApplied = roundMoney(Math.min(csAmount, availableAdvance));
            const arIncrease = roundMoney(Math.max(0, csAmount - advanceApplied));
            totalCreditAdvanceApplied = roundMoney(totalCreditAdvanceApplied + advanceApplied);
            totalCreditArIncrease = roundMoney(totalCreditArIncrease + arIncrease);
            runningLocalNetBalance.set(cid, roundMoney(currentNet + csAmount));
          } else if (wsCustomerId) {
            const wsid = Number(wsCustomerId);
            if (!runningSupplierFsNetBalance.has(wsid)) {
              const supState = await getSupplierFuelStationBalance(connection, wsid);
              runningSupplierFsNetBalance.set(wsid, supState.netBalance);
            }
            const currentNet = runningSupplierFsNetBalance.get(wsid);
            const availableAdvance = roundMoney(Math.max(0, -currentNet));
            const advanceApplied = roundMoney(Math.min(csAmount, availableAdvance));
            const arIncrease = roundMoney(Math.max(0, csAmount - advanceApplied));
            totalCreditAdvanceApplied = roundMoney(totalCreditAdvanceApplied + advanceApplied);
            totalCreditArIncrease = roundMoney(totalCreditArIncrease + arIncrease);
            runningSupplierFsNetBalance.set(wsid, roundMoney(currentNet + csAmount));
          } else {
            totalCreditArIncrease = roundMoney(totalCreditArIncrease + csAmount);
          }
        }

        await connection.execute(
          `INSERT INTO credit_sales (daily_entry_id, fuel_purchased_id, fuel_station_customer_id,
         ws_customer_id, customer_vehicle_id, fuel_type, quantity_liters, rate_per_liter,
          total_amount, price_type, specific_price, notes, coupon_no, slip_date, vehicle_no, mileage,
          payment_status, cd, md, CB, MB, Active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', NOW(), NOW(), ?, ?, 1)`,
          [dailyEntryId, fuelPurchasedId, customerId, wsCustomerId, customerVehicleId, fuelType,
            quantityLiters, ratePerLiter || 0, totalAmount, priceType, specificPrice, notes,
            couponNo, slipDate, vehicleNo, mileage, cb, mb]
        );

        // 1. Update Customer Ledger for Local Customer
        if (customerId) {
          const purposeParts = ['Fuel Sale'];
          if (couponNo) purposeParts.push(`Coupon #${couponNo}`);
          if (vehicleNo) purposeParts.push(`Vehicle: ${vehicleNo}`);
          purposeParts.push(`Entry #${dailyEntryId}`);
          const ledgerPurpose = purposeParts.join(' | ');

          await appendCustomerLedgerEntry(connection, {
            customerId,
            refType: 'SALE',
            receivedIn: 'Credit Sale',
            purpose: ledgerPurpose,
            debit: totalAmount,
            credit: 0,
            cb,
            mb
          });
        }
      }

      // 9a. Recoveries (Supplier Trip Recovery): apply to trip payables using FIFO
      // NOTE: For Daily Sales Entry flow we do NOT create cash_in_hand rows because the amount
      // is already captured in cash_management.cash_from_recovery.
      const dailyRecoveries = Array.isArray(body.recoveries) ? body.recoveries : [];
      const replaceEntryId = Number(body.replace_daily_entry_id || 0);
      if (replaceEntryId > 0) {
        await deactivateCustomerLedgerForEntry(connection, replaceEntryId, mb);
      }
      //console.log('dailyRecoveries:', dailyRecoveries);

      let hasRecoveryBankAccountIdCol = false;
      if (dailyRecoveries.length > 0) {
        const [recBankCols] = await connection.execute(
          `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'fuel_station_customer_recoveries'
             AND COLUMN_NAME = 'bank_account_id'
           LIMIT 1`
        );
        hasRecoveryBankAccountIdCol = Array.isArray(recBankCols) && recBankCols.length > 0;
      }

      let totalRecoveryGlAmount = 0;
      let totalRecoveryDueSettled = 0;
      let totalRecoveryAdvanceAdded = 0;
      const recoveryDebitByGlAccount = new Map();
      const addRecoveryGlDebit = (glAccountId, debitAmount) => {
        const amt = roundMoney(debitAmount);
        if (!glAccountId || amt <= 0) return;
        recoveryDebitByGlAccount.set(
          Number(glAccountId),
          roundMoney((recoveryDebitByGlAccount.get(Number(glAccountId)) || 0) + amt)
        );
      };

      for (const recovery of dailyRecoveries) {
        const wsCustomerId = recovery?.ws_customer_id != null && recovery.ws_customer_id !== '' ? Number(recovery.ws_customer_id) : null;
        const CustomerId = recovery?.customer_id != null && recovery.customer_id !== '' ? Number(recovery.customer_id) : null;
        const recoverySource = String(recovery?.recovery_source || '').toLowerCase();
        const amount = roundMoney(Number(recovery?.amount || 0) || 0);
        const isSupplierFuelStationRecovery = wsCustomerId != null && Number.isFinite(wsCustomerId) && wsCustomerId > 0 && recoverySource === 'fuel_station' && amount > 0;
        const isCustomerRecovery = CustomerId != null && Number.isFinite(CustomerId) && CustomerId > 0 && amount > 0;
        const isSupplierTripRecovery = wsCustomerId != null && Number.isFinite(wsCustomerId) && wsCustomerId > 0 && recoverySource === 'trip' && amount > 0;

        if (!isCustomerRecovery && !isSupplierFuelStationRecovery && !isSupplierTripRecovery) {
          continue;
        }

        // Compute current due BEFORE inserting the recovery ledger / recovery row
        let currentDue = 0;
        if (isCustomerRecovery) {
          const custState = await getLocalCustomerLedgerState(connection, CustomerId);
          currentDue = custState.currentDue;
        } else if (isSupplierFuelStationRecovery) {
          const supFsState = await getSupplierFuelStationBalance(connection, wsCustomerId);
          currentDue = supFsState.currentDue;
        } else if (isSupplierTripRecovery) {
          currentDue = await getSupplierTripDue(connection, wsCustomerId);
        }
        const dueSettled = roundMoney(Math.min(amount, currentDue));
        const advanceAdded = roundMoney(Math.max(0, amount - dueSettled));

        const recoveryDate = entryDate;
        const paymentMode = getRecoveryPaymentMode(recovery);
        const rawReferenceNo = (recovery?.reference_no ?? recovery?.reference ?? '').toString().trim();
        const recoveryReference = (rawReferenceNo || 'Recovery of Credit Fuels').slice(0, 100);

        let bankAccountId = null;
        let transactionId = null;
        if (paymentMode === 'Bank Account') {
          bankAccountId = parsePositiveIntOrNull(
            recovery?.bank_account_id ?? recovery?.bankAccountId ?? recovery?.account_id ?? recovery?.accountId
          );
          if (!bankAccountId) {
            const err = new Error('Valid active bank_account_id is required when recovery payment_mode is Bank Account.');
            err.statusCode = 400;
            throw err;
          }
          const txPurpose = (rawReferenceNo
            ? `Customer Recovery - ${rawReferenceNo} (Entry #${dailyEntryId})`
            : `Customer Recovery (Entry #${dailyEntryId})`).slice(0, 255);
          transactionId = await creditBankAccountForRecovery(connection, {
            bankAccountId,
            amount,
            entryDate: recoveryDate,
            purpose: txPurpose,
            referenceNo: rawReferenceNo ? rawReferenceNo.slice(0, 100) : null,
            cb,
            mb
          });
        }

        const recoveryDebitGlId = (paymentMode === 'Bank Account' && bankAccountId)
          ? await resolveBankGlAccountId(connection, bankAccountId)
          : await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
        addRecoveryGlDebit(recoveryDebitGlId, amount);
        totalRecoveryGlAmount = roundMoney(totalRecoveryGlAmount + amount);
        totalRecoveryDueSettled = roundMoney(totalRecoveryDueSettled + dueSettled);
        totalRecoveryAdvanceAdded = roundMoney(totalRecoveryAdvanceAdded + advanceAdded);

        if (isCustomerRecovery) {
          await insertFuelStationRecoveryRow(connection, hasRecoveryBankAccountIdCol, {
            customerId: CustomerId,
            wsCustomerId: null,
            pumpId,
            transactionId,
            bankAccountId,
            recoveryDate,
            amount,
            paymentMode,
            reference: recoveryReference,
            cb,
            mb
          });

          // Mirror station recovery as a credit row on customer_ledger without extra GL 1100 posting
          await appendCustomerLedgerEntry(connection, {
            customerId: CustomerId,
            refType: 'RECOVERY',
            receivedIn: formatCustomerLedgerRecoveryReceivedIn(paymentMode),
            purpose: `Recovery | ${recoveryReference} | Entry #${dailyEntryId}`,
            debit: 0,
            credit: amount,
            cb,
            mb
          });
        }
        if (isSupplierFuelStationRecovery) {
          await insertFuelStationRecoveryRow(connection, hasRecoveryBankAccountIdCol, {
            customerId: null,
            wsCustomerId,
            pumpId,
            transactionId,
            bankAccountId,
            recoveryDate,
            amount,
            paymentMode,
            reference: recoveryReference,
            cb,
            mb
          });
        }

        if (!isSupplierTripRecovery) {
          continue;
        }

        let remainingRecoveryAmount = amount;
        let tripIdForRecovery = null;

        const [tripsWithBalance] = await connection.execute(
          `SELECT t.id, t.amount_collected, t.total_amount,
                (COALESCE(t.total_amount, 0) - COALESCE(t.amount_collected, 0)) as remaining
         FROM trips t
         INNER JOIN pol_sale ps ON t.id = ps.trip_id AND ps.Active = 1
         WHERE ps.client_id = ?
           AND t.status != 'Cancelled'
           AND t.active = 1
           AND (COALESCE(t.total_amount, 0) - COALESCE(t.amount_collected, 0)) > 0
         ORDER BY t.start_date ASC, t.id ASC`,
          [wsCustomerId]
        );

        if (tripsWithBalance.length > 0) {
          tripIdForRecovery = Number(tripsWithBalance[0].id);
        }

        for (const trip of tripsWithBalance) {
          if (remainingRecoveryAmount <= 0) break;

          const totalAmount = Number(trip.total_amount || 0) || 0;
          const currentCollected = Number(trip.amount_collected || 0) || 0;
          const remaining = totalAmount - currentCollected;
          if (remaining <= 0) continue;

          const amountToApply = Math.min(remainingRecoveryAmount, remaining);
          const newCollected = currentCollected + amountToApply;

          await connection.execute(
            `UPDATE trips
           SET amount_collected = ?, MD = NOW()
           WHERE id = ?`,
            [newCollected, trip.id]
          );

          remainingRecoveryAmount -= amountToApply;
        }

        await connection.execute(
          `INSERT INTO recoveries (transactionID, ClientID, trip_id, Amount, Date, Payment_Head, Reference, CD, MD, Active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW(), 1)`,
          [
            transactionId,
            wsCustomerId,
            tripIdForRecovery,
            amount,
            entryDate,
            paymentMode === 'Bank Account' ? 'Bank Account' : (paymentMode === 'Daily Sales Cash' ? 'Daily Sales Cash' : 'Cash in Hand'),
            rawReferenceNo ? rawReferenceNo.slice(0, 50) : null,
            entryDate
          ]
        );
      }

      // TASK 3: Add Recoveries to GL (split credits across 1100 AR and 2100 Customer Advances)
      if (totalRecoveryGlAmount > 0) {
        const creditSum = roundMoney(totalRecoveryDueSettled + totalRecoveryAdvanceAdded);
        const glDiff = roundMoney(totalRecoveryGlAmount - creditSum);
        if (glDiff !== 0) {
          if (totalRecoveryAdvanceAdded > 0) {
            totalRecoveryAdvanceAdded = roundMoney(Math.max(0, totalRecoveryAdvanceAdded + glDiff));
          } else {
            totalRecoveryDueSettled = roundMoney(Math.max(0, totalRecoveryDueSettled + glDiff));
          }
        }

        const [recJournal] = await connection.execute(
          `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB)
           VALUES (?, 'Customer Recovery', 'RECOVERY', ?, ?)`,
          [entryDate, totalRecoveryGlAmount, cb || 'System']
        );
        const recJournalId = recJournal.insertId;

        for (const [accountId, debitAmt] of recoveryDebitByGlAccount.entries()) {
          if (debitAmt > 0) {
            await connection.execute(
              `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
              [recJournalId, accountId, debitAmt]
            );
          }
        }

        if (totalRecoveryDueSettled > 0) {
          const arAccId = await ensureGlAccountByCode(
            connection,
            '1100',
            'Accounts Receivable',
            'ASSET',
            'Current Assets',
            'DEBIT'
          );
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
            [recJournalId, arAccId, totalRecoveryDueSettled]
          );
        }

        if (totalRecoveryAdvanceAdded > 0) {
          const custAdvAccId = await ensureGlAccountByCode(
            connection,
            '2100',
            'Customer Advances',
            'LIABILITY',
            'Current Liabilities',
            'CREDIT'
          );
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
            [recJournalId, custAdvAccId, totalRecoveryAdvanceAdded]
          );
        }
      }

      // 9b. Received quantity saved into daily_tank_inventory.

      const dailyTankInventoryRows = Array.isArray(body.daily_tank_inventory) ? body.daily_tank_inventory : [];

      const tankIds = [...new Set(dailyTankInventoryRows.map((row) => Number(row?.tank_id || 0)).filter((id) => id > 0))];
      const tankFuelMap = new Map();
      if (tankIds.length > 0) {
        const placeholders = tankIds.map(() => '?').join(', ');
        const [tankRows] = await connection.execute(
          `SELECT id, fuel_type FROM fuel_tanks WHERE id IN (${placeholders})`,
          tankIds
        );
        for (const tankRow of (tankRows || [])) {
          tankFuelMap.set(Number(tankRow.id), String(tankRow.fuel_type || ''));
        }
      }

      for (const row of dailyTankInventoryRows) {
        const tankId = Number(row?.tank_id || 0);
        const openingLevel = row?.opening_level != null ? Number(row.opening_level) : null;
        const closingLevel = row?.closing_level != null ? Number(row.closing_level) : null;
        const receivedQuantity = Number(row?.received_quantity || 0) || 0;
        const soldQuantity = Number(row?.sold_quantity || 0) || 0;
        const purchaseReference = row?.purchase_reference != null && String(row.purchase_reference).trim() !== ''
          ? String(row.purchase_reference).trim()
          : null;
        if (!tankId || (receivedQuantity <= 0 && soldQuantity <= 0 && openingLevel == null && closingLevel == null && !purchaseReference)) {
          continue;
        }

        const [existingInventoryRows] = await connection.execute(
          `SELECT id, received_quantity, purchase_reference
         FROM daily_tank_inventory
         WHERE daily_entry_id = ? AND tank_id = ? AND Active = 1
         LIMIT 1`,
          [dailyEntryId, tankId]
        );

        if (existingInventoryRows && existingInventoryRows.length > 0) {
          const existingRow = existingInventoryRows[0];
          const updatedReceivedQuantity = Number(existingRow.received_quantity || 0) + receivedQuantity;
          await connection.execute(
            `UPDATE daily_tank_inventory
           SET opening_level = COALESCE(?, opening_level),
               closing_level = COALESCE(?, closing_level),
               received_quantity = ?,
               sold_quantity = COALESCE(?, sold_quantity),
               purchase_reference = COALESCE(?, purchase_reference),
               MB = ?,
               md = NOW()
           WHERE id = ?`,
            [openingLevel, closingLevel, updatedReceivedQuantity, soldQuantity > 0 ? soldQuantity : null, purchaseReference, mb, existingRow.id]
          );
        } else {
          await connection.execute(
            `INSERT INTO daily_tank_inventory
             (daily_entry_id, tank_id, opening_level, closing_level, received_quantity, sold_quantity, purchase_reference, cd, md, CB, MB, Active)
           VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), ?, ?, 1)`,
            [dailyEntryId, tankId, openingLevel, closingLevel, receivedQuantity, soldQuantity, purchaseReference, cb, mb]
          );
        }
      }

      // 10. Update tank sold quantities from machine/nozzle sales and recompute live tank stock.
      const tankSyncResult = await syncTankInventoryAndStockForDailyEntry(connection, {
        dailyEntryId,
        pumpId,
        machines,
        allowUnallocatedTankStock,
        cb,
        mb
      });

      // ============================================================
      // 11. FIFO COGS: Calculate and record Cost of Goods Sold
      // Group total sold liters by fuel type, then process FIFO for each
      // ============================================================
      const fifoSoldByFuel = { Petrol: 0, Diesel: 0, 'Mobile Oil': 0 };
      const fifoRevenueByFuel = { Petrol: 0, Diesel: 0, 'Mobile Oil': 0 };
      const payloadRates = body.rates || {};

      // Aggregate net nozzle sales (excluding tank return/test liters) by fuel type
      for (const machine of machines) {
        for (const nozzle of machine.nozzles || []) {
          const sold = resolveNozzleNetSold(nozzle);
          if (sold <= 0) continue;

          const rawFuelType = String(nozzle.nozzle_type || nozzle.fuelType || machine.fuelType || 'Petrol').trim() || 'Petrol';
          const lowerFuel = rawFuelType.toLowerCase();
          const byFuelTypeRates = payloadRates.byFuelType || {};
          const matchedRateKey = Object.keys(byFuelTypeRates).find((k) => k.toLowerCase() === lowerFuel);

          let fuelLabel = rawFuelType;
          let rate = matchedRateKey && Number(byFuelTypeRates[matchedRateKey]) > 0 ? Number(byFuelTypeRates[matchedRateKey]) : 0;
          if (!rate) {
            rate = getRateFromFuelTypeAndPayloadRates(rawFuelType, body.rates, body.fuel_rates);
          }

          if (lowerFuel === 'petrol' || lowerFuel === 'pmg' || lowerFuel === 'super') {
            fuelLabel = 'Petrol';
            if (!rate) rate = Number(payloadRates.petrol) || 0;
          } else if (lowerFuel === 'diesel' || lowerFuel === 'hsd') {
            fuelLabel = 'Diesel';
            if (!rate) rate = Number(payloadRates.diesel) || 0;
          } else if (lowerFuel.includes('mobile') || lowerFuel.includes('oil') || lowerFuel.includes('lube')) {
            fuelLabel = 'Mobile Oil';
            if (!rate) rate = Number(payloadRates.mobileOil) || 0;
          } else {
            if (!rate) rate = Number(payloadRates.petrol) || 0;
          }

          fifoSoldByFuel[fuelLabel] = (fifoSoldByFuel[fuelLabel] || 0) + sold;
          fifoRevenueByFuel[fuelLabel] = (fifoRevenueByFuel[fuelLabel] || 0) + (sold * rate);
        }
      }

      // Also include mobile oil sales (cash + uncovered credit-only) in FIFO
      for (const mobileOil of allMobileOilSaleItems) {
        const litersSold = Number(mobileOil?.liters_sold ?? 0) || 0;
        const itemAmount = Number(mobileOil?.total_amount ?? 0);
        const ratePerLiter = Number(mobileOil?.rate_per_liter ?? payloadRates.mobileOil ?? 0) || 0;
        if (litersSold > 0) {
          fifoSoldByFuel['Mobile Oil'] += litersSold;
          fifoRevenueByFuel['Mobile Oil'] += itemAmount > 0 ? itemAmount : (litersSold * ratePerLiter);
        }
      }

      // Process FIFO for each fuel type with sales
      const fifoResults = {};
      let totalFifoCogs = 0;
      for (const [fuelType, litersSold] of Object.entries(fifoSoldByFuel)) {
        if (litersSold <= 0) continue;

        try {
          const result = await processFIFOCogs(connection, pumpId, fuelType, litersSold, entryDate, cb);
          fifoResults[fuelType] = result;
          totalFifoCogs += result.totalCogs;
        } catch (fifoErr) {
          console.error(`[FIFO] Error processing ${fuelType} COGS:`, fifoErr.message);
          // Don't fail the entire submission if FIFO encounters an issue
          fifoResults[fuelType] = { totalCogs: 0, journalId: null, shortage: litersSold, error: fifoErr.message };
        }
      }

      // ============================================================
      // 12. Revenue GL Entry: Record Sales Revenue (Split Cash, Card/QR Payment Modes, Service Charges, and Credit AR)
      // ============================================================
      const fifoRevenueTotal = roundMoney(Object.values(fifoRevenueByFuel).reduce((sum, val) => sum + val, 0));
      const totalCreditSales = roundMoney(creditSales.reduce((sum, cs) => sum + (Number(cs.total ?? cs.total_amount) || 0), 0));
      const totalRevenue = fifoRevenueTotal > 0
        ? fifoRevenueTotal
        : roundMoney(Math.max(0, Math.max(computedNetNonCreditSales, totalSalesAmount) + totalCreditSales));
      let revJournalId = null;

      if (totalRevenue > 0) {
        const [revJournal] = await connection.execute(`
        INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
        VALUES (?, 'Daily Fuel Sales Revenue', 'SALE_REVENUE', ?, ?)
      `, [entryDate, totalRevenue, cb || 'System']);
        revJournalId = revJournal.insertId;

        const cashAccId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
        const arAccId = await ensureGlAccountByCode(connection, '1100', 'Accounts Receivable', 'ASSET', 'Current Assets', 'DEBIT');
        const revAccId = await ensureGlAccountByCode(connection, '4000', 'Sales Revenue', 'REVENUE', 'Operating Revenue', 'CREDIT');

        if (revAccId) {
          // Credit Revenue (Total Revenue - never double counted)
          await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
            [revJournalId, revAccId, totalRevenue]
          );

          const creditDebitAmount = roundMoney(Math.min(totalCreditSales, totalRevenue));
          const nonCreditRevenue = roundMoney(Math.max(0, totalRevenue - creditDebitAmount));
          const debitByGlAccount = new Map();
          const addGlDebit = (glAccountId, amount) => {
            const amt = roundMoney(amount);
            if (!glAccountId || amt <= 0) return;
            debitByGlAccount.set(Number(glAccountId), roundMoney((debitByGlAccount.get(Number(glAccountId)) || 0) + amt));
          };

          if (creditDebitAmount > 0) {
            const appliedAdvanceDebit = roundMoney(Math.min(totalCreditAdvanceApplied, creditDebitAmount));
            const appliedArDebit = roundMoney(Math.max(0, creditDebitAmount - appliedAdvanceDebit));
            if (appliedAdvanceDebit > 0) {
              const custAdvAccId = await ensureGlAccountByCode(
                connection,
                '2100',
                'Customer Advances',
                'LIABILITY',
                'Current Liabilities',
                'CREDIT'
              );
              addGlDebit(custAdvAccId, appliedAdvanceDebit);
            }
            if (appliedArDebit > 0 && arAccId) {
              addGlDebit(arAccId, appliedArDebit);
            }
          }

          // Route BANK_CARD, SHELL_CARD, QR_PAY net of service_charges to Bank / Clearing GLs
          let appliedNonCashGross = 0;
          let appliedServiceCharges = 0;
          for (const pm of normalizedPaymentModes.rows) {
            if (pm.payment_mode === 'CASH' || pm.amount <= 0) continue;

            const roomLeft = roundMoney(Math.max(0, nonCreditRevenue - appliedNonCashGross));
            if (roomLeft <= 0) break;

            const pmGross = Math.min(pm.amount, roomLeft);
            const ratio = pm.amount > 0 ? (pmGross / pm.amount) : 1;
            const pmCharges = roundMoney(pm.service_charges * ratio);
            const pmNet = roundMoney(Math.max(0, pmGross - pmCharges));

            const settlementGlId = await resolveSettlementGlAccountForPaymentMode(
              connection,
              pm.payment_mode,
              pm.bank_account_id
            );
            if (pmNet > 0) {
              addGlDebit(settlementGlId, pmNet);
            }
            appliedServiceCharges = roundMoney(appliedServiceCharges + pmCharges);
            appliedNonCashGross = roundMoney(appliedNonCashGross + pmGross);

            if (pm.payment_mode !== 'GOVT_SUBSIDY' && pm.bank_account_id && pmNet > 0) {
              await connection.execute(
                `UPDATE accounts SET Balance = Balance + ?, MD = NOW() WHERE ID = ? AND active = 1`,
                [pmNet, pm.bank_account_id]
              );
              await connection.execute(
                `INSERT INTO transactions
               (trip_id, cash_in_hand_id, PaymentMode, ReferenceNo, Purpose, Debit, Credit, AccountID, Date, CD, CB, MD, Active)
               VALUES (NULL, NULL, ?, ?, ?, 0, ?, ?, ?, NOW(), ?, NOW(), 1)`,
                [
                  pm.payment_mode,
                  trimOrNull(pm.reference_no || pm.batch_no || `Entry #${dailyEntryId}`, 100),
                  `${pm.payment_mode} Settlement - Pump ${pumpName || pumpId} (Entry #${dailyEntryId})`,
                  pmNet,
                  pm.bank_account_id,
                  entryDate,
                  cb || 'System'
                ]
              );
            }
          }

          if (appliedServiceCharges > 0) {
            const feeAccId = await ensureGlAccountByCode(
              connection,
              '6020',
              'Bank & Card Service Charges',
              'EXPENSE',
              'Operating Expenses',
              'DEBIT'
            );
            addGlDebit(feeAccId, appliedServiceCharges);
          }

          // Physical Cash = remaining non-credit, non-card/QR revenue routed to 1000 Cash in Hand
          const residualCashDebit = roundMoney(Math.max(0, totalRevenue - creditDebitAmount - appliedNonCashGross));
          if (residualCashDebit > 0 && cashAccId) {
            addGlDebit(cashAccId, residualCashDebit);
          }

          // Guard against 0.01 rounding drift so Total Debits === Total Credits strictly
          let totalDebitSum = 0;
          for (const val of debitByGlAccount.values()) {
            totalDebitSum = roundMoney(totalDebitSum + val);
          }
          const debitDiff = roundMoney(totalRevenue - totalDebitSum);
          if (debitDiff !== 0) {
            const adjustAccountId = (debitByGlAccount.has(Number(cashAccId)) ? Number(cashAccId) : Array.from(debitByGlAccount.keys())[0]) || Number(cashAccId);
            if (adjustAccountId) {
              const adjustedVal = roundMoney(Math.max(0, (debitByGlAccount.get(adjustAccountId) || 0) + debitDiff));
              if (adjustedVal > 0) {
                debitByGlAccount.set(adjustAccountId, adjustedVal);
              }
            }
          }

          for (const [accountId, debitAmount] of debitByGlAccount.entries()) {
            if (debitAmount > 0) {
              await connection.execute(
                `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
                [revJournalId, accountId, debitAmount]
              );
            }
          }
        }
      }

      // 12b. Persist daily_sales_payment_modes rows inside the same transaction
      const pmLinkCol = pmSchema?.linkCol || 'daily_entry_id';
      if (replaceEntryId > 0 && Number.isInteger(replaceEntryId) && replaceEntryId !== dailyEntryId) {
        await connection.execute(
          `UPDATE daily_sales_payment_modes
           SET active = 0, mb = ?, md = NOW()
           WHERE \`${pmLinkCol}\` = ? AND (active = 1 OR active IS NULL)`,
          [mbUserId, replaceEntryId]
        );
      }
      if (normalizedPaymentModes.rows.length > 0) {
        const includeGlJournal = Boolean(pmSchema?.hasGlJournalId);
        const pmEntryDate = normalizeDateFormat(entryDate) || entryDate;
        const paymentModeValues = normalizedPaymentModes.rows.map((pm) => {
          const base = [
            dailyEntryId,
            pumpId,
            pmEntryDate,
            pm.payment_mode,
            pm.customer_id ?? null,
            pm.bank_account_id ?? null,
            pm.amount,
            pm.service_charges,
            pm.net_amount,
            pm.batch_no ?? null,
            pm.tx_count ?? null,
            pm.reference_no ?? null,
            pm.notes ?? null
          ];
          if (includeGlJournal) base.push(revJournalId);
          base.push(pm.cb ?? null, pm.mb ?? null);
          return base;
        });
        const rowPlaceholder = includeGlJournal
          ? '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)'
          : '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)';

        await connection.query(
          `INSERT INTO daily_sales_payment_modes
            (\`${pmLinkCol}\`, pump_id, entry_date, payment_mode, customer_id, bank_account_id,
             amount, service_charges, net_amount, batch_no, tx_count, reference_no, notes,
             ${includeGlJournal ? 'gl_journal_id, ' : ''}cb, mb, cd, md, active)
           VALUES ${paymentModeValues.map(() => rowPlaceholder).join(', ')}`,
          paymentModeValues.flat()
        );
      }

      // 12c. Persist fuel supplier payments / ledger / bank & GL entries inside the same transaction
      if (supplierPaymentsData.items.length > 0) {
        await applySupplierPaymentsForDailyEntry(connection, {
          items: supplierPaymentsData.items,
          supplierStateMap,
          hasDailyEntryIdCol: supplierLedgerSchemaMeta.hasDailyEntryIdCol,
          dailyEntryId,
          cb,
          mb,
          cbUserId,
          mbUserId
        });
      }

    console.log(`[FIFO Summary] Daily Entry ${ dailyEntryId }: Total COGS = ${ totalFifoCogs.toFixed(2) }, Total Revenue = ${ totalRevenue.toFixed(2) } `);

    await connection.commit();

    const unallocatedByFuel = tankSyncResult?.unallocatedByFuel || {};
    const hasUnallocated = Object.keys(unallocatedByFuel).length > 0;

    return res.status(200).json({
      message: 'Daily report submitted successfully',
      daily_entry_id: dailyEntryId,
      payment_modes_count: normalizedPaymentModes.rows.length,
      supplier_payments_count: supplierPaymentsData.items.length,
      fifo_cogs: totalFifoCogs > 0 ? {
        total_cogs: totalFifoCogs,
        total_revenue: totalRevenue,
        by_fuel: fifoResults
      } : undefined,
      warning: hasUnallocated
        ? `Submitted with unallocated sold quantity: ${ Object.entries(unallocatedByFuel).map(([fuel, qty]) => `${fuel} ${Number(qty).toFixed(2)} L`).join(', ') } `
        : undefined,
      unallocated_by_fuel: hasUnallocated ? unallocatedByFuel : undefined
    });
  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }
    if (err?.statusCode === 400) {
      return res.status(400).json({
        message: err.message,
        code: 'VALIDATION_ERROR'
      });
    }
    const errMessage = err?.message || '';
    const isInsufficientTankStock = /Insufficient\s+[a-zA-Z]+\s+tank stock for daily sales\. Remaining unallocated sold quantity:/i.test(errMessage);
    if (isInsufficientTankStock) {
      return res.status(409).json({
        message: errMessage,
        code: 'INSUFFICIENT_TANK_STOCK'
      });
    }

    // Duplicate-key errors can come from tables other than daily_sales_entries.
    // Only report the friendly daily-entry message for the actual pump/date unique key.
    const duplicateSqlMessage = err.sqlMessage || '';
    const isDuplicate = err.code === 'ER_DUP_ENTRY' || (err.sqlState === '23000' && /Duplicate entry/.test(duplicateSqlMessage));
    const isDailyEntryDuplicate = isDuplicate && /unique_daily_entry|daily_sales_entries/i.test(duplicateSqlMessage);
    if (isDailyEntryDuplicate) {
      return res.status(409).json({
        message: 'A daily sales entry for this pump and date already exists. Please edit the existing entry or choose a different date.',
        code: 'DUPLICATE_ENTRY'
      });
    }
    if (isDuplicate) {
      return res.status(409).json({
        message: duplicateSqlMessage || 'A duplicate record conflict occurred while saving daily sales entry.',
        code: 'DUPLICATE_KEY'
      });
    }
    console.error('submitDailyEntry error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) { connection.release(); }
  }

};

/**
 * Get nozzle readings for a specific date from a pump
 * Query params: pump_id, entry_date (can be YYYY-MM-DD, DD/MM/YYYY, or ISO string)
 */
exports.getNozzleReadingsByDate = async (req, res) => {
  let connection;
  try {
    let pumpId = req.query.pump_id ?? req.query.pumpId;
    let entryDate = req.query.entry_date ?? req.query.date; // Can be various formats
    const includeNoEntry = String(req.query.include_no_entry || '').trim() === '1'
      || String(req.query.include_no_entry || '').trim().toLowerCase() === 'true';
    if (!pumpId || !entryDate) {
      return res.status(400).json({ message: 'pump_id and entry_date are required' });
    }

    // Ensure pumpId is an integer
    pumpId = parseInt(pumpId, 10);

    // Normalize date format to YYYY-MM-DD
    entryDate = normalizeDateFormat(entryDate);
    if (!Number.isInteger(pumpId) || pumpId <= 0 || !entryDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(entryDate))) {
      return res.status(400).json({ message: 'Valid pump_id and entry_date are required' });
    }
    console.log('getNozzleReadingsByDate - pumpId:', pumpId, 'entryDate (normalized):', entryDate);

    connection = await db.getConnection();

    // In includeNoEntry mode (Daily Entry Step 2), always treat as NEW entry.
    // This allows multiple entries for the same date and ensures opening values come
    // from latest closing readings, not from an existing same-date entry's opening values.
    let dailyEntries = [];
    if (!includeNoEntry) {
      const [rows] = await connection.execute(
        `SELECT dse.id, dse.cd
         FROM daily_sales_entries dse
         WHERE dse.pump_id = ? AND CAST(dse.entry_date AS DATE) = CAST(? AS DATE) AND dse.Active = 1
         ORDER BY dse.id DESC
         LIMIT 1`,
        [pumpId, entryDate]
      );
      dailyEntries = rows || [];
    }

    if ((!dailyEntries || dailyEntries.length === 0) && !includeNoEntry) {

      return res.status(200).json({ machines: [], dailyEntryId: null, cdDateTime: null });
    }

    // Existing-entry mode: set dailyEntryId. New-entry mode: keep null.
    const dailyEntryId = (!includeNoEntry && dailyEntries && dailyEntries.length > 0) ? dailyEntries[0].id : null;
    const cdDateTime = (!includeNoEntry && dailyEntries && dailyEntries.length > 0) ? dailyEntries[0].cd : null;

    // Get all machines and their nozzles for this pump
    const [pumpsData] = await connection.execute(
      `SELECT
        m.id as machine_id,
          CONCAT('Machine ', m.machine_number) as machine_name,
          m.machine_number,
          n.id as nozzle_id,
          n.nozzle_number,
          n.nozzle_type,
          n.initial_reading_digital,
          n.current_reading_digital,
          n.initial_reading_mechanical,
          n.current_reading_mechanical
       FROM machines m
       INNER JOIN nozzles n ON m.id = n.machine_id
       WHERE m.pump_id = ? AND m.Active = 1 AND n.Active = 1
       ORDER BY m.id, n.id`,
      [pumpId]
    );
    //console.log('getNozzleReadingsByDate pumpsData:', pumpsData);
    if (!pumpsData || pumpsData.length === 0) {

      return res.status(200).json({ machines: [] });
    }

    // Get nozzle readings for this daily entry only if it exists
    let readings = [];
    if (dailyEntryId) {
      const [readingsData] = await connection.execute(
        `SELECT nozzle_id, opening_digital_reading, opening_mechanical_reading,
          closing_digital_reading, closing_mechanical_reading
         FROM nozzle_readings
         WHERE daily_entry_id = ? AND Active = 1`,
        [dailyEntryId]
      );
      readings = readingsData;
    }

    // For a new entry (no daily_sales_entries row for the selected date), load the most recent
    // previous entry's closing readings so they appear as the opening values in Step 2.
    let previousReadings = [];
    if (!dailyEntryId) {
      const [prevEntry] = await connection.execute(
        `SELECT dse.id
         FROM daily_sales_entries dse
         WHERE dse.pump_id = ? AND CAST(dse.entry_date AS DATE) <= CAST(? AS DATE) AND dse.Active = 1
         ORDER BY dse.entry_date DESC, dse.id DESC
         LIMIT 1`,
        [pumpId, entryDate]
      );
      if (prevEntry && prevEntry.length > 0) {
        const prevEntryId = prevEntry[0].id;
        const [prevRows] = await connection.execute(
          `SELECT nozzle_id, closing_digital_reading, closing_mechanical_reading
           FROM nozzle_readings
           WHERE daily_entry_id = ? AND Active = 1`,
          [prevEntryId]
        );
        previousReadings = prevRows || [];
        console.log('getNozzleReadingsByDate: No entry found for date', entryDate, 'Loading from previous entry', prevEntryId);
        console.log('getNozzleReadingsByDate: loaded', previousReadings.length, 'previous readings:', JSON.stringify(previousReadings.slice(0, 3)));
      } else {
        console.log('getNozzleReadingsByDate: No previous entry found before', entryDate);
      }
    }


    // Build hierarchical data structure
    const machinesMap = {};

    pumpsData.forEach(row => {
      if (!machinesMap[row.machine_id]) {
        machinesMap[row.machine_id] = {
          id: row.machine_id,
          name: row.machine_name,
          type: row.nozzle_type || null,
          nozzles: []
        };
      }

      // Find reading for this nozzle from nozzle_readings table (current day entry)
      const reading = readings.find(r => r.nozzle_id === row.nozzle_id);
      // Find previous entry's closing reading (used as opening for new entries)
      const prevReading = previousReadings.find(r => r.nozzle_id === row.nozzle_id);

      machinesMap[row.machine_id].nozzles.push({
        id: row.nozzle_id,
        name: `Nozzle ${row.nozzle_number}`,
        // Opening: from today's entry if exists, else from previous entry's closing, else from nozzle initial
        oldDigital: reading
          ? (reading.opening_digital_reading != null ? Number(reading.opening_digital_reading) : null)
          : prevReading
            ? (prevReading.closing_digital_reading != null ? Number(prevReading.closing_digital_reading) : (row.initial_reading_digital != null ? Number(row.initial_reading_digital) : null))
            : (row.initial_reading_digital != null ? Number(row.initial_reading_digital) : (row.current_reading_digital != null ? Number(row.current_reading_digital) : null)),
        newDigital: reading
          ? (reading.closing_digital_reading != null ? Number(reading.closing_digital_reading) : null)
          : null,
        oldMech: reading
          ? (reading.opening_mechanical_reading != null ? Number(reading.opening_mechanical_reading) : null)
          : prevReading
            ? (prevReading.closing_mechanical_reading != null ? Number(prevReading.closing_mechanical_reading) : (row.initial_reading_mechanical != null ? Number(row.initial_reading_mechanical) : null))
            : (row.initial_reading_mechanical != null ? Number(row.initial_reading_mechanical) : (row.current_reading_mechanical != null ? Number(row.current_reading_mechanical) : null)),
        newMech: reading
          ? (reading.closing_mechanical_reading != null ? Number(reading.closing_mechanical_reading) : null)
          : null,
        tankReturn: 0,
        actualSale: 0,
        isEditing: false
      });
    });

    const machines = Object.values(machinesMap);
    console.log('getNozzleReadingsByDate: returning', machines.length, 'machines for pump', pumpId, 'date', entryDate);
    machines.forEach((m, i) => {
      if (i < 2) console.log('  Machine', i, ':', m.name, 'with', m.nozzles.length, 'nozzles, first nozzle oldDigital:', m.nozzles[0]?.oldDigital);
    });
    return res.status(200).json({
      machines,
      dailyEntryId: dailyEntryId,
      cdDateTime: cdDateTime
    });
  } catch (err) {
    console.error('getNozzleReadingsByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) { connection.release(); }
  }

};

/**
 * Update nozzle readings for a daily entry
 */
exports.updateNozzleReadings = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    const { daily_entry_id, readings } = req.body;
    const CreatedBy = resolveAuditUser(req.body);

    if (!daily_entry_id || !readings || !Array.isArray(readings)) {
      return res.status(400).json({ message: 'daily_entry_id and readings array are required' });
    }

    await connection.beginTransaction();

    const [entryMetaRows] = await connection.execute(
      `SELECT dse.pump_id, DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date, dse.entry_date AS raw_entry_date,
              DATE_FORMAT(pp.CD, '%Y-%m-%d') AS pump_created_date, pp.CD
       FROM daily_sales_entries dse
       INNER JOIN petrol_pumps pp ON pp.id = dse.pump_id
       WHERE dse.id = ?
       LIMIT 1`,
      [daily_entry_id]
    );
    const entryMeta = entryMetaRows && entryMetaRows[0] ? entryMetaRows[0] : null;
    const effectiveEntryDate = req.body?.entry_date || entryMeta?.entry_date || entryMeta?.raw_entry_date;
    if (entryMeta && isEntryDateBeforePumpCreation(effectiveEntryDate, entryMeta)) {
      await connection.rollback();
      return res.status(400).json({
        message: 'Daily sales entry date cannot be earlier than the pump creation date'
      });
    }

    if (await guardDailyEntryEditLock(connection, res, {
      dailyEntryId: daily_entry_id,
      pumpId: entryMeta?.pump_id,
      entryDate: entryMeta?.entry_date || effectiveEntryDate
    })) return;

    // Update each nozzle reading
    for (const reading of readings) {
      const { nozzle_id, opening_digital_reading, closing_digital_reading,
        opening_mechanical_reading, closing_mechanical_reading } = reading;

      const digitalSold = Math.max(0, Number(closing_digital_reading || 0) - Number(opening_digital_reading || 0));
      const mechanicalSold = Math.max(0, Number(closing_mechanical_reading || 0) - Number(opening_mechanical_reading || 0));
      const totalSold = Math.max(digitalSold, mechanicalSold);

      // Check if reading exists
      const [existingReading] = await connection.execute(
        `SELECT id FROM nozzle_readings 
         WHERE daily_entry_id = ? AND nozzle_id = ? AND Active = 1`,
        [daily_entry_id, nozzle_id]
      );

      if (existingReading && existingReading.length > 0) {
        // Update existing reading
        await connection.execute(
          `UPDATE nozzle_readings 
           SET opening_digital_reading = ?,
          closing_digital_reading = ?,
          opening_mechanical_reading = ?,
          closing_mechanical_reading = ?,
          total_sold = ?,
          mb = ?,
          md = NOW()
           WHERE id = ? `,
          [opening_digital_reading, closing_digital_reading,
            opening_mechanical_reading, closing_mechanical_reading,
            totalSold, CreatedBy, existingReading[0].id]
        );
      } else {
        // Insert new reading
        await connection.execute(
          `INSERT INTO nozzle_readings
          (daily_entry_id, nozzle_id, opening_digital_reading, closing_digital_reading,
            opening_mechanical_reading, closing_mechanical_reading, total_sold, cd, md, cb, mb, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), ?, ?, 1)`,
          [daily_entry_id, nozzle_id, opening_digital_reading, closing_digital_reading,
            opening_mechanical_reading, closing_mechanical_reading, totalSold, CreatedBy, CreatedBy]
        );
      }
    }

    // Update the MD (modified date) of the daily sales entry
    await connection.execute(
      `UPDATE daily_sales_entries SET MB = ?, md = NOW() WHERE id = ? `,
      [CreatedBy, daily_entry_id]
    );

    await connection.commit();

    return res.status(200).json({ message: 'Nozzle readings updated successfully' });

  } catch (err) {

    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('updateNozzleReadings error:', err);
    return res.status(500).json({
      message: 'Server Error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {

    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};

// Get expenses by date
exports.getExpensesByDate = async (req, res) => {

  let connection;
  try {

    connection = await db.getConnection();
    //console.log('getExpensesByDate: Start');
    const date = req.query.date || req.body?.date;
    const pumpId = req.query.pump_id || req.query.pumpId || req.body?.pump_id || req.body?.pumpId || 1;

    if (!date) {
      return res.status(400).json({ message: 'Date is required' });
    }

    console.log('getExpensesByDate: Looking for date', date, 'pumpId', pumpId);

    const normalizedDate = normalizeDateFormat(date);

    // First check if a daily sales entry exists for this date
    const [entries] = await connection.execute(
      `SELECT id, CD 
       FROM daily_sales_entries 
       WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 order by id desc
       LIMIT 1`,
      [pumpId, normalizedDate]
    );

    if (entries.length === 0) {
      //console.log('getExpensesByDate: No daily entry found for this date');
      return res.status(200).json({
        dailyEntryId: null,
        cdDateTime: null,
        expenses: []
      });
    }

    const dailyEntryId = entries[0].id;
    const cdDateTime = entries[0].CD;

    console.log('getExpensesByDate: Daily entry found', dailyEntryId, 'CD:', cdDateTime);

    // Get expenses via cash_management mapping for this daily entry
    const [expenses] = await connection.execute(
      `SELECT
        de.id,
          de.expense_category as categoryId,
          COALESCE(ec.name, 'Other') as categoryName,
          de.amount,
          de.description
       FROM daily_expenses de
       INNER JOIN cash_management cm ON cm.id = de.cash_management_id AND cm.Active = 1
       LEFT JOIN expense_categories ec ON de.expense_category = ec.id
       WHERE cm.daily_entry_id = ? AND de.Active = 1
       ORDER BY de.id ASC`,
      [dailyEntryId]
    );

    return res.status(200).json({
      dailyEntryId,
      cdDateTime,
      expenses: (expenses || []).map((expense) => ({
        id: expense.id,
        categoryId: expense.categoryId,
        categoryName: expense.categoryName,
        amount: expense.amount != null ? Number(expense.amount) : 0,
        description: expense.description || ''
      }))
    });
  } catch (err) {
    console.error('getExpensesByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// Update expenses
exports.updateExpenses_old = async (req, res) => {

  let connection;
  try {
    connection = await db.getConnection();
    //console.log('updateExpenses: Start');
    const { daily_entry_id, expenses } = req.body;
    const updatedBy = resolveAuditUser(req.body);

    if (!daily_entry_id) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    if (!Array.isArray(expenses)) {
      return res.status(400).json({ message: 'Expenses must be an array' });
    }


    try {
      await connection.beginTransaction();

      //console.log('updateExpenses: Updating', expenses.length, 'expenses for daily entry', daily_entry_id);

      const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
      if (!cashManagementId) {
        await connection.rollback();
        return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
      }

      // 1. Get old total expenses before update
      const [oldExpenseRows] = await connection.execute(
        `SELECT COALESCE(SUM(amount), 0) AS total 
         FROM daily_expenses 
         WHERE cash_management_id = ? AND Active = 1`,
        [cashManagementId]
      );
      const oldTotalExpenses = Number(oldExpenseRows[0]?.total || 0);

      // Update each expense
      for (const expense of expenses) {
        if (!expense.id) continue;

        await connection.execute(
          `UPDATE daily_expenses 
           SET amount = ?,
          description = ?,
          MB = ?,
          MD = NOW()
           WHERE id = ? AND cash_management_id = ? AND Active = 1`,
          [
            expense.amount || 0,
            expense.description || null,
            updatedBy,
            expense.id,
            cashManagementId
          ]
        );
      }

      // 2. Get new total expenses after update
      const [newExpenseRows] = await connection.execute(
        `SELECT COALESCE(SUM(amount), 0) AS total 
         FROM daily_expenses 
         WHERE cash_management_id = ? AND Active = 1`,
        [cashManagementId]
      );
      const newTotalExpenses = Number(newExpenseRows[0]?.total || 0);
      const expenseDiff = Math.round((newTotalExpenses - oldTotalExpenses) * 100) / 100;

      // 3. GL Adjustment for expense difference
      if (expenseDiff !== 0) {
        const [entryRows] = await connection.execute(
          'SELECT entry_date FROM daily_sales_entries WHERE id = ? LIMIT 1',
          [daily_entry_id]
        );
        const entryDate = entryRows.length > 0 && entryRows[0].entry_date
          ? normalizeDateFormat(entryRows[0].entry_date)
          : new Date().toISOString().substring(0, 10);

        const absDiff = Math.abs(expenseDiff);
        const desc = expenseDiff > 0
          ? 'Daily Expenses Adjustment (Increase)'
          : 'Daily Expenses Adjustment (Decrease)';

        const [adjJournal] = await connection.execute(`
          INSERT INTO gl_journals(entry_date, description, module_source, total_amount, CB)
        VALUES(?, ?, 'EXPENSE_ADJUSTMENT', ?, ?)
        `, [entryDate, desc, absDiff, updatedBy]);
        const adjJournalId = adjJournal.insertId;

        const [expAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '6000' LIMIT 1`);
        const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);

        let expAccId = expAcc.length > 0 ? expAcc[0].id : null;
        if (!expAccId) {
          const [newExp] = await connection.execute(`
            INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('6000', 'Operating Expenses', 'EXPENSE', 'Operating Expenses', 'DEBIT')
          `);
          expAccId = newExp.insertId;
        }

        let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
        if (!cashAccId) {
          const [newCash] = await connection.execute(`
            INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')
          `);
          cashAccId = newCash.insertId;
        }

        if (expAccId && cashAccId) {
          if (expenseDiff > 0) {
            await connection.execute(`
              INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, ?, 0)
          `, [adjJournalId, expAccId, absDiff]);
            await connection.execute(`
              INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, 0, ?)
          `, [adjJournalId, cashAccId, absDiff]);
          } else {
            await connection.execute(`
              INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, ?, 0)
          `, [adjJournalId, cashAccId, absDiff]);
            await connection.execute(`
              INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, 0, ?)
            `, [adjJournalId, expAccId, absDiff]);
          }
        }

        await connection.execute(
          `UPDATE cash_management 
           SET total_cash_outflow = total_cash_outflow + ?,
          final_cash_in_hand = final_cash_in_hand - ?,
          MB = ?,
          MD = NOW()
           WHERE id = ? `,
          [expenseDiff, expenseDiff, updatedBy, cashManagementId]
        );
      }

      await connection.commit();

      //console.log('updateExpenses: Successfully updated expenses');
      return res.status(200).json({ message: 'Expenses updated successfully' });

    } catch (err) {
      await connection.rollback();
      throw err;
    }

  } catch (err) {
    console.error('updateExpenses error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    releaseConnectionSafely(connection);
  }
};
exports.updateExpenses = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    const { daily_entry_id, expenses } = req.body;
    const updatedBy = resolveAuditUser(req.body);

    if (!daily_entry_id) {
      //  Let finally handle release
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    if (!Array.isArray(expenses)) {
      //  Let finally handle release
      return res.status(400).json({ message: 'Expenses must be an array' });
    }

    await connection.beginTransaction();

    const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
    if (!cashManagementId) {
      //  Rollback and let finally handle release
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
    }

    if (await guardDailyEntryEditLock(connection, res, { dailyEntryId: daily_entry_id })) return;

    // 1. Get old total expenses before update
    const [oldExpenseRows] = await connection.execute(
      `SELECT COALESCE(SUM(amount), 0) AS total 
       FROM daily_expenses 
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const oldTotalExpenses = Number(oldExpenseRows[0]?.total || 0);

    // Update each expense
    for (const expense of expenses) {
      if (!expense.id) continue;

      await connection.execute(
        `UPDATE daily_expenses 
         SET amount = ?,
          description = ?,
          MB = ?,
          MD = NOW()
         WHERE id = ? AND cash_management_id = ? AND Active = 1`,
        [
          expense.amount || 0,
          expense.description || null,
          updatedBy,
          expense.id,
          cashManagementId
        ]
      );
    }

    // 2. Get new total expenses after update
    const [newExpenseRows] = await connection.execute(
      `SELECT COALESCE(SUM(amount), 0) AS total 
       FROM daily_expenses 
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const newTotalExpenses = Number(newExpenseRows[0]?.total || 0);
    const expenseDiff = Math.round((newTotalExpenses - oldTotalExpenses) * 100) / 100;

    // 3. GL Adjustment for expense difference
    if (expenseDiff !== 0) {
      const [entryRows] = await connection.execute(
        'SELECT entry_date FROM daily_sales_entries WHERE id = ? LIMIT 1',
        [daily_entry_id]
      );
      const entryDate = entryRows.length > 0 && entryRows[0].entry_date
        ? normalizeDateFormat(entryRows[0].entry_date)
        : new Date().toISOString().substring(0, 10);

      const absDiff = Math.abs(expenseDiff);
      const desc = expenseDiff > 0
        ? 'Daily Expenses Adjustment (Increase)'
        : 'Daily Expenses Adjustment (Decrease)';

      const [adjJournal] = await connection.execute(`
        INSERT INTO gl_journals(entry_date, description, module_source, total_amount, CB)
        VALUES(?, ?, 'EXPENSE_ADJUSTMENT', ?, ?)
      `, [entryDate, desc, absDiff, updatedBy]);
      const adjJournalId = adjJournal.insertId;

      const [expAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '6000' LIMIT 1`);
      const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);

      let expAccId = expAcc.length > 0 ? expAcc[0].id : null;
      if (!expAccId) {
        const [newExp] = await connection.execute(`
          INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('6000', 'Operating Expenses', 'EXPENSE', 'Operating Expenses', 'DEBIT')
          `);
        expAccId = newExp.insertId;
      }

      let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
      if (!cashAccId) {
        const [newCash] = await connection.execute(`
          INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')
          `);
        cashAccId = newCash.insertId;
      }

      if (expAccId && cashAccId) {
        if (expenseDiff > 0) {
          // Expense increased: Debit Expense (6000), Credit Cash (1000)
          await connection.execute(`
            INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, ?, 0)
          `, [adjJournalId, expAccId, absDiff]);
          await connection.execute(`
            INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, 0, ?)
          `, [adjJournalId, cashAccId, absDiff]);
        } else {
          // Expense decreased: Debit Cash (1000), Credit Expense (6000)
          await connection.execute(`
            INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, ?, 0)
          `, [adjJournalId, cashAccId, absDiff]);
          await connection.execute(`
            INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, 0, ?)
          `, [adjJournalId, expAccId, absDiff]);
        }
      }

      // Keep cash_management totals aligned
      await connection.execute(
        `UPDATE cash_management 
         SET total_cash_outflow = total_cash_outflow + ?,
          final_cash_in_hand = final_cash_in_hand - ?,
          MB = ?,
          MD = NOW()
         WHERE id = ? `,
        [expenseDiff, expenseDiff, updatedBy, cashManagementId]
      );
    }

    // Commit - NO manual release here
    await connection.commit();

    return res.status(200).json({ message: 'Expenses updated successfully' });

  } catch (err) {
    //  Rollback if transaction was started
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('updateExpenses error:', err);
    return res.status(500).json({
      message: 'Server Error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {
    // Single release point
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};
// Get expense categories
exports.getExpenseCategories = async (req, res) => {

  let connection;
  try {
    connection = await db.getConnection();
    //console.log('getExpenseCategories: Start');

    const includeAll = String(req.query.includeAll || '').toLowerCase();
    const shouldIncludeAll = includeAll === '1' || includeAll === 'true' || includeAll === 'yes';

    if (shouldIncludeAll) {
      const [allActiveCategories] = await connection.execute(
        `SELECT id, name, expense_type, created_at
         FROM expense_categories
         WHERE Active = 1
         ORDER BY name ASC`
      );

      return res.status(200).json(allActiveCategories);
    }

    // First try to get BUSINESS type categories
    const [categories] = await connection.execute(
      `SELECT id, name 
       FROM expense_categories 
       WHERE Active = 1 
       ORDER BY name ASC`
    );

    //console.log('getExpenseCategories: Found', categories.length, 'BUSINESS categories');

    // If no categories found, try to get all active categories as fallback
    if (categories.length === 0) {
      console.log('getExpenseCategories: No BUSINESS categories found, trying all active categories...');
      const [allCategories] = await connection.execute(
        `SELECT id, name 
         FROM expense_categories 
         WHERE Active = 1
         ORDER BY name ASC`
      );
      //console.log('getExpenseCategories: Found', allCategories.length, 'total active categories');

      return res.status(200).json({
        categories: allCategories.map(cat => ({
          id: cat.id,
          name: cat.name
        }))
      });
    }

    return res.status(200).json({
      categories: categories.map(cat => ({
        id: cat.id,
        name: cat.name
      }))
    });

  } catch (err) {
    console.error('getExpenseCategories error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    releaseConnectionSafely(connection);
  }
};

exports.saveExpenses = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    const { daily_entry_id, existing_expenses, new_expenses } = req.body;
    const createdBy = resolveAuditUser(req.body);

    if (!daily_entry_id) {

      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    await connection.beginTransaction();

    const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
    if (!cashManagementId) {
      // ✅ Rollback and let finally handle release
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
    }

    if (await guardDailyEntryEditLock(connection, res, { dailyEntryId: daily_entry_id })) return;

    // Helper to resolve GL account ID for an expense category (supports optional gl_account_id, Owner Drawings -> 3100, fallback -> 6000)
    const ensureGlAccount = async (code, name, type, group, normalBalance) => {
      const [rows] = await connection.execute(
        `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
        [code]
      );
      if (rows.length > 0) return Number(rows[0].id);
      const [inserted] = await connection.execute(
        `INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES(?, ?, ?, ?, ?)`,
        [code, name, type, group, normalBalance]
      );
      return Number(inserted.insertId);
    };

    const loadExpensesByCategory = async () => {
      try {
        const [rows] = await connection.execute(
          `SELECT de.expense_category AS category_id,
          COALESCE(ec.name, '') AS category_name,
            ec.gl_account_id,
            COALESCE(SUM(de.amount), 0) AS total
           FROM daily_expenses de
           LEFT JOIN expense_categories ec ON ec.id = de.expense_category
           WHERE de.cash_management_id = ? AND de.Active = 1
           GROUP BY de.expense_category, ec.name, ec.gl_account_id`,
          [cashManagementId]
        );
        return rows || [];
      } catch (colErr) {
        // Fallback if expense_categories.gl_account_id column does not exist
        const [rows] = await connection.execute(
          `SELECT de.expense_category AS category_id,
          COALESCE(ec.name, '') AS category_name,
            NULL AS gl_account_id,
              COALESCE(SUM(de.amount), 0) AS total
           FROM daily_expenses de
           LEFT JOIN expense_categories ec ON ec.id = de.expense_category
           WHERE de.cash_management_id = ? AND de.Active = 1
           GROUP BY de.expense_category, ec.name`,
          [cashManagementId]
        );
        return rows || [];
      }
    };

    // 1. Snapshot old expenses before update
    const oldCategoryRows = await loadExpensesByCategory();
    const oldTotalExpenses = oldCategoryRows.reduce((sum, r) => sum + Number(r.total || 0), 0);

    // Update existing expenses
    if (Array.isArray(existing_expenses) && existing_expenses.length > 0) {
      for (const expense of existing_expenses) {
        if (!expense.id) continue;
        const amt = Number(expense.amount || 0);
        if (amt < 0) {
          await connection.rollback();
          return res.status(400).json({ message: 'Expense amount cannot be negative' });
        }

        await connection.execute(
          `UPDATE daily_expenses 
           SET amount = ?,
          description = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
          [
            amt,
            expense.description || null,
            createdBy,
            expense.id,
            cashManagementId
          ]
        );
      }
    }

    // Create new expenses
    if (Array.isArray(new_expenses) && new_expenses.length > 0) {
      for (const expense of new_expenses) {
        const amt = Number(expense.amount || 0);
        if (!expense.categoryId || amt <= 0) continue;

        await connection.execute(
          `INSERT INTO daily_expenses
          (cash_management_id, expense_category, amount, description, cd, md, CB, MB, Active)
        VALUES(?, ?, ?, ?, NOW(), NOW(), ?, ?, 1)`,
          [
            cashManagementId,
            expense.categoryId,
            amt,
            expense.description || null,
            createdBy,
            createdBy
          ]
        );
      }
    }

    // 2. Snapshot new expenses after changes
    const newCategoryRows = await loadExpensesByCategory();
    const newTotalExpenses = newCategoryRows.reduce((sum, r) => sum + Number(r.total || 0), 0);
    const expenseDiff = Math.round((newTotalExpenses - oldTotalExpenses) * 100) / 100;

    // 3. Balanced double-entry GL Adjustment per GL account (prevents duplicates on unchanged re-saves)
    const expAccId = await ensureGlAccount('6000', 'Operating Expenses', 'EXPENSE', 'Operating Expenses', 'DEBIT');
    const cashAccId = await ensureGlAccount('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
    let drawAccId = null;

    const resolveExpenseAccountId = async (row) => {
      if (row.gl_account_id && Number(row.gl_account_id) > 0) {
        return Number(row.gl_account_id);
      }
      const catName = String(row.category_name || '').toLowerCase();
      if (catName.includes('drawing') || catName.includes('owner')) {
        if (!drawAccId) {
          drawAccId = await ensureGlAccount('3100', 'Owner Drawings', 'EQUITY', 'Owner Equity', 'DEBIT');
        }
        return drawAccId;
      }
      return expAccId;
    };

    const deltaByAccount = new Map();
    for (const row of oldCategoryRows) {
      const accId = await resolveExpenseAccountId(row);
      deltaByAccount.set(accId, (deltaByAccount.get(accId) || 0) - Number(row.total || 0));
    }
    for (const row of newCategoryRows) {
      const accId = await resolveExpenseAccountId(row);
      deltaByAccount.set(accId, (deltaByAccount.get(accId) || 0) + Number(row.total || 0));
    }

    const journalLines = [];
    for (const [accId, rawDelta] of deltaByAccount.entries()) {
      const delta = Math.round(rawDelta * 100) / 100;
      if (delta > 0) {
        journalLines.push({ accountId: accId, debit: delta, credit: 0 });
      } else if (delta < 0) {
        journalLines.push({ accountId: accId, debit: 0, credit: Math.abs(delta) });
      }
    }

    if (expenseDiff > 0) {
      journalLines.push({ accountId: cashAccId, debit: 0, credit: expenseDiff });
    } else if (expenseDiff < 0) {
      journalLines.push({ accountId: cashAccId, debit: Math.abs(expenseDiff), credit: 0 });
    }

    if (journalLines.length > 0) {
      const totalDebit = Math.round(journalLines.reduce((s, l) => s + l.debit, 0) * 100) / 100;
      const totalCredit = Math.round(journalLines.reduce((s, l) => s + l.credit, 0) * 100) / 100;
      if (Math.abs(totalDebit - totalCredit) > 0.01) {
        throw new Error(`Unbalanced GL expense adjustment(debit = ${ totalDebit }, credit = ${ totalCredit })`);
      }

      const [entryRows] = await connection.execute(
        'SELECT entry_date FROM daily_sales_entries WHERE id = ? LIMIT 1',
        [daily_entry_id]
      );
      const entryDate = entryRows.length > 0 && entryRows[0].entry_date
        ? normalizeDateFormat(entryRows[0].entry_date)
        : new Date().toISOString().substring(0, 10);

      const desc = expenseDiff > 0
        ? `Daily Expenses Adjustment(Increase) - Entry #${ daily_entry_id } `
        : expenseDiff < 0
          ? `Daily Expenses Adjustment(Decrease) - Entry #${ daily_entry_id } `
          : `Daily Expenses Reclassification - Entry #${ daily_entry_id } `;

      const [adjJournal] = await connection.execute(
        `INSERT INTO gl_journals(entry_date, description, module_source, total_amount, CB)
        VALUES(?, ?, 'EXPENSE_ADJUSTMENT', ?, ?)`,
        [entryDate, desc, totalDebit, createdBy]
      );
      const adjJournalId = adjJournal.insertId;

      for (const line of journalLines) {
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit)
        VALUES(?, ?, ?, ?)`,
          [adjJournalId, line.accountId, line.debit, line.credit]
        );
      }
    }

    if (expenseDiff !== 0) {
      // Also update cash_management totals to keep operational tables aligned
      await connection.execute(
        `UPDATE cash_management 
         SET total_cash_outflow = total_cash_outflow + ?,
          final_cash_in_hand = final_cash_in_hand - ?,
          MB = ?,
          MD = NOW()
         WHERE id = ? `,
        [expenseDiff, expenseDiff, createdBy, cashManagementId]
      );
    }

    // ✅ Commit - NO manual release here
    await connection.commit();

    return res.status(200).json({ message: 'Expenses saved successfully' });

  } catch (err) {
    // ✅ Rollback if transaction was started
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('saveExpenses error:', err);
    return res.status(500).json({
      message: 'Server Error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {
    // ✅ Single release point
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};
// Save expenses (update existing + create new)
/* exports.saveExpenses_old = async (req, res) => {
 
  let connection;
  try {
    connection = await db.getConnection();
    //console.log('saveExpenses: Start');
    const { daily_entry_id, existing_expenses, new_expenses } = req.body;
    const createdBy = resolveAuditUser(req.body);
 
    if (!daily_entry_id) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }
 
 
 
    try {
      await connection.beginTransaction();
 
      //console.log('saveExpenses: Updating', existing_expenses?.length || 0, 'existing expenses');
      //console.log('saveExpenses: Creating', new_expenses?.length || 0, 'new expenses');
 
      const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
      if (!cashManagementId) {
        await connection.rollback();
        return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
      }
 
      // Update existing expenses
      if (Array.isArray(existing_expenses) && existing_expenses.length > 0) {
        for (const expense of existing_expenses) {
          if (!expense.id) continue;
 
          await connection.execute(
            `UPDATE daily_expenses 
             SET amount = ?,
          description = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
            [
              expense.amount || 0,
              expense.description || null,
              createdBy,
              expense.id,
              cashManagementId
            ]
          );
        }
      }
 
      // Create new expenses
      if (Array.isArray(new_expenses) && new_expenses.length > 0) {
        for (const expense of new_expenses) {
          if (!expense.categoryId || expense.amount <= 0) continue;
 
          await connection.execute(
            `INSERT INTO daily_expenses
          (cash_management_id, expense_category, amount, description, cd, md, CB, MB, Active)
        VALUES(?, ?, ?, ?, NOW(), NOW(), ?, ?, 1)`,
            [
              cashManagementId,
              expense.categoryId,
              expense.amount || 0,
              expense.description || null,
              createdBy,
              createdBy
            ]
          );
        }
      }
 
      await connection.commit();
      connection.release();
 
      //console.log('saveExpenses: Successfully saved all expenses');
      return res.status(200).json({ message: 'Expenses saved successfully' });
 
    } catch (err) {
      await connection.rollback();
      connection.release();
      throw err;
    }
 
  } catch (err) {
    console.error('saveExpenses error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
}; */

// Get staff advances by date
exports.getStaffAdvancesByDate = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const date = req.query.date || req.body?.date;
    const pumpId = req.query.pump_id || req.query.pumpId || req.body?.pump_id || req.body?.pumpId || 1;

    if (!date) {
      return res.status(400).json({ message: 'Date is required' });
    }

    const normalizedDate = normalizeDateFormat(date);

    const [entries] = await connection.execute(
      `SELECT id, CD
       FROM daily_sales_entries
       WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 order by id desc
       LIMIT 1`,
      [pumpId, normalizedDate]
    );

    if (entries.length === 0) {
      return res.status(200).json({
        dailyEntryId: null,
        cdDateTime: null,
        staffAdvances: []
      });
    }

    const dailyEntryId = entries[0].id;
    const cdDateTime = entries[0].CD;

    const [staffAdvances] = await connection.execute(
      `SELECT
        sas.id,
          sas.staff_id AS staffId,
            COALESCE(st.name, 'N/A') AS staffName,
              CASE WHEN COALESCE(sas.credit, 0) > 0 THEN 'credit' ELSE 'debit' END AS type,
                CASE WHEN COALESCE(sas.credit, 0) > 0 THEN COALESCE(sas.credit, 0) ELSE COALESCE(sas.debit, 0) END AS amount,
                  sas.reason
       FROM staff_advance_salary sas
       INNER JOIN cash_management cm ON cm.id = sas.cash_management_id AND cm.Active = 1
       LEFT JOIN staff st ON st.id = sas.staff_id
       WHERE cm.daily_entry_id = ?
          AND sas.Active = 1
       ORDER BY sas.id ASC`,
      [dailyEntryId]
    );

    return res.status(200).json({
      dailyEntryId,
      cdDateTime,
      staffAdvances: (staffAdvances || []).map((row) => ({
        id: row.id,
        staffId: row.staffId,
        staffName: row.staffName || 'N/A',
        type: row.type === 'credit' ? 'credit' : 'debit',
        amount: row.amount != null ? Number(row.amount) : 0,
        reason: row.reason || ''
      }))
    });
  } catch (err) {
    console.error('getStaffAdvancesByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// Save staff advances (update existing + create new)
/* exports.saveStaffAdvances_old = async (req, res) => {
 
  let connection;
  try {
 
    connection = await db.getConnection();
    const { daily_entry_id, existing_advances, new_advances } = req.body;
    const createdBy = resolveAuditUser(req.body);
 
    if (!daily_entry_id) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }
 
 
 
    try {
      await connection.beginTransaction();
 
      const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
      if (!cashManagementId) {
        await connection.rollback();
        return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
      }
 
      let pumpId = Number(req.body.pump_id || 0) || 0;
      if (!pumpId) {
        const [entryRows] = await connection.execute(
          `SELECT pump_id FROM daily_sales_entries WHERE id = ? LIMIT 1`,
          [daily_entry_id]
        );
        pumpId = entryRows && entryRows[0] ? Number(entryRows[0].pump_id || 0) || 0 : 0;
      }
 
      if (Array.isArray(existing_advances) && existing_advances.length > 0) {
        for (const advance of existing_advances) {
          if (!advance.id) continue;
          const amount = Number(advance.amount || 0) || 0;
          const type = String(advance.type || '').toLowerCase() === 'credit' ? 'credit' : 'debit';
 
          await connection.execute(
            `UPDATE staff_advance_salary
             SET credit = ?,
          debit = ?,
          reason = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
            [
              type === 'credit' ? amount : 0,
              type === 'debit' ? amount : 0,
              (advance.reason || '').toString().trim().substring(0, 200) || null,
              createdBy,
              advance.id,
              cashManagementId
            ]
          );
        }
      }
 
      if (Array.isArray(new_advances) && new_advances.length > 0) {
        for (const advance of new_advances) {
          const staffId = Number(advance.staffId || advance.staff_id || 0) || 0;
          const amount = Number(advance.amount || 0) || 0;
          const type = String(advance.type || '').toLowerCase() === 'credit' ? 'credit' : 'debit';
          if (!staffId || amount <= 0) continue;
 
          await connection.execute(
            `INSERT INTO staff_advance_salary
          (staff_id, pump_id, cash_management_id, credit, debit, reason, CB, MB, cd, md, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
            [
              staffId,
              pumpId,
              cashManagementId,
              type === 'credit' ? amount : 0,
              type === 'debit' ? amount : 0,
              (advance.reason || '').toString().trim().substring(0, 200) || null,
              createdBy,
              createdBy
            ]
          );
        }
      }
 
      await connection.commit();
      connection.release();
 
      return res.status(200).json({ message: 'Staff advances saved successfully' });
    } catch (err) {
      await connection.rollback();
      connection.release();
      throw err;
    }
  } catch (err) {
    console.error('saveStaffAdvances error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  }
}; */

exports.saveStaffAdvances = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    const { daily_entry_id, existing_advances, new_advances } = req.body;
    const createdBy = resolveAuditUser(req.body);

    if (!daily_entry_id) {
      // ✅ Let finally handle release
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    await connection.beginTransaction();

    const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
    if (!cashManagementId) {
      // ✅ Rollback and let finally handle release
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
    }

    const [entryRows] = await connection.execute(
      `SELECT pump_id, entry_date, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_ymd FROM daily_sales_entries WHERE id = ? LIMIT 1`,
      [daily_entry_id]
    );
    let pumpId = Number(req.body.pump_id || 0) || (entryRows && entryRows[0] ? Number(entryRows[0].pump_id || 0) || 0 : 0);
    const entryDate = entryRows && entryRows[0] && entryRows[0].entry_date
      ? normalizeDateFormat(entryRows[0].entry_date)
      : new Date().toISOString().substring(0, 10);

    if (await guardDailyEntryEditLock(connection, res, {
      dailyEntryId: daily_entry_id,
      pumpId: (entryRows && entryRows[0] ? entryRows[0].pump_id : null) || pumpId,
      entryDate: (entryRows && entryRows[0] ? entryRows[0].entry_date_ymd : null) || entryDate
    })) return;

    // 1. Snapshot old staff advances totals before update
    const [oldAdvRows] = await connection.execute(
      `SELECT COALESCE(SUM(debit), 0) AS total_debit,
          COALESCE(SUM(credit), 0) AS total_credit
       FROM staff_advance_salary
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const oldNetAdvance = Number(oldAdvRows[0]?.total_debit || 0) - Number(oldAdvRows[0]?.total_credit || 0);

    // Update existing advances
    if (Array.isArray(existing_advances) && existing_advances.length > 0) {
      for (const advance of existing_advances) {
        if (!advance.id) continue;
        const amount = Number(advance.amount || 0);
        if (Number.isNaN(amount) || amount < 0) {
          await connection.rollback();
          return res.status(400).json({ message: 'Staff advance amount cannot be negative' });
        }
        const type = String(advance.type || '').toLowerCase() === 'credit' ? 'credit' : 'debit';

        await connection.execute(
          `UPDATE staff_advance_salary
           SET credit = ?,
          debit = ?,
          reason = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
          [
            type === 'credit' ? amount : 0,
            type === 'debit' ? amount : 0,
            (advance.reason || '').toString().trim().substring(0, 200) || 'Advance Salary',
            createdBy,
            advance.id,
            cashManagementId
          ]
        );
      }
    }

    // Create new advances
    if (Array.isArray(new_advances) && new_advances.length > 0) {
      for (const advance of new_advances) {
        const staffId = Number(advance.staffId || advance.staff_id || 0) || 0;
        const amount = Number(advance.amount || 0);
        if (Number.isNaN(amount) || amount < 0) {
          await connection.rollback();
          return res.status(400).json({ message: 'Staff advance amount cannot be negative' });
        }
        const type = String(advance.type || '').toLowerCase() === 'credit' ? 'credit' : 'debit';
        if (!staffId || amount <= 0) continue;

        await connection.execute(
          `INSERT INTO staff_advance_salary
          (staff_id, pump_id, cash_management_id, credit, debit, reason, CB, MB, cd, md, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [
            staffId,
            pumpId,
            cashManagementId,
            type === 'credit' ? amount : 0,
            type === 'debit' ? amount : 0,
            (advance.reason || '').toString().trim().substring(0, 200) || 'Advance Salary',
            createdBy,
            createdBy
          ]
        );
      }
    }

    // 2. Snapshot new staff advances totals after changes
    const [newAdvRows] = await connection.execute(
      `SELECT COALESCE(SUM(debit), 0) AS total_debit,
          COALESCE(SUM(credit), 0) AS total_credit
       FROM staff_advance_salary
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const newNetAdvance = Number(newAdvRows[0]?.total_debit || 0) - Number(newAdvRows[0]?.total_credit || 0);
    const netDiff = Math.round((newNetAdvance - oldNetAdvance) * 100) / 100;

    // 3. Balanced double-entry GL Adjustment & cash_management sync (prevents duplicates on unchanged re-saves)
    if (netDiff !== 0) {
      const absDiff = Math.abs(netDiff);
      const desc = netDiff > 0
        ? `Staff Advance Adjustment(Increase) - Entry #${ daily_entry_id } `
        : `Staff Advance Adjustment(Decrease) - Entry #${ daily_entry_id } `;

      const [adjJournal] = await connection.execute(
        `INSERT INTO gl_journals(entry_date, description, module_source, total_amount, CB)
        VALUES(?, ?, 'STAFF_ADVANCE_ADJUSTMENT', ?, ?)`,
        [entryDate, desc, absDiff, createdBy]
      );
      const adjJournalId = adjJournal.insertId;

      const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);
      const [advAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1300' LIMIT 1`);

      let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
      if (!cashAccId) {
        const [newCash] = await connection.execute(
          `INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')`
        );
        cashAccId = newCash.insertId;
      }

      let advAccId = advAcc.length > 0 ? advAcc[0].id : null;
      if (!advAccId) {
        const [newAdv] = await connection.execute(
          `INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('1300', 'Staff Advances', 'ASSET', 'Current Assets', 'DEBIT')`
        );
        advAccId = newAdv.insertId;
      }

      if (netDiff > 0) {
        // Net advance increased: Debit Staff Advances (1300), Credit Cash in Hand (1000)
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, ?, 0)`,
          [adjJournalId, advAccId, absDiff]
        );
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, 0, ?)`,
          [adjJournalId, cashAccId, absDiff]
        );
      } else {
        // Net advance decreased (or repayment increased): Debit Cash in Hand (1000), Credit Staff Advances (1300)
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, ?, 0)`,
          [adjJournalId, cashAccId, absDiff]
        );
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, 0, ?)`,
          [adjJournalId, advAccId, absDiff]
        );
      }

      // Keep cash_management totals aligned
      await connection.execute(
        `UPDATE cash_management
         SET total_cash_outflow = total_cash_outflow + ?,
          final_cash_in_hand = final_cash_in_hand - ?,
          MB = ?,
          MD = NOW()
         WHERE id = ? `,
        [netDiff, netDiff, createdBy, cashManagementId]
      );
    }

    // ✅ Commit - NO manual release here
    await connection.commit();

    return res.status(200).json({ message: 'Staff advances saved successfully' });

  } catch (err) {
    // ✅ Rollback if transaction was started
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('saveStaffAdvances error:', err);
    return res.status(500).json({
      message: 'Server Error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {
    // ✅ Single release point
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};
// Get pump advances by date
exports.getPumpAdvancesByDate = async (req, res) => {

  let connection;
  try {
    connection = await db.getConnection();
    const { date } = req.query;
    const pumpId = req.body.pumpId || 1;

    if (!date) {
      return res.status(400).json({ message: 'Date is required' });
    }

    const normalizedDate = normalizeDateFormat(date);

    const [entries] = await connection.execute(
      `SELECT id, CD
       FROM daily_sales_entries
       WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 order by id desc
       LIMIT 1`,
      [pumpId, normalizedDate]
    );

    if (entries.length === 0) {
      return res.status(200).json({
        dailyEntryId: null,
        cdDateTime: null,
        pumpAdvances: []
      });
    }

    const dailyEntryId = entries[0].id;
    const cdDateTime = entries[0].CD;

    const [pumpAdvances] = await connection.execute(
      `SELECT
        pa.id,
          pa.pump_id AS pumpId,
            COALESCE(p.name, 'N/A') AS pumpName,
              pa.amount,
              pa.reference_name AS referenceName,
                pa.purpose
       FROM pump_advance pa
       INNER JOIN cash_management cm ON cm.id = pa.cash_management_id AND cm.Active = 1
       LEFT JOIN petrol_pumps p ON p.id = pa.pump_id
       WHERE cm.daily_entry_id = ?
          AND pa.Active = 1
       ORDER BY pa.id ASC`,
      [dailyEntryId]
    );

    return res.status(200).json({
      dailyEntryId,
      cdDateTime,
      pumpAdvances: (pumpAdvances || []).map((row) => ({
        id: row.id,
        pumpId: row.pumpId,
        pumpName: row.pumpName || 'N/A',
        amount: row.amount != null ? Number(row.amount) : 0,
        referenceName: row.referenceName || '',
        purpose: row.purpose || ''
      }))
    });
  } catch (err) {
    console.error('getPumpAdvancesByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// Save pump advances (update existing + create new)
/* exports.savePumpAdvances = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const { daily_entry_id, existing_advances, new_advances } = req.body;
    const createdBy = resolveAuditUser(req.body);
 
    if (!daily_entry_id) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }
 
 
 
    try {
      await connection.beginTransaction();
 
      const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
      if (!cashManagementId) {
        await connection.rollback();
        return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
      }
 
      if (Array.isArray(existing_advances) && existing_advances.length > 0) {
        for (const advance of existing_advances) {
          if (!advance.id) continue;
 
          await connection.execute(
            `UPDATE pump_advance
             SET amount = ?,
          reference_name = ?,
          purpose = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
            [
              Number(advance.amount || 0) || 0,
              (advance.referenceName || advance.reference_name || '').toString().trim() || null,
              (advance.purpose || '').toString().trim() || null,
              createdBy,
              advance.id,
              cashManagementId
            ]
          );
        }
      }
 
      if (Array.isArray(new_advances) && new_advances.length > 0) {
        for (const advance of new_advances) {
          const advancePumpId = Number(advance.pumpId || advance.pump_id || 0) || 0;
          const amount = Number(advance.amount || 0) || 0;
          if (!advancePumpId || amount <= 0) continue;
 
          await connection.execute(
            `INSERT INTO pump_advance
          (cash_management_id, amount, pump_id, reference_name, purpose, CB, MB, CD, MD, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
            [
              cashManagementId,
              amount,
              advancePumpId,
              (advance.referenceName || advance.reference_name || '').toString().trim() || null,
              (advance.purpose || '').toString().trim() || null,
              createdBy,
              createdBy
            ]
          );
        }
      }
 
      await connection.commit();
      connection.release();
 
      return res.status(200).json({ message: 'Pump advances saved successfully' });
    } catch (err) {
      await connection.rollback();
      connection.release();
      throw err;
    }
  } catch (err) {
    console.error('savePumpAdvances error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
}; */

exports.savePumpAdvances = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    const { daily_entry_id, existing_advances, new_advances } = req.body;
    const createdBy = resolveAuditUser(req.body);

    if (!daily_entry_id) {
      //  Let finally handle release
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    await connection.beginTransaction();

    const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
    if (!cashManagementId) {
      //  Rollback and let finally handle release
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management not found for the provided daily entry ID' });
    }

    if (await guardDailyEntryEditLock(connection, res, { dailyEntryId: daily_entry_id })) return;

    // Update existing advances
    if (Array.isArray(existing_advances) && existing_advances.length > 0) {
      for (const advance of existing_advances) {
        if (!advance.id) continue;

        await connection.execute(
          `UPDATE pump_advance
           SET amount = ?,
          reference_name = ?,
          purpose = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
          [
            Number(advance.amount || 0) || 0,
            (advance.referenceName || advance.reference_name || '').toString().trim() || null,
            (advance.purpose || '').toString().trim() || null,
            createdBy,
            advance.id,
            cashManagementId
          ]
        );
      }
    }

    // Create new advances
    if (Array.isArray(new_advances) && new_advances.length > 0) {
      for (const advance of new_advances) {
        const advancePumpId = Number(advance.pumpId || advance.pump_id || 0) || 0;
        const amount = Number(advance.amount || 0) || 0;
        if (!advancePumpId || amount <= 0) continue;

        await connection.execute(
          `INSERT INTO pump_advance
          (cash_management_id, amount, pump_id, reference_name, purpose, CB, MB, CD, MD, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)`,
          [
            cashManagementId,
            amount,
            advancePumpId,
            (advance.referenceName || advance.reference_name || '').toString().trim() || null,
            (advance.purpose || '').toString().trim() || null,
            createdBy,
            createdBy
          ]
        );
      }
    }

    //  Commit - NO manual release here
    await connection.commit();

    return res.status(200).json({ message: 'Pump advances saved successfully' });

  } catch (err) {
    //  Rollback if transaction was started
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('savePumpAdvances error:', err);
    return res.status(500).json({
      message: 'Server Error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {
    // Single release point
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};

// Get credit sales by date
exports.getCreditSalesByDate = async (req, res) => {

  let connection;
  try {

    connection = await db.getConnection();
    //console.log('getCreditSalesByDate: Start');
    const { pump_id, date } = req.query;

    if (!pump_id || !date) {
      return res.status(400).json({ message: 'Pump ID and date are required' });
    }

    const formattedDate = normalizeDateFormat(date);
    //console.log('getCreditSalesByDate: pump_id:', pump_id, 'date:', formattedDate);

    // First check if daily sales entry exists for this date
    const [dailyEntryRows] = await connection.execute(
      `SELECT id, CD as cdDateTime 
       FROM daily_sales_entries 
       WHERE pump_id = ? AND entry_date = ? AND Active = 1 
       ORDER BY id DESC
       LIMIT 1`,
      [pump_id, formattedDate]
    );

    if (dailyEntryRows.length === 0) {
      //console.log('getCreditSalesByDate: No daily entry found');
      return res.status(200).json({
        dailyEntryId: null,
        cdDateTime: null,
        creditSales: []
      });
    }

    const dailyEntryId = dailyEntryRows[0].id;
    const cdDateTime = dailyEntryRows[0].cdDateTime;

    //console.log('getCreditSalesByDate: Found daily entry ID:', dailyEntryId, 'CD:', cdDateTime);

    // Get credit sales for this daily entry with customer, vehicle, and fuel type names
    const [creditSalesRows] = await connection.execute(
      `
        SELECT
        cs.id,
          cs.fuel_station_customer_id as customerId,
          cs.ws_customer_id as ws_customer_id,
          COALESCE(
            fsc.customer_name,
            wc.name,
            pp.name,
            'Unknown'
          ) as customerName,
          cs.customer_vehicle_id as customerVehicleId,
          fscv.vehicle_number as vehicleNumber,
          COALESCE(ft.id, cs.fuel_type) as fuelTypeId,
          cs.quantity_liters as quantity,
          cs.price_type as priceType,
          cs.rate_per_liter as ratePerLiter,
          cs.total_amount as totalAmount,
          cs.notes,
          cs.coupon_no,
          DATE_FORMAT(cs.slip_date, '%Y-%m-%d') as slip_date,
          cs.vehicle_no,
          cs.mileage,
          CASE 
            WHEN cs.fuel_station_customer_id IS NOT NULL THEN 'Local'
            WHEN cs.ws_customer_id IS NOT NULL THEN 'Wholesale'
            ELSE 'Unknown'
        END as customerType,
          COALESCE(ft.name, cs.fuel_type) as fuelTypeName
    FROM credit_sales cs
    LEFT JOIN fuel_station_customer fsc 
        ON cs.fuel_station_customer_id = fsc.customer_id 
        AND fsc.Active = 1

    LEFT JOIN customers wc 
        ON cs.ws_customer_id = wc.id 
        AND wc.active = 1

    LEFT JOIN petrol_pumps pp 
        ON cs.ws_customer_id = pp.id 
        AND pp.Active = 1

    LEFT JOIN fuel_station_customer_vehicles fscv 
        ON cs.customer_vehicle_id = fscv.vehicle_id 
        AND fscv.Active = 1

    LEFT JOIN fuel_types ft 
        ON CAST(cs.fuel_type AS UNSIGNED) = ft.id 
        OR LOWER(ft.name) = LOWER(cs.fuel_type)
    
    WHERE cs.daily_entry_id = ?
          AND cs.Active = 1
    ORDER BY cs.id
    `,
      [dailyEntryId]
    );
    /* 
    await db.execute(
      `SELECT
        cs.id,
          cs.fuel_station_customer_id as customerId,
          cs.ws_customer_id as ws_customer_id,
          COALESCE(fsc.customer_name, wc.name) as customerName,
          cs.customer_vehicle_id as customerVehicleId,
          fscv.vehicle_number as vehicleNumber,
          COALESCE(ft.id, cs.fuel_type) as fuelTypeId,
          cs.quantity_liters as quantity,
          cs.price_type as priceType,
          cs.rate_per_liter as ratePerLiter,
          cs.total_amount as totalAmount,
          cs.notes,
          cs.coupon_no,
          DATE_FORMAT(cs.slip_date, '%Y-%m-%d') as slip_date,
          cs.vehicle_no,
          cs.mileage,
          CASE WHEN cs.ws_customer_id IS NOT NULL THEN 'Supplier' ELSE 'Local' END as customerType,
            COALESCE(ft.name, cs.fuel_type) as fuelTypeName
       FROM credit_sales cs 
       LEFT JOIN fuel_station_customer fsc ON cs.fuel_station_customer_id = fsc.customer_id
       LEFT JOIN customers wc ON cs.ws_customer_id = wc.id
       LEFT JOIN fuele_station_customer_vehicles fscv ON cs.customer_vehicle_id = fscv.vehicle_id
       LEFT JOIN fuel_types ft ON CAST(cs.fuel_type AS UNSIGNED) = ft.id OR LOWER(ft.name) = LOWER(cs.fuel_type)
       WHERE cs.daily_entry_id = ? AND cs.Active = 1
       ORDER BY cs.id`,
      [dailyEntryId]
    ); */

    //console.log('getCreditSalesByDate: Found', creditSalesRows.length, 'credit sales');

    return res.status(200).json({
      dailyEntryId: dailyEntryId,
      cdDateTime: cdDateTime,
      creditSales: creditSalesRows
    });

  } catch (err) {
    console.error('getCreditSalesByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

async function buildCreditSaleFuelTypeMap(connection, salesLists) {
  const numericIds = new Set();
  for (const list of salesLists) {
    if (!Array.isArray(list)) continue;
    for (const sale of list) {
      const raw = sale?.fuelType ?? sale?.fuel_type ?? sale?.fuelTypeId;
      if (raw != null && /^\d+$/.test(String(raw).trim())) {
        numericIds.add(Number(String(raw).trim()));
      }
    }
  }
  const map = new Map();
  if (numericIds.size === 0) return map;
  const ids = Array.from(numericIds);
  const placeholders = ids.map(() => '?').join(', ');
  const [rows] = await connection.execute(
    `SELECT id, name FROM fuel_types WHERE id IN(${ placeholders })`,
    ids
  );
  for (const row of rows || []) {
    map.set(Number(row.id), row.name);
  }
  return map;
}

function resolveCreditSaleFuelTypeFromMap(sale, fuelTypeNameById) {
  const rawFuel = sale?.fuelType ?? sale?.fuel_type ?? sale?.fuelTypeId;
  const trimmed = rawFuel != null ? String(rawFuel).trim() : '';
  const mappedName = (/^\d+$/.test(trimmed) && fuelTypeNameById.has(Number(trimmed)))
    ? fuelTypeNameById.get(Number(trimmed))
    : rawFuel;
  return normalizeCreditSaleFuelType(mappedName);
}

// Save credit sales (update existing + create new)
exports.saveCreditSales_old = async (req, res) => {

  let connection;
  try {
    connection = await db.getConnection();
    //console.log('saveCreditSales: Start');
    const { daily_entry_id, existing_sales, new_sales } = req.body;
    const createdBy = resolveAuditUser(req.body);

    //console.log('saveCreditSales: Received new_sales:', JSON.stringify(new_sales, null, 2));

    if (!daily_entry_id) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    try {
      await connection.beginTransaction();

      console.log('saveCreditSales: Updating', existing_sales?.length || 0, 'existing sales');
      console.log('saveCreditSales: Creating', new_sales?.length || 0, 'new sales');

      const fuelTypeNameById = await buildCreditSaleFuelTypeMap(connection, [existing_sales, new_sales]);

      // Update existing credit sales
      if (Array.isArray(existing_sales) && existing_sales.length > 0) {
        for (const sale of existing_sales) {
          if (!sale.id) continue;

          const fuelStationCustomerId = sale.customerId || null;
          const wsCustomerId = sale.ws_customer_id || null;
          const customerVehicleId = fuelStationCustomerId ? (sale.customerVehicleId || null) : null;

          await connection.execute(
            `UPDATE credit_sales 
             SET fuel_station_customer_id = ?,
          ws_customer_id = ?,
          customer_vehicle_id = ?,
          fuel_type = ?,
          quantity_liters = ?,
          rate_per_liter = ?,
          total_amount = ?,
          price_type = ?,
          notes = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND daily_entry_id = ? AND Active = 1`,
            [
              fuelStationCustomerId,
              wsCustomerId,
              customerVehicleId,
              resolveCreditSaleFuelTypeFromMap(sale, fuelTypeNameById),
              roundQuantity4(sale.quantity ?? sale.quantity_liters),
              sale.ratePerLiter || 0,
              sale.totalAmount || 0,
              sale.priceType || 'Regular',
              sale.notes || null,
              createdBy,
              sale.id,
              daily_entry_id
            ]
          );
        }
      }

      // Create new credit sales
      if (Array.isArray(new_sales) && new_sales.length > 0) {
        for (const sale of new_sales) {
          const fuelStationCustomerId = sale.customerId || null;
          const wsCustomerId = sale.ws_customer_id || null;
          if ((!fuelStationCustomerId && !wsCustomerId) || !(sale.fuelType ?? sale.fuel_type ?? sale.fuelTypeId) || sale.quantity <= 0) continue;

          const customerVehicleId = fuelStationCustomerId ? (sale.customerVehicleId || null) : null;

          await connection.execute(
            `INSERT INTO credit_sales
          (daily_entry_id, fuel_station_customer_id, ws_customer_id, customer_vehicle_id, fuel_type, quantity_liters, rate_per_liter,
            total_amount, price_type, specific_price, notes, payment_status, paid_amount,
            remaining_amount, cd, md, CB, MB, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0, ?, NOW(), NOW(), ?, ?, 1)`,
            [
              daily_entry_id,
              fuelStationCustomerId,
              wsCustomerId,
              customerVehicleId,
              resolveCreditSaleFuelTypeFromMap(sale, fuelTypeNameById),
              roundQuantity4(sale.quantity ?? sale.quantity_liters),
              sale.ratePerLiter || 0,
              sale.totalAmount || 0,
              sale.priceType || 'Regular',
              sale.priceType === 'Standard' ? (sale.ratePerLiter || 0) : null,
              sale.notes || null,
              sale.totalAmount || 0,
              createdBy,
              createdBy
            ]
          );
        }
      }

      await connection.commit();

      //console.log('saveCreditSales: Successfully saved all credit sales');
      return res.status(200).json({ message: 'Credit sales saved successfully' });

    } catch (err) {
      await connection.rollback();
      throw err;
    }

  } catch (err) {
    console.error('saveCreditSales error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    releaseConnectionSafely(connection);
  }
};

exports.saveCreditSales = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    const { daily_entry_id, existing_sales, new_sales } = req.body;
    const createdBy = resolveAuditUser(req.body);

    if (!daily_entry_id) {
      //  Let finally handle release
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    await connection.beginTransaction();

    if (await guardDailyEntryEditLock(connection, res, { dailyEntryId: daily_entry_id })) return;

    console.log('saveCreditSales: Updating', existing_sales?.length || 0, 'existing sales');
    console.log('saveCreditSales: Creating', new_sales?.length || 0, 'new sales');

    const fuelTypeNameById = await buildCreditSaleFuelTypeMap(connection, [existing_sales, new_sales]);

    // Update existing credit sales
    if (Array.isArray(existing_sales) && existing_sales.length > 0) {
      for (const sale of existing_sales) {
        if (!sale.id) continue;

        const fuelStationCustomerId = sale.customerId || null;
        const wsCustomerId = sale.ws_customer_id || null;
        const customerVehicleId = fuelStationCustomerId ? (sale.customerVehicleId || null) : null;

        const couponNo = (sale.coupon_no != null && String(sale.coupon_no).trim() !== '') ? String(sale.coupon_no).trim() : null;
        const slipDate = (sale.slip_date != null && String(sale.slip_date).trim() !== '') ? normalizeDateFormat(sale.slip_date) : null;
        const vehicleNo = (sale.vehicle_no != null && String(sale.vehicle_no).trim() !== '') ? String(sale.vehicle_no).trim() : null;
        const mileage = (sale.mileage != null && sale.mileage !== '' && Number.isFinite(Number(sale.mileage))) ? parseInt(sale.mileage, 10) : null;

        await connection.execute(
          `UPDATE credit_sales 
           SET fuel_station_customer_id = ?,
          ws_customer_id = ?,
          customer_vehicle_id = ?,
          fuel_type = ?,
          quantity_liters = ?,
          rate_per_liter = ?,
          total_amount = ?,
          price_type = ?,
          notes = ?,
          coupon_no = ?,
          slip_date = ?,
          vehicle_no = ?,
          mileage = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND daily_entry_id = ? AND Active = 1`,
          [
            fuelStationCustomerId,
            wsCustomerId,
            customerVehicleId,
            resolveCreditSaleFuelTypeFromMap(sale, fuelTypeNameById),
            roundQuantity4(sale.quantity ?? sale.quantity_liters),
            sale.ratePerLiter || 0,
            sale.totalAmount || 0,
            sale.priceType || 'Regular',
            sale.notes || null,
            couponNo,
            slipDate,
            vehicleNo,
            mileage,
            createdBy,
            sale.id,
            daily_entry_id
          ]
        );
      }
    }

    // Create new credit sales
    if (Array.isArray(new_sales) && new_sales.length > 0) {
      for (const sale of new_sales) {
        const fuelStationCustomerId = sale.customerId || null;
        const wsCustomerId = sale.ws_customer_id || null;
        if ((!fuelStationCustomerId && !wsCustomerId) || !(sale.fuelType ?? sale.fuel_type ?? sale.fuelTypeId) || sale.quantity <= 0) continue;

        const customerVehicleId = fuelStationCustomerId ? (sale.customerVehicleId || null) : null;

        const couponNo = (sale.coupon_no != null && String(sale.coupon_no).trim() !== '') ? String(sale.coupon_no).trim() : null;
        const slipDate = (sale.slip_date != null && String(sale.slip_date).trim() !== '') ? normalizeDateFormat(sale.slip_date) : null;
        const vehicleNo = (sale.vehicle_no != null && String(sale.vehicle_no).trim() !== '') ? String(sale.vehicle_no).trim() : null;
        const mileage = (sale.mileage != null && sale.mileage !== '' && Number.isFinite(Number(sale.mileage))) ? parseInt(sale.mileage, 10) : null;

        await connection.execute(
          `INSERT INTO credit_sales
          (daily_entry_id, fuel_station_customer_id, ws_customer_id, customer_vehicle_id, fuel_type, quantity_liters, rate_per_liter,
            total_amount, price_type, specific_price, notes, coupon_no, slip_date, vehicle_no, mileage, payment_status, paid_amount,
            remaining_amount, cd, md, CB, MB, Active)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0, ?, NOW(), NOW(), ?, ?, 1)`,
          [
            daily_entry_id,
            fuelStationCustomerId,
            wsCustomerId,
            customerVehicleId,
            resolveCreditSaleFuelTypeFromMap(sale, fuelTypeNameById),
            roundQuantity4(sale.quantity ?? sale.quantity_liters),
            sale.ratePerLiter || 0,
            sale.totalAmount || 0,
            sale.priceType || 'Regular',
            sale.priceType === 'Standard' ? (sale.ratePerLiter || 0) : null,
            sale.notes || null,
            couponNo,
            slipDate,
            vehicleNo,
            mileage,
            sale.totalAmount || 0,
            createdBy,
            createdBy
          ]
        );
      }
    }

    //  Commit - NO manual release here
    await connection.commit();

    return res.status(200).json({ message: 'Credit sales saved successfully' });

  } catch (err) {
    //  Rollback if transaction was started
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('saveCreditSales error:', err);
    return res.status(500).json({
      message: 'Server Error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {
    //  Single release point
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};

// Get Other Income from cash_management table
exports.getOtherIncomeByDate = async (req, res) => {
  let connection;
  try {

    connection = await db.getConnection();
    //console.log('getOtherIncomeByDate: Start');
    const { date } = req.query;
    const pumpId = req.body.pumpId || 1;

    if (!date) {
      return res.status(400).json({ message: 'Date is required' });
    }

    console.log('getOtherIncomeByDate: Looking for date', date, 'pumpId', pumpId);

    const normalizedDate = normalizeDateFormat(date);

    // First check if a daily sales entry exists for this date
    const [entries] = await connection.execute(
      `SELECT id, CD 
         FROM daily_sales_entries 
         WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 order by id desc
         LIMIT 1`,
      [pumpId, normalizedDate]
    );

    if (entries.length === 0) {
      console.log('getOtherIncomeByDate: No daily entry found for this date');
      return res.status(200).json({
        dailyEntryId: null,
        cdDateTime: null,
        cashManagement: []
      });
    }

    const dailyEntryId = entries[0].id;
    const cdDateTime = entries[0].CD;

    //console.log('getOtherIncomeByDate: Daily entry found', dailyEntryId, 'CD:', cdDateTime);

    // Get other_income and other_income_description from cash_management for this daily entry
    const [cashMgmtRows] = await connection.execute(
      `SELECT
        id,
          other_income,
          other_income_description
         FROM cash_management
         WHERE daily_entry_id = ? AND Active = 1
         LIMIT 1`,
      [dailyEntryId]
    );

    const cashManagement = (cashMgmtRows || []).map((row) => ({
      id: row.id,
      other_income: row.other_income != null ? Number(row.other_income) : 0,
      other_income_description: row.other_income_description || ''
    }));

    return res.status(200).json({
      dailyEntryId,
      cdDateTime,
      cashManagement: cashManagement
    });

  } catch (err) {
    console.error('getOtherIncomeByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// Update Other Income in cash_management table
exports.updateCashManagementOtherIncome = async (req, res) => {
  let connection;
  try {
    connection = await db.getConnection();
    const dailyEntryId = req.body.daily_entry_id || req.body.dailyEntryId;
    const rawOtherIncome = req.body.other_income ?? req.body.otherIncome ?? 0;
    const otherIncomeDescription = (req.body.other_income_description ?? req.body.otherIncomeDescription ?? '').toString().trim();
    const createdBy = resolveAuditUser(req.body);

    if (!dailyEntryId) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    const newOtherIncome = Number(rawOtherIncome);
    if (Number.isNaN(newOtherIncome) || newOtherIncome < 0) {
      return res.status(400).json({ message: 'Other income amount cannot be negative' });
    }

    await connection.beginTransaction();

    const [cmRows] = await connection.execute(
      `SELECT cm.id, cm.other_income, cm.total_cash_in_hand, cm.total_cash_outflow, cm.final_cash_in_hand,
          dse.entry_date, DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date_ymd, dse.pump_id
       FROM cash_management cm
       INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id
       WHERE cm.daily_entry_id = ? AND cm.Active = 1
       ORDER BY cm.id DESC
       LIMIT 1`,
      [dailyEntryId]
    );

    if (!cmRows || cmRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management record not found for this daily entry' });
    }

    const cm = cmRows[0];
    if (await guardDailyEntryEditLock(connection, res, {
      dailyEntryId,
      pumpId: cm.pump_id,
      entryDate: cm.entry_date_ymd || cm.entry_date
    })) return;

    const cashManagementId = cm.id;
    const oldOtherIncome = Number(cm.other_income || 0);
    const oldTotalCashInHand = Number(cm.total_cash_in_hand || 0);
    const oldFinalCashInHand = Number(cm.final_cash_in_hand || 0);
    const netDelta = Math.round((newOtherIncome - oldOtherIncome) * 100) / 100;
    const newTotalCashInHand = Math.round((oldTotalCashInHand + netDelta) * 100) / 100;
    const newFinalCashInHand = Math.round((oldFinalCashInHand + netDelta) * 100) / 100;

    await connection.execute(
      `UPDATE cash_management 
         SET other_income = ?,
          other_income_description = ?,
          total_cash_in_hand = ?,
          final_cash_in_hand = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND Active = 1`,
      [
        newOtherIncome,
        otherIncomeDescription,
        newTotalCashInHand,
        newFinalCashInHand,
        createdBy,
        cashManagementId
      ]
    );

    // Balanced double-entry GL Adjustment when other_income changes (prevents duplicates on unchanged re-saves)
    if (netDelta !== 0) {
      const entryDate = cm.entry_date
        ? normalizeDateFormat(cm.entry_date)
        : new Date().toISOString().substring(0, 10);
      const absDiff = Math.abs(netDelta);
      const desc = netDelta > 0
        ? `Other Income Adjustment(Increase) - Entry #${ dailyEntryId } `
        : `Other Income Adjustment(Decrease) - Entry #${ dailyEntryId } `;

      const [adjJournal] = await connection.execute(
        `INSERT INTO gl_journals(entry_date, description, module_source, total_amount, CB)
        VALUES(?, ?, 'OTHER_INCOME_ADJUSTMENT', ?, ?)`,
        [entryDate, desc, absDiff, createdBy]
      );
      const adjJournalId = adjJournal.insertId;

      const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);
      const [otherIncAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '4100' LIMIT 1`);

      let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
      if (!cashAccId) {
        const [newCash] = await connection.execute(
          `INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')`
        );
        cashAccId = newCash.insertId;
      }

      let otherIncAccId = otherIncAcc.length > 0 ? otherIncAcc[0].id : null;
      if (!otherIncAccId) {
        const [newInc] = await connection.execute(
          `INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('4100', 'Other Income', 'REVENUE', 'Other Income', 'CREDIT')`
        );
        otherIncAccId = newInc.insertId;
      }

      if (netDelta > 0) {
        // Other income increased: Debit Cash in Hand (1000), Credit Other Income (4100)
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, ?, 0)`,
          [adjJournalId, cashAccId, absDiff]
        );
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, 0, ?)`,
          [adjJournalId, otherIncAccId, absDiff]
        );
      } else {
        // Other income decreased: Debit Other Income (4100), Credit Cash in Hand (1000)
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, ?, 0)`,
          [adjJournalId, otherIncAccId, absDiff]
        );
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, 0, ?)`,
          [adjJournalId, cashAccId, absDiff]
        );
      }
    }

    await connection.commit();

    return res.status(200).json({
      message: 'Other income updated successfully',
      new_total_cash_in_hand: newTotalCashInHand,
      new_final_cash_in_hand: newFinalCashInHand
    });

  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }
    console.error('updateCashManagementOtherIncome error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) { connection.release(); }
  }
};

// Get bank transfers for the selected pump date from cash_outflow_bank
exports.getBankTransfersByDate = async (req, res) => {

  let connection;
  try {

    connection = await db.getConnection();
    //console.log('getBankTransfersByDate: Start');
    const date = req.query.date || req.body?.date;
    const pumpId = req.query.pump_id || req.query.pumpId || req.body?.pump_id || req.body?.pumpId || 1;

    if (!date) {
      return res.status(400).json({ message: 'Date is required' });
    }

    const normalizedDate = normalizeDateFormat(date);
    const [entries] = await connection.execute(
      `SELECT id, CD
         FROM daily_sales_entries
         WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 order by id desc
         LIMIT 1`,
      [pumpId, normalizedDate]
    );

    if (entries.length === 0) {
      console.log('getBankTransfersByDate: No daily entry found for this date');
      return res.status(200).json({
        dailyEntryId: null,
        cdDateTime: null,
        bankTransfers: []
      });
    }

    const dailyEntryId = entries[0].id;
    const cdDateTime = entries[0].CD;

    const [cmRows] = await connection.execute(
      `SELECT id
         FROM cash_management
         WHERE daily_entry_id = ? AND Active = 1
         ORDER BY id DESC
         LIMIT 1`,
      [dailyEntryId]
    );

    if (!cmRows || cmRows.length === 0) {
      console.log('getBankTransfersByDate: No cash management record found');
      return res.status(200).json({
        dailyEntryId,
        cdDateTime,
        bankTransfers: []
      });
    }

    const cashManagementId = Number(cmRows[0].id);
    const [bankRows] = await connection.execute(
      `SELECT id,
          amount,
          bank_name AS bankName,
            account_title AS accountTitle,
              account_number AS accountNumber,
                transaction_type AS transactionType,
                  transaction_ref AS transactionReference,
                    reason
         FROM cash_outflow_bank
         WHERE cash_management_id = ? AND Active = 1
         ORDER BY id ASC`,
      [cashManagementId]
    );

    const bankTransfers = (bankRows || []).map((row) => ({
      id: Number(row.id) || null,
      amount: Number(row.amount) || 0,
      bankName: row.bankName || '',
      accountTitle: row.accountTitle || '',
      accountNumber: row.accountNumber || '',
      transactionType: row.transactionType || 'Cash Deposit',
      transactionReference: row.transactionReference || '',
      reason: row.reason || ''
    }));

    return res.status(200).json({
      dailyEntryId,
      cdDateTime,
      bankTransfers
    });
  } catch (err) {
    console.error('getBankTransfersByDate error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) { connection.release(); }
  }
};

/* exports.saveBankTransfers = async (req, res) => {
  let connection;
  try {
 
    connection = await db.getConnection();
    console.log('saveBankTransfers: Start');
    const {
      daily_entry_id,
      existing_transfers,
      new_transfers,
      removed_transfer_ids,
      current_user
    } = req.body;
 
    if (!daily_entry_id) {
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }
 
    const currentUser = current_user || 'System';
 
    await connection.beginTransaction();
 
    // Get the cash_management ID for this daily entry
    const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
    if (!cashManagementId) {
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management record not found for this daily entry' });
    }
 
    // 1. Get old total bank transfers before any changes
    const [oldTotalRows] = await connection.execute(
      `SELECT IFNULL(SUM(amount), 0) as total
       FROM cash_outflow_bank
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const oldBankTotal = Number(oldTotalRows[0]?.total) || 0;
 
    // 2. Process existing transfers (UPDATE)
    if (Array.isArray(existing_transfers) && existing_transfers.length > 0) {
      for (const transfer of existing_transfers) {
        if (!transfer.id) continue;
 
        const selectedAccountId = transfer.accountId != null && transfer.accountId !== ''
          ? Number(transfer.accountId)
          : null;
 
        let bankNameForUpdate = (transfer.bankName || '').trim();
        let accountTitleForUpdate = (transfer.accountTitle || '').trim();
        let accountNumberForUpdate = (transfer.accountNumber || '').trim();
 
        if (selectedAccountId && Number.isFinite(selectedAccountId)) {
          const [[accountRow]] = await connection.execute(
            `SELECT a.AccountTitle, a.AccountNo, b.Name AS BankName
             FROM accounts a
             LEFT JOIN bank b ON b.ID = a.BankID
             WHERE a.ID = ?
          LIMIT 1`,
            [selectedAccountId]
          );
          if (accountRow) {
            bankNameForUpdate = String(accountRow.BankName || bankNameForUpdate).trim() || bankNameForUpdate;
            accountTitleForUpdate = String(accountRow.AccountTitle || accountTitleForUpdate).trim() || accountTitleForUpdate;
            accountNumberForUpdate = String(accountRow.AccountNo || accountNumberForUpdate).trim() || accountNumberForUpdate;
          }
        }
 
        await connection.execute(
          `UPDATE cash_outflow_bank
           SET amount = ?,
          bank_name = ?,
          account_title = ?,
          account_number = ?,
          transaction_type = ?,
          transaction_ref = ?,
          reason = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
          [
            Number(transfer.amount) || 0,
            bankNameForUpdate || 'N/A',
            accountTitleForUpdate || null,
            accountNumberForUpdate || null,
            (transfer.transactionType || 'Cash Deposit').trim(),
            (transfer.transactionReference || '').trim() || null,
            (transfer.reason || '').trim() || null,
            currentUser,
            transfer.id,
            cashManagementId
          ]
        );
      }
    }
 
    // 3. Process new transfers (INSERT)
    if (Array.isArray(new_transfers) && new_transfers.length > 0) {
      for (const transfer of new_transfers) {
        const selectedAccountId = transfer.accountId != null && transfer.accountId !== ''
          ? Number(transfer.accountId)
          : null;
 
        let bankNameForInsert = (transfer.bankName || '').trim();
        let accountTitleForInsert = (transfer.accountTitle || '').trim();
        let accountNumberForInsert = (transfer.accountNumber || '').trim();
 
        if (selectedAccountId && Number.isFinite(selectedAccountId)) {
          const [[accountRow]] = await connection.execute(
            `SELECT a.AccountTitle, a.AccountNo, b.Name AS BankName
             FROM accounts a
             LEFT JOIN bank b ON b.ID = a.BankID
             WHERE a.ID = ?
          LIMIT 1`,
            [selectedAccountId]
          );
          if (accountRow) {
            bankNameForInsert = String(accountRow.BankName || bankNameForInsert).trim() || bankNameForInsert;
            accountTitleForInsert = String(accountRow.AccountTitle || accountTitleForInsert).trim() || accountTitleForInsert;
            accountNumberForInsert = String(accountRow.AccountNo || accountNumberForInsert).trim() || accountNumberForInsert;
          }
        }
 
        await connection.execute(
          `INSERT INTO cash_outflow_bank
          (cash_management_id, amount, bank_name, account_title, account_number,
            transaction_type, transaction_ref, reason, Active, CB, CD, MB, MD)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), ?, NOW())`,
          [
            cashManagementId,
            Number(transfer.amount) || 0,
            bankNameForInsert || 'N/A',
            accountTitleForInsert || null,
            accountNumberForInsert || null,
            (transfer.transactionType || 'Cash Deposit').trim(),
            (transfer.transactionReference || '').trim() || null,
            (transfer.reason || '').trim() || null,
            currentUser,
            currentUser
          ]
        );
      }
    }
 
    // 4. Process removed transfers (soft delete)
    if (Array.isArray(removed_transfer_ids) && removed_transfer_ids.length > 0) {
      const placeholders = removed_transfer_ids.map(() => '?').join(',');
      await connection.execute(
        `UPDATE cash_outflow_bank
         SET Active = 0, MD = NOW(), MB = ?
          WHERE id IN(${ placeholders }) AND cash_management_id = ? `,
        [currentUser, ...removed_transfer_ids, cashManagementId]
      );
    }
 
    // 5. Get new total bank transfers after changes
    const [newTotalRows] = await connection.execute(
      `SELECT IFNULL(SUM(amount), 0) as total
       FROM cash_outflow_bank
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const newBankTotal = Number(newTotalRows[0]?.total) || 0;
    const bankNetChange = newBankTotal - oldBankTotal;
 
 
    // 6. Get current cash management values
    const [cashMgmtRows] = await connection.execute(
      `SELECT total_cash_in_hand, total_cash_outflow
   FROM cash_management
   WHERE id = ? FOR UPDATE`,
      [cashManagementId]
    );
 
    if (!cashMgmtRows || cashMgmtRows.length === 0) {
      throw new Error('Cash management record vanished');
    }
 
    const oldTotalCashOutflow = Number(cashMgmtRows[0].total_cash_outflow) || 0;
    const totalCashInHand = Number(cashMgmtRows[0].total_cash_in_hand) || 0;
 
    // Calculate new values
    const newTotalCashOutflow = oldTotalCashOutflow + bankNetChange;
    const newFinalCashInHand = totalCashInHand - newTotalCashOutflow;
 
    // Update with absolute values (no sequential dependency)
    await connection.execute(
      `UPDATE cash_management
   SET total_cash_outflow = ?,
          final_cash_in_hand = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? `,
      [newTotalCashOutflow, newFinalCashInHand, currentUser, cashManagementId]
    );
 
    await connection.commit();
    connection.release();
 
    console.log('saveBankTransfers: Success');
    return res.status(200).json({ message: 'Bank transfers saved successfully' });
 
  } catch (error) {
    console.error('saveBankTransfers: Error', error);
    if (connection) {
      await connection.rollback();
      connection.release();
    }
    return res.status(500).json({ message: 'Internal server error', error: error.message });
  } finally {
    if (connection) { connection.release(); }
  }
}; */
exports.saveBankTransfers = async (req, res) => {
  let connection;

  try {
    connection = await db.getConnection();
    console.log('saveBankTransfers: Start');
    const {
      daily_entry_id,
      existing_transfers,
      new_transfers,
      removed_transfer_ids,
      current_user
    } = req.body;

    if (!daily_entry_id) {
      // ✅ Let finally handle release
      return res.status(400).json({ message: 'Daily entry ID is required' });
    }

    const currentUser = current_user || 'System';

    await connection.beginTransaction();

    // Get the cash_management ID for this daily entry
    const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
    if (!cashManagementId) {
      // ✅ Rollback and let finally handle release
      await connection.rollback();
      return res.status(404).json({ message: 'Cash management record not found for this daily entry' });
    }

    // Get entry_date for GL & transaction postings
    const [entryRows] = await connection.execute(
      `SELECT pump_id, entry_date, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_ymd FROM daily_sales_entries WHERE id = ? LIMIT 1`,
      [daily_entry_id]
    );
    const entryDate = entryRows && entryRows[0] && entryRows[0].entry_date
      ? normalizeDateFormat(entryRows[0].entry_date)
      : new Date().toISOString().substring(0, 10);

    if (await guardDailyEntryEditLock(connection, res, {
      dailyEntryId: daily_entry_id,
      pumpId: entryRows && entryRows[0] ? entryRows[0].pump_id : null,
      entryDate: (entryRows && entryRows[0] ? entryRows[0].entry_date_ymd : null) || entryDate
    })) return;

    // Helper to resolve accounts.ID from a cash_outflow_bank row
    const resolveAccountIdForRow = async (row) => {
      const accNo = String(row.account_number || '').trim();
      const accTitle = String(row.account_title || '').trim();
      if (accNo) {
        const [accRows] = await connection.execute(
          `SELECT ID FROM accounts WHERE AccountNo = ? LIMIT 1`,
          [accNo]
        );
        if (accRows.length > 0) return Number(accRows[0].ID);
      }
      if (accTitle) {
        const [accRows] = await connection.execute(
          `SELECT ID FROM accounts WHERE AccountTitle = ? LIMIT 1`,
          [accTitle]
        );
        if (accRows.length > 0) return Number(accRows[0].ID);
      }
      return null;
    };

    // 1. Snapshot old bank transfers (total + per-account) before any changes
    const [oldBankRows] = await connection.execute(
      `SELECT id, amount, account_number, account_title, bank_name
       FROM cash_outflow_bank
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const oldBankTotal = (oldBankRows || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const oldAmountByAccount = new Map();
    for (const row of oldBankRows || []) {
      const accId = await resolveAccountIdForRow(row);
      if (accId) {
        oldAmountByAccount.set(accId, (oldAmountByAccount.get(accId) || 0) + (Number(row.amount) || 0));
      }
    }

    // 2. Process existing transfers (UPDATE)
    if (Array.isArray(existing_transfers) && existing_transfers.length > 0) {
      for (const transfer of existing_transfers) {
        if (!transfer.id) continue;
        const amount = Number(transfer.amount || 0);
        if (Number.isNaN(amount) || amount < 0) {
          await connection.rollback();
          return res.status(400).json({ message: 'Bank transfer amount cannot be negative' });
        }

        const selectedAccountId = transfer.accountId != null && transfer.accountId !== ''
          ? Number(transfer.accountId)
          : null;

        let bankNameForUpdate = (transfer.bankName || '').trim();
        let accountTitleForUpdate = (transfer.accountTitle || '').trim();
        let accountNumberForUpdate = (transfer.accountNumber || '').trim();

        if (selectedAccountId && Number.isFinite(selectedAccountId)) {
          const [[accountRow]] = await connection.execute(
            `SELECT a.AccountTitle, a.AccountNo, b.Name AS BankName
             FROM accounts a
             LEFT JOIN bank b ON b.ID = a.BankID
             WHERE a.ID = ?
          LIMIT 1`,
            [selectedAccountId]
          );
          if (accountRow) {
            bankNameForUpdate = String(accountRow.BankName || bankNameForUpdate).trim() || bankNameForUpdate;
            accountTitleForUpdate = String(accountRow.AccountTitle || accountTitleForUpdate).trim() || accountTitleForUpdate;
            accountNumberForUpdate = String(accountRow.AccountNo || accountNumberForUpdate).trim() || accountNumberForUpdate;
          }
        }

        await connection.execute(
          `UPDATE cash_outflow_bank
           SET amount = ?,
          bank_name = ?,
          account_title = ?,
          account_number = ?,
          transaction_type = ?,
          transaction_ref = ?,
          reason = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? AND cash_management_id = ? AND Active = 1`,
          [
            amount,
            bankNameForUpdate || 'N/A',
            accountTitleForUpdate || null,
            accountNumberForUpdate || null,
            (transfer.transactionType || 'Cash Deposit').trim(),
            (transfer.transactionReference || '').trim() || null,
            (transfer.reason || '').trim() || null,
            currentUser,
            transfer.id,
            cashManagementId
          ]
        );
      }
    }

    // 3. Process new transfers (INSERT)
    if (Array.isArray(new_transfers) && new_transfers.length > 0) {
      for (const transfer of new_transfers) {
        const amount = Number(transfer.amount || 0);
        if (Number.isNaN(amount) || amount < 0) {
          await connection.rollback();
          return res.status(400).json({ message: 'Bank transfer amount cannot be negative' });
        }
        if (amount <= 0) continue;

        const selectedAccountId = transfer.accountId != null && transfer.accountId !== ''
          ? Number(transfer.accountId)
          : null;

        let bankNameForInsert = (transfer.bankName || '').trim();
        let accountTitleForInsert = (transfer.accountTitle || '').trim();
        let accountNumberForInsert = (transfer.accountNumber || '').trim();

        if (selectedAccountId && Number.isFinite(selectedAccountId)) {
          const [[accountRow]] = await connection.execute(
            `SELECT a.AccountTitle, a.AccountNo, b.Name AS BankName
             FROM accounts a
             LEFT JOIN bank b ON b.ID = a.BankID
             WHERE a.ID = ?
          LIMIT 1`,
            [selectedAccountId]
          );
          if (accountRow) {
            bankNameForInsert = String(accountRow.BankName || bankNameForInsert).trim() || bankNameForInsert;
            accountTitleForInsert = String(accountRow.AccountTitle || accountTitleForInsert).trim() || accountTitleForInsert;
            accountNumberForInsert = String(accountRow.AccountNo || accountNumberForInsert).trim() || accountNumberForInsert;
          }
        }

        await connection.execute(
          `INSERT INTO cash_outflow_bank
          (cash_management_id, amount, bank_name, account_title, account_number,
            transaction_type, transaction_ref, reason, Active, CB, CD, MB, MD)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), ?, NOW())`,
          [
            cashManagementId,
            amount,
            bankNameForInsert || 'N/A',
            accountTitleForInsert || null,
            accountNumberForInsert || null,
            (transfer.transactionType || 'Cash Deposit').trim(),
            (transfer.transactionReference || '').trim() || null,
            (transfer.reason || '').trim() || null,
            currentUser,
            currentUser
          ]
        );
      }
    }

    // 4. Process removed transfers (soft delete)
    if (Array.isArray(removed_transfer_ids) && removed_transfer_ids.length > 0) {
      const placeholders = removed_transfer_ids.map(() => '?').join(',');
      await connection.execute(
        `UPDATE cash_outflow_bank
         SET Active = 0, MD = NOW(), MB = ?
          WHERE id IN(${ placeholders }) AND cash_management_id = ? `,
        [currentUser, ...removed_transfer_ids, cashManagementId]
      );
    }

    // 5. Snapshot new bank transfers (total + per-account) after changes
    const [newBankRows] = await connection.execute(
      `SELECT id, amount, account_number, account_title, bank_name
       FROM cash_outflow_bank
       WHERE cash_management_id = ? AND Active = 1`,
      [cashManagementId]
    );
    const newBankTotal = (newBankRows || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const newAmountByAccount = new Map();
    for (const row of newBankRows || []) {
      const accId = await resolveAccountIdForRow(row);
      if (accId) {
        newAmountByAccount.set(accId, (newAmountByAccount.get(accId) || 0) + (Number(row.amount) || 0));
      }
    }

    // 5b. Sync accounts.Balance and transactions per affected bank account
    const affectedAccountIds = new Set([...oldAmountByAccount.keys(), ...newAmountByAccount.keys()]);
    for (const accountId of affectedAccountIds) {
      const accDelta = Math.round(((newAmountByAccount.get(accountId) || 0) - (oldAmountByAccount.get(accountId) || 0)) * 100) / 100;
      if (accDelta === 0) continue;

      await connection.execute(
        `UPDATE accounts
         SET Balance = Balance + ?,
          MD = NOW()
         WHERE ID = ? `,
        [accDelta, accountId]
      );

      const absAccDelta = Math.abs(accDelta);
      const txPurpose = accDelta > 0
        ? `Bank Transfer Adjustment(Increase) - Entry #${ daily_entry_id } `
        : `Bank Transfer Adjustment(Decrease) - Entry #${ daily_entry_id } `;
      await connection.execute(
        `INSERT INTO transactions
          (trip_id, cash_in_hand_id, PaymentMode, ReferenceNo, Purpose, Debit, Credit, AccountID, Date, CD, CB, MD, Active)
        VALUES(NULL, NULL, 'Bank', ?, ?, ?, ?, ?, ?, NOW(), ?, NOW(), 1)`,
        [
          `Entry #${ daily_entry_id } `,
          txPurpose,
          accDelta < 0 ? absAccDelta : 0,
          accDelta > 0 ? absAccDelta : 0,
          accountId,
          entryDate,
          currentUser
        ]
      );
    }

    const bankNetChange = Math.round((newBankTotal - oldBankTotal) * 100) / 100;

    // 6. Get current cash management values
    const [cashMgmtRows] = await connection.execute(
      `SELECT total_cash_in_hand, total_cash_outflow
       FROM cash_management
       WHERE id = ? FOR UPDATE`,
      [cashManagementId]
    );

    if (!cashMgmtRows || cashMgmtRows.length === 0) {
      throw new Error('Cash management record vanished');
    }

    const oldTotalCashOutflow = Number(cashMgmtRows[0].total_cash_outflow) || 0;
    const totalCashInHand = Number(cashMgmtRows[0].total_cash_in_hand) || 0;

    // Calculate new values
    const newTotalCashOutflow = oldTotalCashOutflow + bankNetChange;
    const newFinalCashInHand = totalCashInHand - newTotalCashOutflow;

    // Update with absolute values
    await connection.execute(
      `UPDATE cash_management
       SET total_cash_outflow = ?,
          final_cash_in_hand = ?,
          MD = NOW(),
          MB = ?
            WHERE id = ? `,
      [newTotalCashOutflow, newFinalCashInHand, currentUser, cashManagementId]
    );

    // 7. Balanced double-entry GL Adjustment when net bank transfer changes (prevents duplicates on unchanged re-saves)
    if (bankNetChange !== 0) {
      const absDiff = Math.abs(bankNetChange);
      const desc = bankNetChange > 0
        ? `Bank Outflow Adjustment(Increase) - Entry #${ daily_entry_id } `
        : `Bank Outflow Adjustment(Decrease) - Entry #${ daily_entry_id } `;

      const [adjJournal] = await connection.execute(
        `INSERT INTO gl_journals(entry_date, description, module_source, total_amount, CB)
        VALUES(?, ?, 'BANK_OUTFLOW_ADJUSTMENT', ?, ?)`,
        [entryDate, desc, absDiff, currentUser]
      );
      const adjJournalId = adjJournal.insertId;

      const bankAccId = await resolveBankGlAccountId(connection);
      const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);

      let cashAccId = cashAcc.length > 0 ? cashAcc[0].id : null;
      if (!cashAccId) {
        const [newCash] = await connection.execute(
          `INSERT INTO gl_accounts(account_code, account_name, account_type, statement_group, normal_balance)
        VALUES('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')`
        );
        cashAccId = newCash.insertId;
      }

      if (bankNetChange > 0) {
        // Bank transfer increased: Debit Main Bank Account (1010), Credit Cash in Hand (1000)
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, ?, 0)`,
          [adjJournalId, bankAccId, absDiff]
        );
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, 0, ?)`,
          [adjJournalId, cashAccId, absDiff]
        );
      } else {
        // Bank transfer decreased/removed: Debit Cash in Hand (1000), Credit Main Bank Account (1010)
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, ?, 0)`,
          [adjJournalId, cashAccId, absDiff]
        );
        await connection.execute(
          `INSERT INTO gl_journal_lines(journal_id, account_id, debit, credit) VALUES(?, ?, 0, ?)`,
          [adjJournalId, bankAccId, absDiff]
        );
      }
    }

    // ✅ Commit - NO manual release here
    await connection.commit();

    console.log('saveBankTransfers: Success');
    return res.status(200).json({ message: 'Bank transfers saved successfully' });

  } catch (error) {
    // ✅ Rollback if transaction was started
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    console.error('saveBankTransfers: Error', error);
    return res.status(500).json({
      message: 'Internal server error',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });

  } finally {
    // ✅ Single release point
    if (connection) {
      try {
        connection.release();
      } catch (releaseErr) {
        console.error('Error releasing connection:', releaseErr.message);
      }
    }
  }
};




/**
 * Safely reads daily_sales_payment_modes rows for report queries without running DDL.
 * Handles missing table, legacy column names (daily_sale_id, mode), and missing optional columns.
 */
async function fetchPaymentModeRowsForEntries(connection, entryIds, placeholders) {
  if (!Array.isArray(entryIds) || entryIds.length === 0) return [];
  try {
    const [tableRows] = await connection.execute(`SHOW TABLES LIKE 'daily_sales_payment_modes'`);
    if (!tableRows || tableRows.length === 0) {
      return [];
    }

    const [colRows] = await connection.execute(`SHOW COLUMNS FROM daily_sales_payment_modes`);
    const colMap = new Map((colRows || []).map((c) => [String(c.Field).toLowerCase(), String(c.Field)]));

    const linkCol = colMap.get('daily_entry_id') || colMap.get('daily_sale_id');
    if (!linkCol) {
      return [];
    }

    const colOrNull = (name, alias = name) => (
      colMap.has(name) ? `dspm.\`${colMap.get(name)}\` AS ${alias}` : `NULL AS ${alias}`
    );
    const colOrZero = (name, alias = name) => (
      colMap.has(name) ? `dspm.\`${colMap.get(name)}\` AS ${alias}` : `0 AS ${alias}`
    );
    const modeSelect = colMap.has('payment_mode')
      ? `dspm.\`${colMap.get('payment_mode')}\` AS payment_mode`
      : (colMap.has('mode') ? `dspm.\`${colMap.get('mode')}\` AS payment_mode` : `'CASH' AS payment_mode`);
    const activeFilter = colMap.has('active')
      ? `AND (dspm.\`${colMap.get('active')}\` = 1 OR dspm.\`${colMap.get('active')}\` IS NULL)`
      : '';
    const hasBankAccountId = colMap.has('bank_account_id');
    const bankJoins = hasBankAccountId
      ? `LEFT JOIN accounts a ON a.ID = dspm.\`${colMap.get('bank_account_id')}\`\n         LEFT JOIN bank b ON b.ID = a.BankID`
      : '';
    const bankCols = hasBankAccountId
      ? `a.AccountTitle AS bank_account_title, a.AccountNo AS bank_account_no, b.Name AS bank_name`
      : `NULL AS bank_account_title, NULL AS bank_account_no, NULL AS bank_name`;
    const orderBy = colMap.has('entry_date')
      ? `dspm.\`${colMap.get('entry_date')}\` DESC, dspm.id ASC`
      : `dspm.id ASC`;

    const [pmRows] = await connection.execute(
      `SELECT dspm.id, dspm.\`${linkCol}\` AS daily_entry_id,
              ${colOrNull('pump_id')}, ${colOrNull('entry_date')},
              ${modeSelect}, ${colOrNull('customer_id')}, ${colOrNull('bank_account_id')},
              ${colOrZero('amount')}, ${colOrZero('service_charges')}, ${colOrZero('net_amount')},
              ${colOrNull('batch_no')}, ${colOrNull('tx_count')}, ${colOrNull('reference_no')}, ${colOrNull('notes')},
              ${colOrNull('gl_journal_id')}, ${colOrNull('cb')}, ${colOrNull('mb')}, ${colOrNull('cd')}, ${colOrNull('md')},
              ${bankCols}
       FROM daily_sales_payment_modes dspm
       ${bankJoins}
       WHERE dspm.\`${linkCol}\` IN (${placeholders})
         ${activeFilter}
       ORDER BY ${orderBy}`,
      entryIds
    );
    return pmRows || [];
  } catch (pmQueryErr) {
    const safeCodes = new Set([
      'ER_NO_SUCH_TABLE',
      'ER_BAD_FIELD_ERROR',
      'ER_TABLEACCESS_DENIED_ERROR',
      'ER_DBACCESS_DENIED_ERROR',
      'ER_SPECIFIC_ACCESS_DENIED_ERROR'
    ]);
    if (!safeCodes.has(pmQueryErr.code)) {
      throw pmQueryErr;
    }
    return [];
  }
}

// Full petrol pump report from daily sales entry submit data (date range)
exports.getPumpDailyEntryReport = async (req, res) => {
  let connection;
  try {
    const pumpId = Number(req.query.pump_id ?? req.query.pumpId ?? 0);
    const startDate = normalizeDateFormat(req.query.startDate ?? req.query.start_date);
    const endDate = normalizeDateFormat(req.query.endDate ?? req.query.end_date);

    if (!Number.isInteger(pumpId) || pumpId <= 0 || !startDate || !endDate ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(startDate)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(endDate))) {
      return res.status(400).json({ message: 'Valid pump_id, startDate and endDate are required' });
    }

    connection = await db.getConnection();

    const [pumpRows] = await connection.execute(
      `SELECT id, name, location
       FROM petrol_pumps
       WHERE id = ? AND Active = 1
       LIMIT 1`,
      [pumpId]
    );

    const pumpInfo = pumpRows && pumpRows.length > 0
      ? pumpRows[0]
      : { id: pumpId, name: 'N/A', location: 'N/A' };

    const [entries] = await connection.execute(
      `SELECT id, pump_id, entry_date, status, submitted_at, CB, MB, cd, md
       FROM daily_sales_entries
       WHERE pump_id = ?
         AND CAST(entry_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
         AND Active = 1
       ORDER BY entry_date DESC, id DESC`,
      [pumpId, startDate, endDate]
    );

    const dailyEntries = entries || [];
    const entryIds = dailyEntries.map((entry) => Number(entry.id)).filter((id) => id > 0);

    if (entryIds.length === 0) {
      return res.json({
        pump: {
          id: Number(pumpInfo.id || pumpId),
          name: pumpInfo.name || 'N/A',
          phone: pumpInfo.phone || ''
        },
        summary: {
          totalEntries: 0,
          totalFuelSold: 0,
          totalNozzleSalesAmount: 0,
          totalSalesAmount: 0,
          totalCashReceived: 0,
          totalExpenses: 0,
          totalRecoveries: 0,
          totalCreditSales: 0,
          totalMobileOilSales: 0,
          totalCashInHand: 0,
          totalCashOutflow: 0,
          previousDayCash: 0,
          finalCashInHand: 0,
          totalCashModeAmount: 0,
          totalBankCardAmount: 0,
          totalShellCardAmount: 0,
          totalQrPayAmount: 0,
          totalNonCashPayments: 0,
          totalPaymentServiceCharges: 0,
          totalNonCashNetAmount: 0
        },
        aggregates: {
          productWiseTotals: [],
          pumpWiseTotals: []
        },
        datasets: {
          entries: [],
          entryStaff: [],
          nozzleReadings: [],
          machineReadings: [],
          mobileOilCashSales: [],
          dailyExpenses: [],
          cashManagement: [],
          cashOutflowNet: [],
          cashOutflowBank: [],
          cashOutflowOwner: [],
          creditSales: [],
          recoveries: [],
          tankInventory: [],
          pumpAdvances: [],
          paymentModes: []
        }
      });
    }

    const placeholders = entryIds.map(() => '?').join(', ');

    const [entryStaffRows] = await connection.execute(
      `SELECT des.id, des.daily_entry_id, des.pumpid, des.staffid,
          s.name AS staff_name, s.phone AS staff_phone, s.designation
       FROM daily_sales_entry_staff des
       LEFT JOIN staff s ON s.id = des.staffid
       WHERE des.daily_entry_id IN (${placeholders})
         AND des.Active = 1
       ORDER BY des.daily_entry_id DESC, des.id DESC`,
      entryIds
    );

    const [nozzleRows] = await connection.execute(
      `SELECT nr.id, nr.daily_entry_id, dse.entry_date, nr.nozzle_id,
          nr.opening_digital_reading, nr.closing_digital_reading,
          nr.opening_mechanical_reading, nr.closing_mechanical_reading,
          nr.total_sold, nr.sales_amount,
          nz.nozzle_number,
          nz.nozzle_type AS fuel_type,
            mc.machine_number,
            tank_map.tank_numbers
       FROM nozzle_readings nr
       INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id
       LEFT JOIN nozzles nz ON nz.id = nr.nozzle_id
       LEFT JOIN machines mc ON mc.id = nz.machine_id
       LEFT JOIN (
              SELECT
           pump_id,
              LOWER(TRIM(fuel_type)) AS fuel_key,
              GROUP_CONCAT(DISTINCT tank_number ORDER BY tank_number SEPARATOR ', ') AS tank_numbers
         FROM fuel_tanks
         WHERE Active = 1
         GROUP BY pump_id, LOWER(TRIM(fuel_type))
            ) tank_map ON tank_map.pump_id = dse.pump_id
                AND tank_map.fuel_key = LOWER(TRIM(COALESCE(nz.nozzle_type, '')))
       WHERE nr.daily_entry_id IN (${placeholders})
         AND nr.Active = 1
       ORDER BY dse.entry_date DESC, nr.id DESC`,
      entryIds
    );

    const [machineRows] = await connection.execute(
      `SELECT mr.id, mr.daily_entry_id, dse.entry_date,
          mr.machine_id, mr.total_digital_sales, mr.total_mechanical_sales, mr.total_sales
       FROM machine_readings mr
       INNER JOIN daily_sales_entries dse ON dse.id = mr.daily_entry_id
       WHERE mr.daily_entry_id IN (${placeholders})
         AND mr.Active = 1
       ORDER BY dse.entry_date DESC, mr.id DESC`,
      entryIds
    );

    const [mobileOilRows] = await connection.execute(
      `SELECT mos.id, mos.daily_entry_id, dse.entry_date, mos.pump_id,
          mos.liters_sold, mos.rate_per_liter, mos.total_amount,
          mos.container_type, mos.container_liters, mos.no_of_containers
       FROM mobile_oil_cash_sales mos
       INNER JOIN daily_sales_entries dse ON dse.id = mos.daily_entry_id
       WHERE mos.daily_entry_id IN (${placeholders})
         AND mos.Active = 1
       ORDER BY dse.entry_date DESC, mos.id DESC`,
      entryIds
    );

    const paymentModeRows = await fetchPaymentModeRowsForEntries(connection, entryIds, placeholders);

      const [expenseRows] = await connection.execute(
        `SELECT de.id, cm.daily_entry_id AS daily_entry_id, dse.entry_date,
              de.expense_category AS category_id,
              COALESCE(ec.name, 'Other') AS category_name,
              de.amount, de.description
       FROM daily_expenses de
       INNER JOIN cash_management cm ON cm.id = de.cash_management_id AND cm.Active = 1
       INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id AND dse.Active = 1
       LEFT JOIN expense_categories ec ON ec.id = de.expense_category
       WHERE dse.pump_id = ?
         AND DATE(dse.entry_date) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
         AND de.Active = 1
       ORDER BY dse.entry_date DESC, de.id DESC`,
        [pumpId, startDate, endDate]
      );

      // pump_advance query
      const [pumpAdvanceRows] = await connection.execute(
        `SELECT pa.id,
       pa.cash_management_id,
       cm.daily_entry_id,
       dse.entry_date,
       pa.amount,
       pa.pump_id,
       COALESCE(p.name, 'N/A') AS pump_name,
       pa.reference_name,
       pa.purpose,
       pa.CB,
       pa.MB,
       pa.CD,
       pa.MD,
       pa.Active
FROM pump_advance pa
INNER JOIN cash_management cm ON cm.id = pa.cash_management_id AND cm.Active = 1
INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id AND dse.Active = 1
LEFT JOIN petrol_pumps p ON p.id = pa.pump_id
WHERE dse.pump_id = ?
  AND DATE(dse.entry_date) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
  AND pa.Active = 1
ORDER BY dse.entry_date DESC, pa.id DESC`,
        [pumpId, startDate, endDate]
      );

      const [cashMgmtRows] = await connection.execute(
        `SELECT cm.id, cm.daily_entry_id, dse.entry_date,
              cm.cash_from_previous_day, cm.cash_from_previous_night,
              cm.other_income, cm.cash_from_recovery,
              cm.total_cash_in_hand, cm.total_cash_outflow, cm.final_cash_in_hand
       FROM cash_management cm
       INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id
       WHERE cm.daily_entry_id IN (${placeholders})
         AND cm.Active = 1
       ORDER BY dse.entry_date DESC, cm.id DESC`,
        entryIds
      );

      const cashMgmtIds = (cashMgmtRows || []).map((row) => Number(row.id)).filter((id) => id > 0);
      let cashOutflowNetRows = [];
      let cashOutflowBankRows = [];
      let cashOutflowOwnerRows = [];

      if (cashMgmtIds.length > 0) {
        const cmPlaceholders = cashMgmtIds.map(() => '?').join(', ');

        const [netRows] = await connection.execute(
          `SELECT con.id, con.cash_management_id, cm.daily_entry_id, dse.entry_date,
                con.amount, con.recipient_name, con.recipient_role, con.reason, con.receipt_number
         FROM cash_outflow_net con
         INNER JOIN cash_management cm ON cm.id = con.cash_management_id
         INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id
         WHERE con.cash_management_id IN (${cmPlaceholders})
           AND con.Active = 1
         ORDER BY dse.entry_date DESC, con.id DESC`,
          cashMgmtIds
        );
        cashOutflowNetRows = netRows || [];

        const [bankRows] = await connection.execute(
          `SELECT cob.id, cob.cash_management_id, cm.daily_entry_id, dse.entry_date,
                cob.amount, cob.bank_name, cob.account_title, cob.account_number,
                cob.transaction_type, cob.transaction_ref, cob.reason
         FROM cash_outflow_bank cob
         INNER JOIN cash_management cm ON cm.id = cob.cash_management_id
         INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id
         WHERE cob.cash_management_id IN (${cmPlaceholders})
           AND cob.Active = 1
         ORDER BY dse.entry_date DESC, cob.id DESC`,
          cashMgmtIds
        );
        cashOutflowBankRows = bankRows || [];

        const [ownerRows] = await connection.execute(
          `SELECT coo.id, coo.cash_management_id, cm.daily_entry_id, dse.entry_date,
                coo.amount, coo.person_type, coo.person_name, coo.person_id AS personId, coo.purpose, coo.notes
         FROM cash_outflow_owner coo
         INNER JOIN cash_management cm ON cm.id = coo.cash_management_id
         INNER JOIN daily_sales_entries dse ON dse.id = cm.daily_entry_id
         WHERE coo.cash_management_id IN (${cmPlaceholders})
           AND coo.Active = 1
         ORDER BY dse.entry_date DESC, coo.id DESC`,
          cashMgmtIds
        );
        cashOutflowOwnerRows = ownerRows || [];
      }

      const [creditSalesRows] = await connection.execute(
        `SELECT cs.id, cs.daily_entry_id, dse.entry_date,
              cs.fuel_station_customer_id, cs.ws_customer_id, cs.customer_vehicle_id,
              cs.fuel_type, cs.quantity_liters, cs.rate_per_liter, cs.total_amount,
              cs.price_type, cs.specific_price, cs.notes,
              COALESCE(fsc.customer_name, wc.name) AS customer_name,
              fscv.vehicle_number,
              COALESCE(
                (SELECT ft.name
                 FROM fuel_types ft
                 WHERE (cs.fuel_type REGEXP '^[0-9]+$' AND ft.id = CAST(cs.fuel_type AS UNSIGNED))
                    OR LOWER(TRIM(ft.name)) = LOWER(TRIM(cs.fuel_type))
                 ORDER BY ft.Active DESC, ft.id ASC
                 LIMIT 1),
                cs.fuel_type
              ) AS fuel_type_name
       FROM credit_sales cs
       INNER JOIN daily_sales_entries dse ON dse.id = cs.daily_entry_id
       LEFT JOIN fuel_station_customer fsc ON cs.fuel_station_customer_id = fsc.customer_id
       LEFT JOIN customers wc ON cs.ws_customer_id = wc.id
       LEFT JOIN fuele_station_customer_vehicles fscv ON cs.customer_vehicle_id = fscv.vehicle_id
       WHERE cs.daily_entry_id IN (${placeholders})
         AND cs.Active = 1
       ORDER BY dse.entry_date DESC, cs.id DESC`,
        entryIds
      );

      const [recoveryRows] = await connection.execute(
        `SELECT fscr.id,
              fscr.station_id,
              fscr.customer_id,
              fscr.ws_customer_id,
              fscr.recovery_date,
              fscr.amount,
              fscr.payment_mode,
              fscr.reference,
              COALESCE(wc.name, fsc.customer_name) AS customer_name,
              CASE
                WHEN fscr.ws_customer_id IS NOT NULL THEN 'Supplier'
                WHEN fscr.customer_id IS NOT NULL THEN 'Local'
                ELSE 'N/A'
              END AS customer_type
       FROM fuel_station_customer_recoveries fscr
       LEFT JOIN customers wc ON fscr.ws_customer_id = wc.id
       LEFT JOIN fuel_station_customer fsc ON fscr.customer_id = fsc.customer_id
       WHERE CAST(fscr.recovery_date AS DATE) BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
         AND fscr.station_id = ?
         AND fscr.Active = 1
       ORDER BY fscr.recovery_date DESC, fscr.id DESC`,
        [startDate, endDate, pumpId]
      );

      const [tankRows] = await connection.execute(
        `SELECT dti.id, dti.daily_entry_id, dse.entry_date,
              dti.tank_id, ft.fuel_type, dti.opening_level, dti.closing_level,
              dti.received_quantity, dti.sold_quantity, dti.purchase_reference
       FROM daily_tank_inventory dti
       INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id
       LEFT JOIN fuel_tanks ft ON ft.id = dti.tank_id
       WHERE dti.daily_entry_id IN (${placeholders})
         AND dti.Active = 1
       ORDER BY dse.entry_date DESC, dti.id DESC`,
        entryIds
      );

      const [activePumpTanks] = await connection.execute(
        `SELECT id, fuel_type, current_level
       FROM fuel_tanks
       WHERE pump_id = ? AND Active = 1
       ORDER BY id ASC`,
        [pumpId]
      );

      const normalizeFuelKey = (val) => {
        const s = String(val || '').trim().toLowerCase();
        if (s === 'mobile oil' || s === 'mobil oil' || s === 'lube oil' || s === 'lubricants' || s === 'lubricant') {
          return 'mobile oil';
        }
        return s;
      };

      const soldByEntryAndFuel = {};
      const addSoldForEntry = (entryId, fuelName, liters) => {
        const key = `${entryId}::${normalizeFuelKey(fuelName)}`;
        soldByEntryAndFuel[key] = (soldByEntryAndFuel[key] || 0) + (Number(liters) || 0);
      };

      (nozzleRows || []).forEach((row) => {
        addSoldForEntry(row.daily_entry_id, row.fuel_type, row.total_sold);
      });
      (mobileOilRows || []).forEach((row) => {
        addSoldForEntry(row.daily_entry_id, 'Mobile Oil', row.liters_sold);
      });

      const entryDateById = {};
      dailyEntries.forEach((e) => {
        entryDateById[Number(e.id)] = e.entry_date;
      });

      const enrichedTankRows = (tankRows || []).map((row) => {
        const key = `${row.daily_entry_id}::${normalizeFuelKey(row.fuel_type)}`;
        const actualSold = Number(soldByEntryAndFuel[key] || 0);
        const recordedSold = Number(row.sold_quantity || 0);
        if (recordedSold === 0 && actualSold > 0) {
          const opening = Number(row.opening_level || 0);
          const received = Number(row.received_quantity || 0);
          const closing = Number(row.closing_level || 0);
          const adjustedClosing = Math.abs(closing - (opening + received)) < 0.001
            ? Math.max(0, opening + received - actualSold)
            : closing;
          return {
            ...row,
            sold_quantity: actualSold,
            closing_level: adjustedClosing
          };
        }
        return row;
      });

      const existingTankEntryKeys = new Set(
        enrichedTankRows.map((row) => `${row.daily_entry_id}::${normalizeFuelKey(row.fuel_type)}`)
      );

      dailyEntries.forEach((entry) => {
        const eId = Number(entry.id);
        (activePumpTanks || []).forEach((tank) => {
          const fKey = normalizeFuelKey(tank.fuel_type);
          const mapKey = `${eId}::${fKey}`;
          const actualSold = Number(soldByEntryAndFuel[mapKey] || 0);
          if (!existingTankEntryKeys.has(mapKey) && actualSold > 0) {
            const closing = Number(tank.current_level || 0);
            enrichedTankRows.push({
              id: null,
              daily_entry_id: eId,
              entry_date: entryDateById[eId] || entry.entry_date,
              tank_id: tank.id,
              fuel_type: tank.fuel_type,
              opening_level: closing + actualSold,
              closing_level: closing,
              received_quantity: 0,
              sold_quantity: actualSold,
              purchase_reference: null
            });
            existingTankEntryKeys.add(mapKey);
          }
        });
      });

      const totalFuelSold = (nozzleRows || []).reduce((sum, row) => sum + (Number(row.total_sold) || 0), 0);
      const totalNozzleSalesAmount = (nozzleRows || []).reduce((sum, row) => sum + (Number(row.sales_amount) || 0), 0);
      const totalExpenses = (expenseRows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      const totalRecoveries = (recoveryRows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      const totalCreditSales = (creditSalesRows || []).reduce((sum, row) => sum + (Number(row.total_amount) || 0), 0);
      const totalMobileOilSales = (mobileOilRows || []).reduce((sum, row) => sum + (Number(row.total_amount) || 0), 0);
      const totalCashModeAmount = (paymentModeRows || []).reduce((sum, r) => (String(r.payment_mode || '').toUpperCase() === 'CASH' ? sum + (Number(r.amount) || 0) : sum), 0);
      const totalBankCardAmount = (paymentModeRows || []).reduce((sum, r) => (String(r.payment_mode || '').toUpperCase() === 'BANK_CARD' ? sum + (Number(r.amount) || 0) : sum), 0);
      const totalShellCardAmount = (paymentModeRows || []).reduce((sum, r) => (String(r.payment_mode || '').toUpperCase() === 'SHELL_CARD' ? sum + (Number(r.amount) || 0) : sum), 0);
      const totalQrPayAmount = (paymentModeRows || []).reduce((sum, r) => (String(r.payment_mode || '').toUpperCase() === 'QR_PAY' ? sum + (Number(r.amount) || 0) : sum), 0);
      const totalNonCashPayments = roundMoney(totalBankCardAmount + totalShellCardAmount + totalQrPayAmount);
      const totalPaymentServiceCharges = roundMoney((paymentModeRows || []).reduce((sum, r) => (String(r.payment_mode || '').toUpperCase() !== 'CASH' ? sum + (Number(r.service_charges) || 0) : sum), 0));
      const totalNonCashNetAmount = roundMoney((paymentModeRows || []).reduce((sum, r) => (String(r.payment_mode || '').toUpperCase() !== 'CASH' ? sum + (Number(r.net_amount) || 0) : sum), 0));
      //const totalCashInHand = (cashMgmtRows || []).reduce((sum, row) => sum + (Number(row.total_cash_in_hand) || 0), 0);
      const totalCashInHand = (cashMgmtRows || []).reduce((sum, row) => sum + (Number(row.final_cash_in_hand) || 0), 0);
      console.log('totalCashInHand ' + totalCashInHand);
      const totalCashOutflow =
        (cashOutflowNetRows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0) +
        (cashOutflowBankRows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0) +
        (cashOutflowOwnerRows || []).reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      const previousDayCash = cashMgmtRows && cashMgmtRows.length > 0
        ? (Number(cashMgmtRows[0].cash_from_previous_day) || 0)
        : 0;
      const finalCashInHand = cashMgmtRows && cashMgmtRows.length > 0
        ? (Number(cashMgmtRows[0].final_cash_in_hand) || 0)
        : 0;

      const productWiseMap = {};
      const upsertProduct = (name, liters = 0, amount = 0, credit = 0) => {
        const displayName = String(name || 'Unknown').trim() || 'Unknown';
        const key = displayName.toLowerCase();
        if (!productWiseMap[key]) {
          productWiseMap[key] = {
            product: displayName,
            litersSold: 0,
            totalSales: 0,
            totalCreditSales: 0
          };
        }
        productWiseMap[key].litersSold += Number(liters) || 0;
        productWiseMap[key].totalSales += Number(amount) || 0;
        productWiseMap[key].totalCreditSales += Number(credit) || 0;
      };

      (nozzleRows || []).forEach((row) => {
        upsertProduct(row.fuel_type || 'Fuel', row.total_sold, row.sales_amount, 0);
      });

      (mobileOilRows || []).forEach((row) => {
        upsertProduct('Mobile Oil', row.liters_sold, row.total_amount, 0);
      });

      // Credit sales liters are already dispensed via nozzles (included in nozzleRows),
      // so only accumulate the credit amount here to avoid double-counting liters sold.
      (creditSalesRows || []).forEach((row) => {
        upsertProduct(row.fuel_type_name || row.fuel_type || 'Fuel', 0, 0, row.total_amount);
      });

      const productWiseTotals = Object.values(productWiseMap).sort((a, b) => {
        return String(a.product).localeCompare(String(b.product));
      });

      const totalSalesAmount = totalNozzleSalesAmount + totalMobileOilSales;
      const pumpWiseTotals = [{
        pump_id: Number(pumpInfo.id || pumpId),
        pump_name: pumpInfo.name || 'N/A',
        totalEntries: dailyEntries.length,
        totalFuelSold,
        totalSalesAmount,
        totalCashReceived: totalCashInHand,
        totalCreditSales,
        totalExpenses,
        totalRecoveries,
        finalCashInHand
      }];

      return res.json({
        pump: {
          id: Number(pumpInfo.id || pumpId),
          name: pumpInfo.name || 'N/A',
          phone: pumpInfo.phone || ''
        },
        summary: {
          totalEntries: dailyEntries.length,
          totalFuelSold,
          totalNozzleSalesAmount,
          totalSalesAmount,
          totalCashReceived: totalCashInHand,
          totalExpenses,
          totalRecoveries,
          totalCreditSales,
          totalMobileOilSales,
          totalCashInHand,
          totalCashOutflow,
          previousDayCash,
          finalCashInHand,
          totalCashModeAmount,
          totalBankCardAmount,
          totalShellCardAmount,
          totalQrPayAmount,
          totalNonCashPayments,
          totalPaymentServiceCharges,
          totalNonCashNetAmount
        },
        aggregates: {
          productWiseTotals,
          pumpWiseTotals
        },
        datasets: {
          entries: dailyEntries,
          entryStaff: entryStaffRows || [],
          nozzleReadings: nozzleRows || [],
          machineReadings: machineRows || [],
          mobileOilCashSales: mobileOilRows || [],
          dailyExpenses: expenseRows || [],
          cashManagement: cashMgmtRows || [],
          cashOutflowNet: cashOutflowNetRows,
          cashOutflowBank: cashOutflowBankRows,
          cashOutflowOwner: cashOutflowOwnerRows,
          creditSales: creditSalesRows || [],
          recoveries: recoveryRows || [],
          tankInventory: enrichedTankRows || [],
          pumpAdvances: pumpAdvanceRows || [],
          paymentModes: paymentModeRows || []
        }
      });
    } catch (err) {
      console.error('getPumpDailyEntryReport error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) { connection.release(); }
    }
  };


  //Load Withdrawls by date for a pump (for cash management section in daily entry form)
  exports.getWithdrawalsByDate = async (req, res) => {

    let connection;
    try {

      connection = await db.getConnection();
      //console.log('getWithdrawalsByDate: Start');
      const date = req.query.date || req.query.entry_date || req.body?.date || req.body?.entry_date;
      const pumpId = req.query.pump_id || req.query.pumpId || req.body?.pump_id || req.body?.pumpId;

      if (!date) {
        return res.status(400).json({ message: 'Date is required' });
      }
      if (!pumpId) {
        return res.status(400).json({ message: 'Pump ID is required' });
      }

      const normalizedDate = normalizeDateFormat(date);
      const [entries] = await connection.execute(
        `SELECT id, CD
         FROM daily_sales_entries
         WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 order by id desc
         LIMIT 1`,
        [pumpId, normalizedDate]
      );

      if (entries.length === 0) {
        //console.log('getWithdrawalsByDate: No daily entry found for this date');
        return res.status(200).json({
          dailyEntryId: null,
          cdDateTime: null,
          withdrawals: []
        });
      }

      const dailyEntryId = entries[0].id;
      const cdDateTime = entries[0].CD;

      // Get the latest cash_management record for this daily entry

      const cashsql = `SELECT id
             FROM cash_management
             WHERE daily_entry_id = ? AND Active = 1
             ORDER BY id DESC
             LIMIT 1`;
      const cashparams = [dailyEntryId];

      //console.log('SQL:', cashsql);
      //console.log('Parameters:', cashparams);
      const [cmRows] = await connection.execute(
        `SELECT id
         FROM cash_management
         WHERE daily_entry_id = ? AND Active = 1
         ORDER BY id DESC
         LIMIT 1`,
        [dailyEntryId]
      );

      if (!cmRows || cmRows.length === 0) {
        //console.log('getWithdrawalsByDate: No cash management record found');
        return res.status(200).json({
          dailyEntryId,
          cdDateTime,
          withdrawals: []
        });
      }

      const cashManagementId = Number(cmRows[0].id);

      // Fetch all owner withdrawals for this cash_management record

      const creditsql = `SELECT id,
              amount,
              person_type AS personType,
              person_name AS personName,
              purpose,
              notes AS additionalNotes
         FROM cash_outflow_owner
         WHERE cash_management_id = ? AND Active = 1
         ORDER BY id ASC`;
      const creditparams = [cashManagementId];

      //console.log('SQL:', creditsql);
      //console.log('Parameters:', creditparams);
      const [withdrawalRows] = await connection.execute(
        `SELECT id,
              amount,
              person_type AS personType,
              person_name AS personName,
              person_id AS personId,
              purpose,
              notes AS additionalNotes
         FROM cash_outflow_owner
         WHERE cash_management_id = ? AND Active = 1
         ORDER BY id ASC`,
        [cashManagementId]
      );

      //console.log('getWithdrawalsByDate: Withdrawals found', JSON.stringify(withdrawalRows));

      const withdrawals = (withdrawalRows || []).map((row) => ({
        id: Number(row.id) || null,
        amount: Number(row.amount) || 0,
        personType: row.personType || 'Unknown',
        personName: row.personName || 'Unknown',
        personId: row.personId != null ? Number(row.personId) : null,
        purpose: row.purpose || '',
        additionalNotes: row.additionalNotes || ''
      }));

      return res.status(200).json({
        dailyEntryId,
        cdDateTime,
        withdrawals
      });
    } catch (err) {
      console.error('getWithdrawalsByDate error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) { connection.release(); }
    }
  };

  //Save Withdrawals for a daily entry (cash management section in daily entry form)
  exports.saveWithdrawals_old = async (req, res) => {
    let connection;
    try {

      connection = await db.getConnection();
      //console.log('saveWithdrawals: Start');
      const {
        daily_entry_id,
        existing_withdrawals,
        new_withdrawals,
        removed_withdrawal_ids,
        current_user
      } = req.body;

      if (!daily_entry_id) {
        return res.status(400).json({ message: 'Daily entry ID is required' });
      }

      const currentUser = current_user || 'System';

      await connection.beginTransaction();

      // Get the cash_management ID for this daily entry
      const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
      if (!cashManagementId) {
        await connection.rollback();
        return res.status(404).json({ message: 'Cash management record not found for this daily entry' });
      }

      // 1. Get old total owner withdrawals before any changes
      const [oldTotalRows] = await connection.execute(
        `SELECT IFNULL(SUM(amount), 0) as total
       FROM cash_outflow_owner
       WHERE cash_management_id = ? AND Active = 1`,
        [cashManagementId]
      );
      const oldOwnerTotal = Number(oldTotalRows[0]?.total) || 0;

      // 2. Process existing withdrawals (UPDATE)
      if (Array.isArray(existing_withdrawals) && existing_withdrawals.length > 0) {
        for (const withdrawal of existing_withdrawals) {
          //console.log('Processing existing withdrawal:', withdrawal);
          if (!withdrawal.id) continue;

          await connection.execute(
            `UPDATE cash_outflow_owner
           SET amount = ?,
               person_type = ?,
               person_name = ?,
               person_id = ?,
               purpose = ?,
               notes = ?,
               MD = NOW(),
               MB = ?
           WHERE id = ? AND cash_management_id = ? AND Active = 1`,
            [
              Number(withdrawal.amount) || 0,
              (withdrawal.personType || 'Manager').trim(),
              (withdrawal.personName || '').trim(),
              withdrawal.personId != null && withdrawal.personId !== '' ? Number(withdrawal.personId) : 0,
              (withdrawal.purpose || '').trim() || null,
              (withdrawal.additionalNotes || '').trim() || null,
              currentUser,
              withdrawal.id,
              cashManagementId
            ]
          );
        }
      }

      // 3. Process new withdrawals (INSERT)
      if (Array.isArray(new_withdrawals) && new_withdrawals.length > 0) {
        for (const withdrawal of new_withdrawals) {
          //console.log('Processing new withdrawal:', withdrawal);
          await connection.execute(
            `INSERT INTO cash_outflow_owner
           (cash_management_id, amount, person_type, person_name, person_id, purpose, notes,
            Active, CB, CD, MB, MD)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), ?, NOW())`,
            [
              cashManagementId,
              Number(withdrawal.amount) || 0,
              (withdrawal.personType || 'Manager').trim(),
              (withdrawal.personName || '').trim(),
              withdrawal.personId != null && withdrawal.personId !== '' ? Number(withdrawal.personId) : 0,
              (withdrawal.purpose || '').trim() || null,
              (withdrawal.additionalNotes || '').trim() || null,
              currentUser,
              currentUser
            ]
          );
        }
      }

      // 4. Process removed withdrawals (soft delete)
      if (Array.isArray(removed_withdrawal_ids) && removed_withdrawal_ids.length > 0) {
        //console.log('Processing removed withdrawal IDs:', removed_withdrawal_ids);
        const placeholders = removed_withdrawal_ids.map(() => '?').join(',');
        await connection.execute(
          `UPDATE cash_outflow_owner
         SET Active = 0, MD = NOW(), MB = ?
         WHERE id IN (${placeholders}) AND cash_management_id = ?`,
          [currentUser, ...removed_withdrawal_ids, cashManagementId]
        );
      }

      // 5. Get new total owner withdrawals after changes
      const [newTotalRows] = await connection.execute(
        `SELECT IFNULL(SUM(amount), 0) as total
       FROM cash_outflow_owner
       WHERE cash_management_id = ? AND Active = 1`,
        [cashManagementId]
      );
      const newOwnerTotal = Number(newTotalRows[0]?.total) || 0;
      const ownerNetChange = newOwnerTotal - oldOwnerTotal;

      // 6. Update cash_management totals (same as bank transfers)
      const [cashMgmtRows] = await connection.execute(
        `SELECT total_cash_in_hand, total_cash_outflow
       FROM cash_management
       WHERE id = ? FOR UPDATE`,
        [cashManagementId]
      );

      if (!cashMgmtRows || cashMgmtRows.length === 0) {
        throw new Error('Cash management record vanished');
      }

      const oldTotalCashOutflow = Number(cashMgmtRows[0].total_cash_outflow) || 0;
      const totalCashInHand = Number(cashMgmtRows[0].total_cash_in_hand) || 0;

      const newTotalCashOutflow = oldTotalCashOutflow + ownerNetChange;
      const newFinalCashInHand = totalCashInHand - newTotalCashOutflow;

      await connection.execute(
        `UPDATE cash_management
       SET total_cash_outflow = ?,
           final_cash_in_hand = ?,
           MD = NOW(),
           MB = ?
       WHERE id = ?`,
        [newTotalCashOutflow, newFinalCashInHand, currentUser, cashManagementId]
      );

      await connection.commit();

      console.log('saveWithdrawals: Success');
      return res.status(200).json({ message: 'Withdrawals saved successfully' });

    } catch (error) {
      console.error('saveWithdrawals: Error', error);
      if (connection) {
        try {
          await connection.rollback();
        } catch (rollbackErr) {
          console.error('Rollback error:', rollbackErr);
        }
      }
      return res.status(500).json({ message: 'Internal server error', error: error.message });
    } finally {
      releaseConnectionSafely(connection);
    }

  };

  exports.saveWithdrawals = async (req, res) => {
    let connection;

    try {
      connection = await db.getConnection();
      const {
        daily_entry_id,
        existing_withdrawals,
        new_withdrawals,
        removed_withdrawal_ids,
        current_user
      } = req.body;

      if (!daily_entry_id) {
        // ✅ Let finally handle release
        return res.status(400).json({ message: 'Daily entry ID is required' });
      }

      const currentUser = current_user || 'System';

      await connection.beginTransaction();

      // Get the cash_management ID for this daily entry
      const cashManagementId = await getLatestCashManagementIdByDailyEntryId(connection, daily_entry_id);
      if (!cashManagementId) {
        // ✅ Rollback and let finally handle release
        await connection.rollback();
        return res.status(404).json({ message: 'Cash management record not found for this daily entry' });
      }

      if (await guardDailyEntryEditLock(connection, res, { dailyEntryId: daily_entry_id })) return;

      // 1. Get old total owner withdrawals before any changes
      const [oldTotalRows] = await connection.execute(
        `SELECT IFNULL(SUM(amount), 0) as total
       FROM cash_outflow_owner
       WHERE cash_management_id = ? AND Active = 1`,
        [cashManagementId]
      );
      const oldOwnerTotal = Number(oldTotalRows[0]?.total) || 0;

      // 2. Process existing withdrawals (UPDATE)
      if (Array.isArray(existing_withdrawals) && existing_withdrawals.length > 0) {
        for (const withdrawal of existing_withdrawals) {
          if (!withdrawal.id) continue;
          const amount = Number(withdrawal.amount || 0);
          if (!Number.isFinite(amount) || amount < 0) continue;

          await connection.execute(
            `UPDATE cash_outflow_owner
           SET amount = ?,
               person_type = ?,
               person_name = ?,
               person_id = ?,
               purpose = ?,
               notes = ?,
               MD = NOW(),
               MB = ?
           WHERE id = ? AND cash_management_id = ? AND Active = 1`,
            [
              amount,
              normalizeOwnerWithdrawalPersonType(withdrawal.personType ?? withdrawal.person_type, 'Manager'),
              String(withdrawal.personName ?? withdrawal.person_name ?? '').trim(),
              resolveOwnerWithdrawalPersonId(withdrawal),
              String(withdrawal.purpose || '').trim() || null,
              String(withdrawal.additionalNotes ?? withdrawal.notes ?? '').trim() || null,
              currentUser,
              withdrawal.id,
              cashManagementId
            ]
          );
        }
      }

      // 3. Process new withdrawals (INSERT)
      if (Array.isArray(new_withdrawals) && new_withdrawals.length > 0) {
        for (const withdrawal of new_withdrawals) {
          const amount = Number(withdrawal.amount || 0);
          if (!Number.isFinite(amount) || amount <= 0) continue;

          await connection.execute(
            `INSERT INTO cash_outflow_owner
           (cash_management_id, amount, person_type, person_name, person_id, purpose, notes,
            Active, CB, CD, MB, MD)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NOW(), ?, NOW())`,
            [
              cashManagementId,
              amount,
              normalizeOwnerWithdrawalPersonType(withdrawal.personType ?? withdrawal.person_type, 'Manager'),
              String(withdrawal.personName ?? withdrawal.person_name ?? '').trim(),
              resolveOwnerWithdrawalPersonId(withdrawal),
              String(withdrawal.purpose || '').trim() || null,
              String(withdrawal.additionalNotes ?? withdrawal.notes ?? '').trim() || null,
              currentUser,
              currentUser
            ]
          );
        }
      }

      // 4. Process removed withdrawals (soft delete)
      if (Array.isArray(removed_withdrawal_ids) && removed_withdrawal_ids.length > 0) {
        const cleanRemovedIds = removed_withdrawal_ids.map(Number).filter((id) => Number.isInteger(id) && id > 0);
        if (cleanRemovedIds.length > 0) {
          const placeholders = cleanRemovedIds.map(() => '?').join(',');
          await connection.execute(
            `UPDATE cash_outflow_owner
           SET Active = 0, MD = NOW(), MB = ?
           WHERE id IN (${placeholders}) AND cash_management_id = ?`,
            [currentUser, ...cleanRemovedIds, cashManagementId]
          );
        }
      }

      // 5. Get new total owner withdrawals after changes
      const [newTotalRows] = await connection.execute(
        `SELECT IFNULL(SUM(amount), 0) as total
       FROM cash_outflow_owner
       WHERE cash_management_id = ? AND Active = 1`,
        [cashManagementId]
      );
      const newOwnerTotal = Number(newTotalRows[0]?.total) || 0;
      const ownerNetChange = roundMoney(newOwnerTotal - oldOwnerTotal);

      // 6. Update cash_management totals
      const [cashMgmtRows] = await connection.execute(
        `SELECT total_cash_in_hand, total_cash_outflow, final_cash_in_hand
       FROM cash_management
       WHERE id = ? FOR UPDATE`,
        [cashManagementId]
      );

      if (!cashMgmtRows || cashMgmtRows.length === 0) {
        throw new Error('Cash management record vanished');
      }

      const oldTotalCashOutflow = Number(cashMgmtRows[0].total_cash_outflow) || 0;
      const totalCashInHand = Number(cashMgmtRows[0].total_cash_in_hand) || 0;

      const newTotalCashOutflow = roundMoney(oldTotalCashOutflow + ownerNetChange);
      const hasExistingFinalCash = cashMgmtRows[0].final_cash_in_hand != null;
      const oldFinalCashInHand = Number(cashMgmtRows[0].final_cash_in_hand) || 0;
      const newFinalCashInHand = hasExistingFinalCash
        ? roundMoney(oldFinalCashInHand - ownerNetChange)
        : roundMoney(totalCashInHand - newTotalCashOutflow);

      await connection.execute(
        `UPDATE cash_management
       SET total_cash_outflow = ?,
           final_cash_in_hand = ?,
           MD = NOW(),
           MB = ?
       WHERE id = ?`,
        [newTotalCashOutflow, newFinalCashInHand, currentUser, cashManagementId]
      );

      // ✅ Commit - NO manual release here
      await connection.commit();

      console.log('saveWithdrawals: Success');
      return res.status(200).json({ message: 'Withdrawals saved successfully' });

    } catch (error) {
      // ✅ Rollback if transaction was started
      if (connection) {
        try {
          await connection.rollback();
        } catch (rollbackErr) {
          console.error('Rollback error:', rollbackErr);
        }
      }

      console.error('saveWithdrawals: Error', error);
      return res.status(500).json({
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });

    } finally {
      // ✅ Single release point
      if (connection) {
        try {
          connection.release();
        } catch (releaseErr) {
          console.error('Error releasing connection:', releaseErr.message);
        }
      }
    }
  };

  async function inspectTableColumns(connection, tableName) {
    try {
      const [cols] = await connection.execute(`SHOW COLUMNS FROM ${tableName}`);
      const colsByLower = new Map();
      for (const col of (cols || [])) {
        const fieldName = String(col?.Field || '').trim();
        if (fieldName) {
          colsByLower.set(fieldName.toLowerCase(), fieldName);
        }
      }
      return {
        exists: true,
        colsByLower,
        unknownSchema: colsByLower.size === 0
      };
    } catch (err) {
      if (err.code === 'ER_NO_SUCH_TABLE') {
        return { exists: false, colsByLower: new Map(), unknownSchema: false };
      }
      throw err;
    }
  }

  async function fetchLubeProductCatalog(connection) {
    const lpSchema = await inspectTableColumns(connection, 'lube_products');
    if (!lpSchema.exists) {
      return { exists: false, byId: new Map() };
    }

    const activeCol = lpSchema.colsByLower.get('active') || (lpSchema.unknownSchema ? 'Active' : null);
    const selectActive = activeCol ? `, ${activeCol} AS active_flag` : ', 1 AS active_flag';

    const mapCatalogRows = (rows, hasActiveFlag) => {
      const byId = new Map();
      for (const row of (rows || [])) {
        const id = Number(row.id);
        if (!Number.isFinite(id) || id <= 0) continue;
        const isActive = !hasActiveFlag || row.active_flag == null ? true : Number(row.active_flag) === 1;
        byId.set(id, {
          id,
          brand_name: String(row.brand_name || '').trim(),
          container_type: formatContainerTypeLabel(row.container_type) || '',
          container_size: Number(row.container_size) || 0,
          default_rate: Number(row.default_rate) || 0,
          isActive
        });
      }
      return { exists: true, byId };
    };

    try {
      const [rows] = await connection.execute(
        `SELECT id, brand_name, container_type, container_size, default_rate${selectActive}
         FROM lube_products`
      );
      return mapCatalogRows(rows, Boolean(activeCol));
    } catch (err) {
      if (err.code === 'ER_NO_SUCH_TABLE') {
        return { exists: false, byId: new Map() };
      }
      if (err.code === 'ER_BAD_FIELD_ERROR' && activeCol) {
        const [rows] = await connection.execute(
          `SELECT id, brand_name, container_type, container_size, default_rate
           FROM lube_products`
        );
        return mapCatalogRows(rows, false);
      }
      throw err;
    }
  }

  async function executeLubeStockQuery(connection, buildQuery, pumpId, hasLubeProductCol, activeCol) {
    try {
      const [rows] = await connection.execute(buildQuery(hasLubeProductCol, Boolean(activeCol)), [pumpId]);
      return rows || [];
    } catch (err) {
      if (err.code === 'ER_NO_SUCH_TABLE') {
        return [];
      }
      if (err.code !== 'ER_BAD_FIELD_ERROR') {
        throw err;
      }

      const isActiveErr = /\bactive\b/i.test(err.message || '');
      const fallbackAttempts = (hasLubeProductCol && !isActiveErr)
        ? [[false, Boolean(activeCol)], [false, false]]
        : [[hasLubeProductCol, false], [false, false]];

      for (const [tryLubeCol, tryActive] of fallbackAttempts) {
        try {
          const [rows] = await connection.execute(buildQuery(tryLubeCol, tryActive), [pumpId]);
          return rows || [];
        } catch (retryErr) {
          if (retryErr.code === 'ER_NO_SUCH_TABLE') return [];
          if (retryErr.code !== 'ER_BAD_FIELD_ERROR') throw retryErr;
        }
      }
      throw err;
    }
  }

  async function fetchPumpMobileOilPurchases(connection, pumpId) {
    const mopSchema = await inspectTableColumns(connection, 'mobile_oil_purchase');
    if (!mopSchema.exists) {
      return [];
    }

    const hasLubeProductCol = mopSchema.colsByLower.has('lube_product_id') || mopSchema.unknownSchema;
    const activeCol = mopSchema.colsByLower.get('active') || (mopSchema.unknownSchema ? 'active' : null);
    const hasCdCol = mopSchema.colsByLower.has('cd');

    const buildQuery = (includeLubeCol, includeActiveFilter) => `
      SELECT id,
             ${includeLubeCol ? 'lube_product_id,' : ''}
             liters_purchased,
             rate_per_liter,
             container_type,
             container_liters,
             no_of_containers
      FROM mobile_oil_purchase
      WHERE pump_id = ?
        ${includeActiveFilter && activeCol ? `AND (${activeCol} = 1 OR ${activeCol} IS NULL)` : ''}
      ORDER BY ${hasCdCol ? 'cd ASC, id ASC' : 'id ASC'}
    `;

    return executeLubeStockQuery(connection, buildQuery, pumpId, hasLubeProductCol, activeCol);
  }

  async function fetchPumpMobileOilSales(connection, pumpId) {
    const mocSchema = await inspectTableColumns(connection, 'mobile_oil_cash_sales');
    if (!mocSchema.exists) {
      return [];
    }

    const hasLubeProductCol = mocSchema.colsByLower.has('lube_product_id') || mocSchema.unknownSchema;
    const activeCol = mocSchema.colsByLower.get('active') || (mocSchema.unknownSchema ? 'Active' : null);

    const buildQuery = (includeLubeCol, includeActiveFilter) => `
      SELECT ${includeLubeCol ? 'lube_product_id,' : ''}
             LOWER(TRIM(COALESCE(container_type, ''))) AS container_type_key,
             ROUND(COALESCE(container_liters, 0), 2) AS container_liters_norm,
             COALESCE(SUM(liters_sold), 0) AS total_sold_liters,
             COALESCE(SUM(
               CASE
                 WHEN COALESCE(no_of_containers, 0) > 0 THEN no_of_containers
                 WHEN COALESCE(container_liters, 0) > 0 THEN liters_sold / container_liters
                 ELSE 0
               END
             ), 0) AS total_sold_containers
      FROM mobile_oil_cash_sales
      WHERE pump_id = ?
        ${includeActiveFilter && activeCol ? `AND (${activeCol} = 1 OR ${activeCol} IS NULL)` : ''}
      GROUP BY ${includeLubeCol ? 'lube_product_id, ' : ''}LOWER(TRIM(COALESCE(container_type, ''))), ROUND(COALESCE(container_liters, 0), 2)
    `;

    return executeLubeStockQuery(connection, buildQuery, pumpId, hasLubeProductCol, activeCol);
  }

  function buildUnlinkedLubeLabel(containerType, containerSize) {
    const typeLabel = formatContainerTypeLabel(containerType) || '';
    const sizeNum = Number(containerSize) || 0;
    const sizeLabel = sizeNum > 0 ? `${Number(sizeNum.toFixed(2))}L` : '';
    const details = [typeLabel, sizeLabel].filter(Boolean).join(' ');
    return details ? `Mobile Oil (${details})` : 'Mobile Oil';
  }

  // Get available Lube Oil stock for a pump
  exports.getPumpLubeStock = async (req, res) => {
    const pumpId = parsePositiveIntOrNull(req.query.pump_id ?? req.query.pumpId);
    if (!pumpId) {
      return res.status(400).json({ message: 'Invalid pump_id' });
    }
    let connection;
    try {
      connection = await db.getConnection();

      const [lubeCatalog, purchaseRows, salesRows] = await Promise.all([
        fetchLubeProductCatalog(connection),
        fetchPumpMobileOilPurchases(connection, pumpId),
        fetchPumpMobileOilSales(connection, pumpId)
      ]);

      const buckets = [];
      const bucketByKey = new Map();
      const bucketByLubeId = new Map();

      for (let idx = 0; idx < purchaseRows.length; idx += 1) {
        const row = purchaseRows[idx];
        const litersPurchased = Number(row.liters_purchased) || 0;
        if (litersPurchased <= 0) continue;

        const rawLpId = row.lube_product_id != null ? Number(row.lube_product_id) : 0;
        const lpId = Number.isInteger(rawLpId) && rawLpId > 0 ? rawLpId : null;
        const lpMeta = lpId && lubeCatalog.exists ? lubeCatalog.byId.get(lpId) : null;

        if (lpMeta && !lpMeta.isActive) {
          continue;
        }

        const effectiveLpId = lpMeta ? lpMeta.id : null;
        const rawType = (lpMeta && lpMeta.container_type) || row.container_type || '';
        const typeKey = normalizeContainerTypeKey(rawType);
        const rawSize = (lpMeta && lpMeta.container_size > 0)
          ? lpMeta.container_size
          : (Number(row.container_liters) || 0);
        const sizeKey = normalizeContainerLitersKey(rawSize);
        const containerSize = Number(sizeKey) || 0;
        const displayType = formatContainerTypeLabel(rawType) || '';

        const bucketKey = effectiveLpId ? `lp:${effectiveLpId}` : `unlinked:${typeKey}-${sizeKey}`;
        let bucket = bucketByKey.get(bucketKey);

        if (!bucket) {
          bucket = {
            lube_product_id: effectiveLpId,
            brand_name: lpMeta
              ? (lpMeta.brand_name || buildUnlinkedLubeLabel(displayType, containerSize))
              : buildUnlinkedLubeLabel(displayType, containerSize),
            container_type: displayType,
            container_size: containerSize,
            typeKey,
            sizeKey,
            normKey: `${typeKey}-${sizeKey}`,
            default_rate: lpMeta ? Number(lpMeta.default_rate || 0) : 0,
            latest_rate: 0,
            purchased_liters: 0,
            purchased_cans: 0,
            has_tracked_cans: false,
            sold_liters: 0,
            sold_cans: 0,
            first_seq: idx
          };
          bucketByKey.set(bucketKey, bucket);
          buckets.push(bucket);
          if (effectiveLpId) {
            bucketByLubeId.set(effectiveLpId, bucket);
          }
        }

        bucket.purchased_liters += litersPurchased;

        const rowRate = Number(row.rate_per_liter) || 0;
        if (rowRate > 0) {
          bucket.latest_rate = rowRate;
        }

        const rowCansRaw = row.no_of_containers != null ? Number(row.no_of_containers) : NaN;
        if (Number.isFinite(rowCansRaw) && rowCansRaw > 0) {
          bucket.purchased_cans += rowCansRaw;
          bucket.has_tracked_cans = true;
        } else if (containerSize > 0) {
          bucket.purchased_cans += litersPurchased / containerSize;
          bucket.has_tracked_cans = true;
        }
      }

      const unlinkedSales = [];
      for (const sale of (salesRows || [])) {
        const soldLiters = Number(sale.total_sold_liters) || 0;
        const soldCans = Number(sale.total_sold_containers) || 0;
        if (soldLiters <= 0 && soldCans <= 0) continue;

        const rawLpId = sale.lube_product_id != null ? Number(sale.lube_product_id) : 0;
        const lpId = Number.isInteger(rawLpId) && rawLpId > 0 ? rawLpId : null;

        if (lpId && lubeCatalog.exists) {
          const lpSaleMeta = lubeCatalog.byId.get(lpId);
          if (lpSaleMeta && !lpSaleMeta.isActive) {
            continue;
          }
        }

        if (lpId && bucketByLubeId.has(lpId)) {
          const targetBucket = bucketByLubeId.get(lpId);
          const effectiveSoldCans = soldCans > 0
            ? soldCans
            : (targetBucket.container_size > 0 ? soldLiters / targetBucket.container_size : 0);
          targetBucket.sold_liters += soldLiters;
          targetBucket.sold_cans += effectiveSoldCans;
          continue;
        }

        const typeKey = normalizeContainerTypeKey(sale.container_type_key ?? sale.container_type);
        const sizeKey = normalizeContainerLitersKey(sale.container_liters_norm ?? sale.container_liters);
        unlinkedSales.push({
          normKey: `${typeKey}-${sizeKey}`,
          soldLiters,
          soldCans
        });
      }

      for (const sale of unlinkedSales) {
        let remL = sale.soldLiters;
        let remC = sale.soldCans;

        const candidates = buckets
          .filter((b) => b.normKey === sale.normKey)
          .sort((a, b) => {
            const aUnlinked = a.lube_product_id === null ? 0 : 1;
            const bUnlinked = b.lube_product_id === null ? 0 : 1;
            if (aUnlinked !== bUnlinked) return aUnlinked - bUnlinked;
            return a.first_seq - b.first_seq;
          });

        for (const candidate of candidates) {
          const capL = Math.max(0, candidate.purchased_liters - candidate.sold_liters);
          if (capL > 0 && remL > 0) {
            const takeL = Math.min(capL, remL);
            candidate.sold_liters += takeL;
            remL -= takeL;
          }

          if (candidate.has_tracked_cans && remC > 0) {
            const capC = Math.max(0, candidate.purchased_cans - candidate.sold_cans);
            if (capC > 0) {
              const takeC = Math.min(capC, remC);
              candidate.sold_cans += takeC;
              remC -= takeC;
            }
          }

          if (remL <= 0.0001 && remC <= 0.0001) break;
        }
      }

      const result = [];
      for (const bucket of buckets) {
        const availableLiters = Math.round((bucket.purchased_liters - bucket.sold_liters) * 100) / 100;
        if (availableLiters <= 0) continue;

        let availableCans = null;
        if (bucket.has_tracked_cans) {
          const rawCans = Math.max(0, bucket.purchased_cans - bucket.sold_cans);
          availableCans = Math.abs(rawCans - Math.round(rawCans)) < 0.001
            ? Math.round(rawCans)
            : Math.round(rawCans * 100) / 100;
        } else if (bucket.container_size > 0) {
          const rawCans = availableLiters / bucket.container_size;
          availableCans = Math.abs(rawCans - Math.round(rawCans)) < 0.001
            ? Math.round(rawCans)
            : Math.round(rawCans * 100) / 100;
        }

        const latestRate = Math.round((Number(bucket.latest_rate) || 0) * 100) / 100;
        const defaultRate = Math.round((Number(bucket.default_rate) || 0) * 100) / 100;

        result.push({
          lube_product_id: bucket.lube_product_id,
          brand_name: bucket.brand_name,
          container_type: bucket.container_type,
          container_size: bucket.container_size,
          default_rate: defaultRate,
          available_liters: availableLiters,
          available_cans: availableCans,
          latest_rate: latestRate,
          rate_per_liter: latestRate > 0 ? latestRate : defaultRate,
          available_qty: availableLiters
        });
      }

      result.sort((a, b) => {
        const brandCmp = String(a.brand_name || '').localeCompare(String(b.brand_name || ''));
        if (brandCmp !== 0) return brandCmp;
        return (a.container_size || 0) - (b.container_size || 0);
      });

      return res.json(result);
    } catch (err) {
      console.error('getPumpLubeStock error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      releaseConnectionSafely(connection);
    }
  };

  // GET/POST /api/getPaymentModesByDate
  exports.getPaymentModesByDate = async (req, res) => {
    let connection;
    try {
      connection = await db.getConnection();
      const dailyEntryIdParam = Number(req.query.daily_entry_id || req.body?.daily_entry_id || 0);
      const dateParam = req.query.date || req.query.entry_date || req.body?.date || req.body?.entry_date;
      const pumpIdParam = Number(req.query.pump_id || req.query.pumpId || req.body?.pump_id || req.body?.pumpId || 0);

      let entryRow = null;
      if (dailyEntryIdParam > 0) {
        const [entries] = await connection.execute(
          `SELECT id, pump_id, entry_date, cd AS CD
         FROM daily_sales_entries
         WHERE id = ? AND Active = 1
         LIMIT 1`,
          [dailyEntryIdParam]
        );
        entryRow = entries?.[0] || null;
      } else if (dateParam && pumpIdParam > 0) {
        const normalizedDate = normalizeDateFormat(dateParam);
        const [entries] = await connection.execute(
          `SELECT id, pump_id, entry_date, cd AS CD
         FROM daily_sales_entries
         WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1
         ORDER BY id DESC
         LIMIT 1`,
          [pumpIdParam, normalizedDate]
        );
        entryRow = entries?.[0] || null;
      } else {
        return res.status(400).json({ message: 'daily_entry_id or (pump_id and date) are required' });
      }

      if (!entryRow) {
        return res.status(200).json({
          dailyEntryId: null,
          cdDateTime: null,
          paymentModes: [],
          totalsByMode: {
            CASH: 0,
            BANK_CARD: 0,
            SHELL_CARD: 0,
            QR_PAY: 0,
            GOVT_SUBSIDY: 0,
            nonCashGross: 0,
            nonCashNet: 0,
            totalServiceCharges: 0
          }
        });
      }

      let rows = [];
      try {
        const pmSchema = await ensurePaymentModesSchema(connection);
        const pmLinkCol = pmSchema?.linkCol || 'daily_entry_id';
        const glSelect = pmSchema?.hasGlJournalId ? 'dspm.gl_journal_id' : 'NULL AS gl_journal_id';
        const [pmRows] = await connection.execute(
          `SELECT dspm.id, dspm.\`${pmLinkCol}\` AS daily_entry_id, dspm.pump_id, dspm.entry_date,
                dspm.payment_mode, dspm.customer_id, dspm.bank_account_id,
                dspm.amount, dspm.service_charges, dspm.net_amount,
                dspm.batch_no, dspm.tx_count, dspm.reference_no, dspm.notes,
                ${glSelect}, dspm.cb, dspm.mb, dspm.cd, dspm.md,
                a.AccountTitle AS bank_account_title, a.AccountNo AS bank_account_no,
                b.Name AS bank_name
         FROM daily_sales_payment_modes dspm
         LEFT JOIN accounts a ON a.ID = dspm.bank_account_id
         LEFT JOIN bank b ON b.ID = a.BankID
         WHERE dspm.\`${pmLinkCol}\` = ?
           AND (dspm.active = 1 OR dspm.active IS NULL)
         ORDER BY dspm.id ASC`,
          [entryRow.id]
        );
        rows = pmRows || [];
      } catch (pmErr) {
        if (pmErr.code !== 'ER_NO_SUCH_TABLE' && pmErr.code !== 'ER_BAD_FIELD_ERROR') {
          throw pmErr;
        }
        rows = [];
      }

      const paymentModes = rows.map((r) => ({
        id: Number(r.id),
        daily_entry_id: Number(r.daily_entry_id),
        pump_id: Number(r.pump_id),
        entry_date: r.entry_date,
        payment_mode: String(r.payment_mode || 'CASH').toUpperCase(),
        customer_id: r.customer_id != null ? Number(r.customer_id) : null,
        bank_account_id: r.bank_account_id != null ? Number(r.bank_account_id) : null,
        bank_account_title: r.bank_account_title || null,
        bank_account_no: r.bank_account_no || null,
        bank_name: r.bank_name || null,
        amount: Number(r.amount) || 0,
        service_charges: Number(r.service_charges) || 0,
        net_amount: Number(r.net_amount) || 0,
        batch_no: r.batch_no || null,
        tx_count: r.tx_count != null ? Number(r.tx_count) : null,
        reference_no: r.reference_no || null,
        slip_numbers: normalizeSlipNumbers(r.reference_no),
        notes: r.notes || null,
        gl_journal_id: r.gl_journal_id != null ? Number(r.gl_journal_id) : null,
        cb: r.cb != null ? Number(r.cb) : null,
        mb: r.mb != null ? Number(r.mb) : null
      }));

      const totalsByMode = { CASH: 0, BANK_CARD: 0, SHELL_CARD: 0, QR_PAY: 0, GOVT_SUBSIDY: 0, nonCashGross: 0, nonCashNet: 0, totalServiceCharges: 0 };
      for (const pm of paymentModes) {
        totalsByMode[pm.payment_mode] = roundMoney((totalsByMode[pm.payment_mode] || 0) + pm.amount);
        if (pm.payment_mode !== 'CASH') {
          totalsByMode.nonCashGross = roundMoney(totalsByMode.nonCashGross + pm.amount);
          totalsByMode.nonCashNet = roundMoney(totalsByMode.nonCashNet + pm.net_amount);
          totalsByMode.totalServiceCharges = roundMoney(totalsByMode.totalServiceCharges + pm.service_charges);
        }
      }

      return res.status(200).json({
        dailyEntryId: Number(entryRow.id),
        cdDateTime: entryRow.CD || null,
        paymentModes,
        totalsByMode
      });
    } catch (err) {
      console.error('getPaymentModesByDate error:', err);
      return res.status(500).json({ message: 'Server Error', error: err.message });
    } finally {
      if (connection) {
        try { connection.release(); } catch (e) { console.error('Release error', e); }
      }
    }
  };

  // POST /api/savePaymentModes
  // Replaces daily_sales_payment_modes cleanly inside a transaction and re-balances Cash / Bank / Card GL + accounts
  exports.savePaymentModes = async (req, res) => {
    let connection;
    try {
      const body = req.body || {};
      const dailyEntryId = parsePositiveIntOrNull(body.daily_entry_id ?? body.dailyEntryId);
      if (!dailyEntryId) {
        return res.status(400).json({ message: 'daily_entry_id is required' });
      }

      const cbUserId = resolveUserIdOrNull(body, req, ['cb', 'CB', 'created_by', 'createdBy']);
      const mbUserId = resolveUserIdOrNull(body, req, ['mb', 'MB', 'modified_by', 'modifiedBy']) ?? cbUserId;
      const currentUserName = resolveAuditUser(body);

      let normalizedPaymentModes;
      try {
        const rawModes = Array.isArray(body.payment_modes) ? body.payment_modes : (Array.isArray(body.paymentModes) ? body.paymentModes : []);
        normalizedPaymentModes = normalizePaymentModeRows(rawModes, cbUserId, mbUserId);
      } catch (pmErr) {
        return res.status(pmErr.statusCode || 400).json({ message: pmErr.message });
      }

      connection = await db.getConnection();
      const pmSchema = await ensurePaymentModesSchema(connection);
      const pmLinkCol = pmSchema?.linkCol || 'daily_entry_id';
      const includeGlJournal = Boolean(pmSchema?.hasGlJournalId);
      await connection.beginTransaction();

      const [entryRows] = await connection.execute(
        `SELECT id, pump_id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_ymd, entry_date, CB
       FROM daily_sales_entries
       WHERE id = ? AND Active = 1
       LIMIT 1 FOR UPDATE`,
        [dailyEntryId]
      );
      if (!entryRows || entryRows.length === 0) {
        await connection.rollback();
        return res.status(404).json({ message: 'Daily sales entry not found' });
      }

      const entryRow = entryRows[0];
      const pumpId = Number(entryRow.pump_id);
      const entryDate = entryRow.entry_date_ymd || normalizeDateFormat(entryRow.entry_date) || new Date().toISOString().substring(0, 10);

      if (await guardDailyEntryEditLock(connection, res, {
        dailyEntryId,
        pumpId,
        entryDate: entryRow.entry_date_ymd || entryDate
      })) return;

      // Validate active Manage Banks accounts for any selected non-cash bank_account_id
      await validateActiveBankAccountsForPaymentModes(connection, normalizedPaymentModes.rows);

      const [pumpRows] = await connection.execute(
        `SELECT name FROM petrol_pumps WHERE id = ? LIMIT 1`,
        [pumpId]
      );
      const pumpName = pumpRows?.[0]?.name ? String(pumpRows[0].name).trim() : `Pump #${pumpId}`;

      // Lock existing active rows
      const [existingRows] = await connection.execute(
        `SELECT id, payment_mode, customer_id, bank_account_id, amount, service_charges, net_amount${includeGlJournal ? ', gl_journal_id' : ''}
       FROM daily_sales_payment_modes
       WHERE \`${pmLinkCol}\` = ? AND (active = 1 OR active IS NULL)
       FOR UPDATE`,
        [dailyEntryId]
      );

      const oldByBankAccountNet = new Map();
      const oldBySettlementGlNet = new Map();
      let oldNonCashGross = 0;
      let oldServiceCharges = 0;
      let inheritedJournalId = null;

      for (const oldRow of (existingRows || [])) {
        if (!inheritedJournalId && oldRow.gl_journal_id) {
          inheritedJournalId = Number(oldRow.gl_journal_id);
        }
        const mode = normalizeDailyPaymentMode(oldRow.payment_mode) || 'CASH';
        if (mode === 'CASH') continue;
        const amt = roundMoney(oldRow.amount);
        const charges = roundMoney(oldRow.service_charges);
        const net = (oldRow.net_amount != null && Math.abs(roundMoney(oldRow.net_amount) + charges - amt) <= 0.01)
          ? roundMoney(oldRow.net_amount)
          : roundMoney(Math.max(0, amt - charges));
        const effectiveGross = roundMoney(net + charges);
        oldNonCashGross = roundMoney(oldNonCashGross + effectiveGross);
        oldServiceCharges = roundMoney(oldServiceCharges + charges);

        const bankAccId = parsePositiveIntOrNull(oldRow.bank_account_id);
        if (bankAccId && net > 0) {
          oldByBankAccountNet.set(bankAccId, roundMoney((oldByBankAccountNet.get(bankAccId) || 0) + net));
        }
        const glAccId = await resolveSettlementGlAccountForPaymentMode(connection, mode, bankAccId);
        if (glAccId && net > 0) {
          oldBySettlementGlNet.set(glAccId, roundMoney((oldBySettlementGlNet.get(glAccId) || 0) + net));
        }
      }

      const newByBankAccountNet = new Map();
      const newBySettlementGlNet = new Map();
      const newNonCashGross = normalizedPaymentModes.nonCashGrossTotal;
      const newServiceCharges = normalizedPaymentModes.totalServiceCharges;

      for (const pm of normalizedPaymentModes.rows) {
        if (pm.payment_mode === 'CASH' || pm.amount <= 0) continue;
        if (pm.bank_account_id && pm.net_amount > 0) {
          newByBankAccountNet.set(
            pm.bank_account_id,
            roundMoney((newByBankAccountNet.get(pm.bank_account_id) || 0) + pm.net_amount)
          );
        }
        const glAccId = await resolveSettlementGlAccountForPaymentMode(connection, pm.payment_mode, pm.bank_account_id);
        if (glAccId && pm.net_amount > 0) {
          newBySettlementGlNet.set(glAccId, roundMoney((newBySettlementGlNet.get(glAccId) || 0) + pm.net_amount));
        }
      }

      // Soft-deactivate old rows cleanly before inserting replacements (no duplicates or orphans)
      await connection.execute(
        `UPDATE daily_sales_payment_modes
       SET active = 0, mb = ?, md = NOW()
       WHERE \`${pmLinkCol}\` = ? AND (active = 1 OR active IS NULL)`,
        [mbUserId, dailyEntryId]
      );

      // Reconcile cash_management physical cash in hand for net non-cash delta
      const nonCashGrossDelta = roundMoney(newNonCashGross - oldNonCashGross);
      if (nonCashGrossDelta !== 0) {
        const [cmRows] = await connection.execute(
          `SELECT id, total_cash_in_hand, total_cash_outflow, final_cash_in_hand
         FROM cash_management
         WHERE daily_entry_id = ? AND Active = 1
         ORDER BY id DESC
         LIMIT 1 FOR UPDATE`,
          [dailyEntryId]
        );
        if (cmRows && cmRows.length > 0) {
          const cm = cmRows[0];
          const updatedTotalCash = roundMoney(Math.max(0, (Number(cm.total_cash_in_hand) || 0) - nonCashGrossDelta));
          const updatedFinalCash = roundMoney((Number(cm.final_cash_in_hand) || 0) - nonCashGrossDelta);
          await connection.execute(
            `UPDATE cash_management
           SET total_cash_in_hand = ?,
               final_cash_in_hand = ?,
               md = NOW(),
               MB = ?
           WHERE id = ?`,
            [updatedTotalCash, updatedFinalCash, currentUserName, cm.id]
          );
        }
      }

      // Update linked bank account balances + insert delta transactions
      const allBankAccIds = new Set([...oldByBankAccountNet.keys(), ...newByBankAccountNet.keys()]);
      for (const accountId of allBankAccIds) {
        const deltaNet = roundMoney((newByBankAccountNet.get(accountId) || 0) - (oldByBankAccountNet.get(accountId) || 0));
        if (deltaNet === 0) continue;

        await connection.execute(
          `UPDATE accounts SET Balance = COALESCE(Balance, 0) + ?, MD = NOW() WHERE ID = ?`,
          [deltaNet, accountId]
        );
        const absDelta = Math.abs(deltaNet);
        await connection.execute(
          `INSERT INTO transactions
         (trip_id, cash_in_hand_id, PaymentMode, ReferenceNo, Purpose, Debit, Credit, AccountID, Date, CD, CB, MD, Active)
         VALUES (NULL, NULL, 'Card/QR Adjustment', ?, ?, ?, ?, ?, ?, NOW(), ?, NOW(), 1)`,
          [
            `Entry #${dailyEntryId}`,
            deltaNet > 0
              ? `Card/QR Settlement Adjustment (+) - ${pumpName} (Entry #${dailyEntryId})`
              : `Card/QR Settlement Adjustment (-) - ${pumpName} (Entry #${dailyEntryId})`,
            deltaNet < 0 ? absDelta : 0,
            deltaNet > 0 ? absDelta : 0,
            accountId,
            entryDate,
            currentUserName
          ]
        );
      }

      // Post balanced double-entry GL adjustment between Settlement/Bank GLs, Service Charges (6020), and Cash in Hand (1000)
      const glDeltaLines = [];
      const cashAccId = await ensureGlAccountByCode(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
      const allSettlementGlIds = new Set([...oldBySettlementGlNet.keys(), ...newBySettlementGlNet.keys()]);
      for (const glAccId of allSettlementGlIds) {
        const diff = roundMoney((newBySettlementGlNet.get(glAccId) || 0) - (oldBySettlementGlNet.get(glAccId) || 0));
        if (diff !== 0) {
          glDeltaLines.push({
            account_id: glAccId,
            debit: diff > 0 ? diff : 0,
            credit: diff < 0 ? Math.abs(diff) : 0
          });
        }
      }

      const serviceChargeDelta = roundMoney(newServiceCharges - oldServiceCharges);
      if (serviceChargeDelta !== 0) {
        const feeAccId = await ensureGlAccountByCode(
          connection,
          '6020',
          'Bank & Card Service Charges',
          'EXPENSE',
          'Operating Expenses',
          'DEBIT'
        );
        glDeltaLines.push({
          account_id: feeAccId,
          debit: serviceChargeDelta > 0 ? serviceChargeDelta : 0,
          credit: serviceChargeDelta < 0 ? Math.abs(serviceChargeDelta) : 0
        });
      }

      if (nonCashGrossDelta !== 0 && cashAccId) {
        glDeltaLines.push({
          account_id: cashAccId,
          debit: nonCashGrossDelta < 0 ? Math.abs(nonCashGrossDelta) : 0,
          credit: nonCashGrossDelta > 0 ? nonCashGrossDelta : 0
        });
      }

      let adjJournalId = inheritedJournalId;
      if (glDeltaLines.length > 0) {
        let totalDebits = roundMoney(glDeltaLines.reduce((sum, l) => sum + l.debit, 0));
        let totalCredits = roundMoney(glDeltaLines.reduce((sum, l) => sum + l.credit, 0));
        const variance = roundMoney(totalDebits - totalCredits);
        if (variance !== 0) {
          if (Math.abs(variance) <= 0.05 && cashAccId) {
            const cashLine = glDeltaLines.find((l) => Number(l.account_id) === Number(cashAccId));
            if (cashLine) {
              const netCashDelta = roundMoney((cashLine.debit - cashLine.credit) - variance);
              cashLine.debit = netCashDelta > 0 ? netCashDelta : 0;
              cashLine.credit = netCashDelta < 0 ? Math.abs(netCashDelta) : 0;
            } else {
              glDeltaLines.push({
                account_id: cashAccId,
                debit: variance < 0 ? Math.abs(variance) : 0,
                credit: variance > 0 ? variance : 0
              });
            }
            totalDebits = roundMoney(glDeltaLines.reduce((sum, l) => sum + l.debit, 0));
            totalCredits = roundMoney(glDeltaLines.reduce((sum, l) => sum + l.credit, 0));
          } else {
            throw new Error(`Unbalanced PAYMENT_MODE_ADJUSTMENT GL entry (Debits=${totalDebits.toFixed(2)}, Credits=${totalCredits.toFixed(2)})`);
          }
        }
        const journalTotal = Math.max(totalDebits, totalCredits);
        if (journalTotal > 0) {
          const [adjJournal] = await connection.execute(
            `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB)
           VALUES (?, ?, 'PAYMENT_MODE_ADJUSTMENT', ?, ?)`,
            [entryDate, `Payment Mode Allocation Adjustment - Entry #${dailyEntryId}`, journalTotal, currentUserName]
          );
          adjJournalId = adjJournal.insertId;
          for (const line of glDeltaLines) {
            if (line.debit > 0 || line.credit > 0) {
              await connection.execute(
                `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, ?)`,
                [adjJournalId, line.account_id, line.debit, line.credit]
              );
            }
          }
        }
      }

      if (normalizedPaymentModes.rows.length > 0) {
        const insertValues = normalizedPaymentModes.rows.map((pm) => {
          const base = [
            dailyEntryId,
            pumpId,
            entryDate,
            pm.payment_mode,
            pm.customer_id ?? null,
            pm.bank_account_id ?? null,
            pm.amount,
            pm.service_charges,
            pm.net_amount,
            pm.batch_no ?? null,
            pm.tx_count ?? null,
            pm.reference_no ?? null,
            pm.notes ?? null
          ];
          if (includeGlJournal) base.push(adjJournalId);
          base.push(pm.cb ?? null, pm.mb ?? null);
          return base;
        });
        const rowPlaceholder = includeGlJournal
          ? '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)'
          : '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 1)';

        await connection.query(
          `INSERT INTO daily_sales_payment_modes
            (\`${pmLinkCol}\`, pump_id, entry_date, payment_mode, customer_id, bank_account_id,
             amount, service_charges, net_amount, batch_no, tx_count, reference_no, notes,
             ${includeGlJournal ? 'gl_journal_id, ' : ''}cb, mb, cd, md, active)
           VALUES ${insertValues.map(() => rowPlaceholder).join(', ')}`,
          insertValues.flat()
        );
      }

      await connection.commit();
    return res.status(200).json({
      message: 'Payment modes saved successfully',
      daily_entry_id: dailyEntryId,
      payment_modes_count: normalizedPaymentModes.rows.length,
      totals_by_mode: normalizedPaymentModes.totalsByMode,
      non_cash_gross: normalizedPaymentModes.nonCashGrossTotal,
      non_cash_net: normalizedPaymentModes.nonCashNetTotal,
      service_charges: normalizedPaymentModes.totalServiceCharges
    });
  } catch (err) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackErr) { console.error('Rollback error:', rollbackErr); }
    }
    if (err?.statusCode === 400) {
      return res.status(400).json({ message: err.message, code: 'VALIDATION_ERROR' });
    }
    console.error('savePaymentModes error:', err);
    return res.status(500).json({ message: 'Server Error', error: err.message });
  } finally {
    if (connection) {
      try { connection.release(); } catch (e) { console.error('Release error', e); }
    }
  }
};
