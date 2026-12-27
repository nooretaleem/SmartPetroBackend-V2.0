/**
 * Dynamic GL Inventory Account Lookup Helper
 *
 * - Exact generic fuel types map directly to their standard accounts so "Petrol"
 *   hits 1201 (Inventory - Petrol (PMG)) and never accidentally matches
 *   1200 (Inventory - Petrol (V-Power)) via LIKE '%petrol%'.
 * - Specific/custom fuel types (e.g. "V-Power", "HOBC") search `gl_accounts`
 *   (statement_group = 'Inventory') via LIKE against `account_name`.
 *
 * @param {object} connection - Active MySQL connection (or pool)
 * @param {string} fuelTypeName - Fuel type / product name (e.g. 'V-Power', 'Petrol', 'Diesel', 'Mobile Oil')
 * @returns {Promise<number>} gl_accounts.id
 */
async function resolveInventoryGlAccountId(connection, fuelTypeName) {
  const cleanName = String(fuelTypeName || '').trim();
  const lower = cleanName.toLowerCase();

  // 1. Direct code mapping for standard generic fuel types
  let directCode = null;
  let directName = null;
  if (lower === 'petrol' || lower === 'pmg' || lower === 'super') {
    directCode = '1201';
    directName = 'Inventory - Petrol (PMG)';
  } else if (lower === 'diesel' || lower === 'hsd') {
    directCode = '1202';
    directName = 'Inventory - Diesel (HSD)';
  } else if (
    lower === 'mobile oil' ||
    lower === 'mobil oil' ||
    lower === 'lube oil' ||
    lower === 'lube' ||
    lower === 'lubricant' ||
    lower === 'lubricants'
  ) {
    directCode = '1203';
    directName = 'Inventory - Lube Oil';
  }

  if (directCode) {
    const [directRows] = await connection.execute(
      `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
      [directCode]
    );
    if (directRows && directRows.length > 0) {
      return directRows[0].id;
    }
    const [createdDirect] = await connection.execute(
      `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
       VALUES (?, ?, 'ASSET', 'Inventory', 'DEBIT')`,
      [directCode, directName]
    );
    return createdDirect.insertId;
  }

  // 2. Dynamic LIKE match against gl_accounts in statement_group = 'Inventory'
  //    (e.g., "V-Power" -> "Inventory - Petrol (V-Power)" [1200])
  if (cleanName) {
    const [matched] = await connection.execute(
      `SELECT id FROM gl_accounts
       WHERE statement_group = 'Inventory'
         AND LOWER(account_name) LIKE CONCAT('%', LOWER(?), '%')
       ORDER BY id ASC
       LIMIT 1`,
      [cleanName]
    );
    if (matched && matched.length > 0) {
      return matched[0].id;
    }
  }

  // 3. Fallback to generic account code based on fuel name
  let fallbackCode = '1200';
  let fallbackName = 'Fuel Inventory';

  if (lower.includes('diesel') || lower.includes('hsd')) {
    fallbackCode = '1202';
    fallbackName = 'Inventory - Diesel (HSD)';
  } else if (
    lower.includes('lube') ||
    lower.includes('lubricant') ||
    lower.includes('oil') ||
    lower.includes('mobile') ||
    lower.includes('mobil')
  ) {
    fallbackCode = '1203';
    fallbackName = 'Inventory - Lube Oil';
  } else if (lower.includes('petrol') || lower.includes('pmg') || lower.includes('super')) {
    fallbackCode = '1201';
    fallbackName = 'Inventory - Petrol (PMG)';
  }

  const [fallbackRows] = await connection.execute(
    `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
    [fallbackCode]
  );
  if (fallbackRows && fallbackRows.length > 0) {
    return fallbackRows[0].id;
  }

  const [created] = await connection.execute(
    `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
     VALUES (?, ?, 'ASSET', 'Inventory', 'DEBIT')`,
    [fallbackCode, fallbackName]
  );
  return created.insertId;
}

/**
 * Resolve the GL Account ID for a Bank Account.
 *
 * 1. If `accountId` is provided, checks `accounts.gl_account_id` joined with
 *    active `gl_accounts` (excluding deprecated code '1020').
 * 2. Falls back to GL account code '1010' (Main Bank Account, statement_group = 'Cash & Bank').
 * 3. Auto-creates '1010' under 'Cash & Bank' if it does not yet exist.
 *
 * @param {object} connection - Active MySQL connection (or pool)
 * @param {number|null} [accountId=null] - Optional `accounts.ID`
 * @returns {Promise<number>} gl_accounts.id
 */
async function resolveBankGlAccountId(connection, accountId = null) {
  if (accountId) {
    try {
      const [accRows] = await connection.execute(
        `SELECT a.gl_account_id
         FROM accounts a
         JOIN gl_accounts ga ON ga.id = a.gl_account_id
         WHERE a.ID = ?
           AND (ga.Active = 1 OR ga.Active IS NULL)
           AND ga.account_code <> '1020'
         LIMIT 1`,
        [accountId]
      );
      if (accRows && accRows.length > 0 && accRows[0].gl_account_id) {
        return Number(accRows[0].gl_account_id);
      }
    } catch (err) {
      // Column gl_account_id might not exist in some schemas
    }
  }

  const [bankRows] = await connection.execute(
    `SELECT id FROM gl_accounts WHERE account_code = '1010' LIMIT 1`
  );
  if (bankRows && bankRows.length > 0) {
    return Number(bankRows[0].id);
  }

  const [created] = await connection.execute(
    `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
     VALUES ('1010', 'Main Bank Account', 'ASSET', 'Cash & Bank', 'DEBIT')`
  );
  return Number(created.insertId);
}

module.exports = { resolveInventoryGlAccountId, resolveBankGlAccountId };
