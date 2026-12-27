const db = require('../models/db');
const { resolveInventoryGlAccountId, resolveBankGlAccountId } = require('../helpers/glHelper');

let schemaInitialized = false;
let fuelSuppliersColumnSet = null;

function _resetSchemaCacheForTest() {
    schemaInitialized = false;
    fuelSuppliersColumnSet = null;
}

function round2(value) {
    const num = Number(value) || 0;
    const rounded = Math.round((num + (num >= 0 ? 1e-9 : -1e-9)) * 100) / 100;
    return Object.is(rounded, -0) ? 0 : rounded;
}

function parsePositiveIntOrNull(rawVal) {
    if (rawVal === undefined || rawVal === null || rawVal === '') return null;
    const str = String(rawVal).trim();
    if (!/^\d+$/.test(str)) return null;
    const parsed = parseInt(str, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function resolveAuditUser(req) {
    const body = req.body || {};
    const user = req.user || {};
    const sessionUser = (req.session && req.session.user) || {};
    return (
        body.MB ||
        body.CB ||
        body.userName ||
        body.username ||
        body.UserName ||
        body.createdBy ||
        body.modifiedBy ||
        user.name ||
        user.username ||
        sessionUser.username ||
        sessionUser.name ||
        'System'
    ).toString().trim() || 'System';
}

function resolveAuditUserId(req) {
    const body = req.body || {};
    const user = req.user || {};
    const sessionUser = (req.session && req.session.user) || {};
    const candidates = [
        body.userId,
        body.user_id,
        body.createdById,
        body.modifiedById,
        body.CB,
        body.MB,
        body.cb,
        body.mb,
        body.createdBy,
        body.modifiedBy,
        user.id,
        sessionUser.id
    ];
    for (const candidate of candidates) {
        const parsedId = parsePositiveIntOrNull(candidate);
        if (parsedId !== null) return parsedId;
    }
    return null;
}

function parseNonNegativeAmount(rawValue, fieldName) {
    if (rawValue === undefined || rawValue === null || rawValue === '') {
        return { ok: true, value: 0, provided: false };
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return { ok: false, message: `${fieldName} must be a non-negative number` };
    }
    return { ok: true, value: round2(parsed), provided: true };
}

function normalizeEntryDate(rawDate) {
    if (!rawDate) {
        return new Date().toISOString().substring(0, 10);
    }
    if (rawDate instanceof Date && !isNaN(rawDate.getTime())) {
        const y = rawDate.getFullYear();
        const m = String(rawDate.getMonth() + 1).padStart(2, '0');
        const d = String(rawDate.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    const str = String(rawDate).trim().substring(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        return str;
    }
    const dt = new Date(rawDate);
    if (!isNaN(dt.getTime())) {
        return dt.toISOString().substring(0, 10);
    }
    return new Date().toISOString().substring(0, 10);
}

function formatEntryDateValue(rawDate, formattedStr) {
    if (formattedStr && /^\d{4}-\d{2}-\d{2}$/.test(String(formattedStr).trim())) {
        return String(formattedStr).trim();
    }
    if (!rawDate) return '';
    if (rawDate instanceof Date && !isNaN(rawDate.getTime())) {
        const y = rawDate.getFullYear();
        const m = String(rawDate.getMonth() + 1).padStart(2, '0');
        const d = String(rawDate.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    const str = String(rawDate).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
        return str.substring(0, 10);
    }
    const dt = new Date(str);
    if (!isNaN(dt.getTime())) {
        const y = dt.getFullYear();
        const m = String(dt.getMonth() + 1).padStart(2, '0');
        const d = String(dt.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    return str.substring(0, 10);
}

function buildEffectiveReferenceNo({ isBank, bankTransferType, chequeNumber, transactionReference, referenceNo }) {
    const baseRef = String(referenceNo || '').trim();
    if (!isBank) {
        return baseRef.slice(0, 100);
    }

    const detailRef = bankTransferType === 'Cheque'
        ? String(chequeNumber || '').trim()
        : String(transactionReference || '').trim();
    if (!detailRef) {
        return baseRef.slice(0, 100);
    }

    const prefix = bankTransferType === 'Cheque' ? 'CHQ' : 'TXN';
    const hasPrefix = new RegExp(`^${prefix}\\b`, 'i').test(detailRef);
    if (!baseRef) {
        return (hasPrefix ? detailRef : `${prefix}-${detailRef}`).slice(0, 100);
    }
    if (baseRef.toLowerCase() === detailRef.toLowerCase() || baseRef.toLowerCase().includes(detailRef.toLowerCase())) {
        return baseRef.slice(0, 100);
    }
    const detailSegment = hasPrefix ? detailRef : `${prefix}: ${detailRef}`;
    return `${baseRef} | ${detailSegment}`.slice(0, 100);
}

/**
 * Normalizes payment mode and resolves whether a transaction hits Cash in Hand,
 * a Bank account (Cheque or Online Transfer), or Settlement from Advance balance.
 */
function normalizePaymentSelection(body = {}) {
    const rawAccountInput =
        body.account_id !== undefined && body.account_id !== null && body.account_id !== ''
            ? body.account_id
            : (body.payment_account_id !== undefined && body.payment_account_id !== null && body.payment_account_id !== ''
                ? body.payment_account_id
                : (body.accountId !== undefined && body.accountId !== null && body.accountId !== ''
                    ? body.accountId
                    : body.paymentAccountId));

    const hasAccountInput = rawAccountInput !== undefined && rawAccountInput !== null && String(rawAccountInput).trim() !== '';
    const parsedAccountId = hasAccountInput ? parsePositiveIntOrNull(rawAccountInput) : null;

    const rawModeInput = body.payment_mode !== undefined && body.payment_mode !== null
        ? body.payment_mode
        : body.paymentMode;
    const rawModeText = rawModeInput !== undefined && rawModeInput !== null
        ? String(rawModeInput).trim()
        : '';
    const modeKey = rawModeText.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

    const rawTransferInput = body.bank_transfer_type !== undefined && body.bank_transfer_type !== null
        ? body.bank_transfer_type
        : body.bankTransferType;
    const rawTransferText = rawTransferInput !== undefined && rawTransferInput !== null
        ? String(rawTransferInput).trim()
        : '';
    const transferKey = rawTransferText.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

    const rawCheque = body.cheque_number !== undefined && body.cheque_number !== null
        ? body.cheque_number
        : body.chequeNumber;
    const rawTxnRef = body.transaction_reference !== undefined && body.transaction_reference !== null
        ? body.transaction_reference
        : body.transactionReference;
    const rawRefNo = body.reference_no !== undefined && body.reference_no !== null
        ? body.reference_no
        : body.referenceNo;

    const chequeNumberInput = rawCheque !== undefined && rawCheque !== null ? String(rawCheque).trim() : '';
    const transactionReferenceInput = rawTxnRef !== undefined && rawTxnRef !== null ? String(rawTxnRef).trim() : '';
    const referenceNo = rawRefNo !== undefined && rawRefNo !== null ? String(rawRefNo).trim() : '';

    let isValidPaymentMode = true;
    let validationError = null;
    let isCash = false;
    let isAdvance = false;
    let isBank = false;
    let bankTransferType = null;
    let hasExplicitTransferType = false;
    let paymentMode = 'Bank';

    if (!modeKey) {
        if (parsedAccountId === 999999) {
            isCash = true;
            paymentMode = 'Cash';
        } else {
            isBank = true;
        }
    } else if (modeKey === 'cash' || modeKey === 'cash in hand') {
        isCash = true;
        paymentMode = 'Cash';
    } else if (modeKey === 'settlement from advance' || modeKey === 'settle from advance' || modeKey === 'advance') {
        isAdvance = true;
        paymentMode = 'Settlement from Advance';
    } else if (
        modeKey === 'bank'
        || modeKey === 'bank transfer'
        || modeKey === 'online'
        || modeKey === 'online transfer'
        || modeKey === 'cheque'
        || modeKey === 'check'
    ) {
        isBank = true;
    } else {
        isValidPaymentMode = false;
        validationError = `Invalid payment_mode "${rawModeText}". Allowed modes: Bank, Cash, Settlement from Advance.`;
        paymentMode = rawModeText.slice(0, 50);
    }

    if (isValidPaymentMode && isBank) {
        if (transferKey) {
            if (transferKey === 'cheque' || transferKey === 'check') {
                if (modeKey === 'online' || modeKey === 'online transfer') {
                    isValidPaymentMode = false;
                    validationError = `Conflicting payment_mode "${rawModeText}" and bank_transfer_type "${rawTransferText}".`;
                } else {
                    bankTransferType = 'Cheque';
                    hasExplicitTransferType = true;
                }
            } else if (transferKey === 'online transfer' || transferKey === 'online' || transferKey === 'bank transfer') {
                if (modeKey === 'cheque' || modeKey === 'check') {
                    isValidPaymentMode = false;
                    validationError = `Conflicting payment_mode "${rawModeText}" and bank_transfer_type "${rawTransferText}".`;
                } else {
                    bankTransferType = 'Online Transfer';
                    hasExplicitTransferType = true;
                }
            } else {
                isValidPaymentMode = false;
                validationError = `Invalid bank_transfer_type "${rawTransferText}". Allowed values: Cheque, Online Transfer.`;
            }
        } else if (modeKey === 'cheque' || modeKey === 'check') {
            bankTransferType = 'Cheque';
            hasExplicitTransferType = true;
        } else if (modeKey === 'online transfer') {
            bankTransferType = 'Online Transfer';
            hasExplicitTransferType = true;
        } else {
            bankTransferType = 'Online Transfer';
            hasExplicitTransferType = false;
        }

        if (isValidPaymentMode) {
            paymentMode = bankTransferType === 'Cheque'
                ? 'Bank (Cheque)'
                : (bankTransferType === 'Online Transfer' ? 'Bank (Online Transfer)' : 'Bank');
        }
    }

    const chequeNumber = isBank && bankTransferType === 'Cheque' ? chequeNumberInput : '';
    const transactionReference = isBank && bankTransferType === 'Online Transfer' ? transactionReferenceInput : '';
    const effectiveReferenceNo = buildEffectiveReferenceNo({
        isBank,
        bankTransferType,
        chequeNumber,
        transactionReference,
        referenceNo
    });

    return {
        paymentMode,
        isCash,
        isAdvance,
        isBank,
        isValidPaymentMode,
        validationError,
        bankTransferType,
        hasExplicitTransferType,
        chequeNumber: chequeNumber || null,
        transactionReference: transactionReference || null,
        referenceNo,
        effectiveReferenceNo,
        hasAccountInput,
        parsedAccountId,
        paymentAccountId: isCash ? 999999 : (isBank ? parsedAccountId : null)
    };
}

async function getFuelSuppliersColumnSet(connection) {
    if (fuelSuppliersColumnSet) return fuelSuppliersColumnSet;

    const detected = new Set();
    try {
        const [cols] = await connection.execute(`SHOW COLUMNS FROM fuel_suppliers`);
        if (Array.isArray(cols)) {
            for (const c of cols) {
                const colName = String(c.Field || c.COLUMN_NAME || c.field || '').trim().toLowerCase();
                if (colName) detected.add(colName);
            }
        }
    } catch (_) {
        // Fallback cleanly when SHOW COLUMNS is unavailable
    }

    if (detected.size === 0) {
        ['id', 'name', 'company_id', 'code', 'contact_phone', 'credit_balance', 'advance_balance', 'payables_balance', 'active', 'cd', 'md', 'cb', 'mb']
            .forEach((col) => detected.add(col));
    }

    fuelSuppliersColumnSet = detected;
    return fuelSuppliersColumnSet;
}

async function ensureFuelSuppliersSchema(connection) {
    if (schemaInitialized && fuelSuppliersColumnSet) return;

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

    const safeAlter = async (sql) => {
        try {
            await connection.execute(sql);
        } catch (err) {
            if (
                err.code !== 'ER_DUP_FIELDNAME' &&
                err.code !== 'ER_DUP_KEYNAME' &&
                err.code !== 'ER_NO_SUCH_TABLE'
            ) {
                throw err;
            }
        }
    };

    await safeAlter(`ALTER TABLE retail_fuel_purchases ADD COLUMN fuel_supplier_id INT UNSIGNED NULL`);
    await safeAlter(`ALTER TABLE retail_fuel_purchases ADD INDEX idx_rfp_fuel_supplier (fuel_supplier_id)`);

    await getFuelSuppliersColumnSet(connection);
    schemaInitialized = true;
}

async function getOrCreateGlAccount(connection, code, name, type, group, normalBalance) {
    const [rows] = await connection.execute(
        `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
        [code]
    );
    if (rows && rows.length > 0) {
        return Number(rows[0].id);
    }
    const [created] = await connection.execute(
        `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
         VALUES (?, ?, ?, ?, ?)`,
        [code, name, type, group, normalBalance]
    );
    return Number(created.insertId);
}

async function postBalancedGlJournal(connection, { entryDate, description, moduleSource, moduleLinkId, totalAmount, lines, createdBy }) {
    const validLines = (lines || []).filter((l) => round2(l.debit) > 0 || round2(l.credit) > 0);
    if (validLines.length < 2) {
        throw new Error('GL journal requires at least two non-zero lines');
    }

    for (const line of validLines) {
        const lineAccountId = parsePositiveIntOrNull(line.accountId);
        if (!lineAccountId) {
            throw new Error('GL journal line requires a valid GL account ID');
        }
        const dr = round2(line.debit);
        const cr = round2(line.credit);
        if (dr < 0 || cr < 0 || (dr > 0 && cr > 0)) {
            throw new Error('GL journal line must have either a debit or credit amount, not both');
        }
    }

    const debitTotal = round2(validLines.reduce((sum, l) => sum + round2(l.debit), 0));
    const creditTotal = round2(validLines.reduce((sum, l) => sum + round2(l.credit), 0));
    const variance = round2(debitTotal - creditTotal);

    if (debitTotal <= 0 || Math.abs(variance) > 0.005) {
        throw new Error(`Unbalanced GL journal rejected (Debits: ${debitTotal.toFixed(2)}, Credits: ${creditTotal.toFixed(2)}, Variance: ${variance.toFixed(2)})`);
    }

    const journalAmount = round2(totalAmount != null ? totalAmount : debitTotal);
    const safeDesc = String(description || moduleSource || 'Fuel Supplier Journal').trim().slice(0, 255);
    const safeCreatedBy = String(createdBy || 'System').trim().slice(0, 45) || 'System';
    const [journalRes] = await connection.execute(
        `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, CB)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [entryDate, safeDesc, moduleSource, moduleLinkId || null, journalAmount, safeCreatedBy]
    );
    const journalId = Number(journalRes.insertId);
    if (!journalId) {
        throw new Error('Failed to create GL journal header');
    }

    for (const line of validLines) {
        await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit)
             VALUES (?, ?, ?, ?)`,
            [journalId, Number(line.accountId), round2(line.debit), round2(line.credit)]
        );
    }

    return journalId;
}

async function insertSupplierLedgerRow(connection, entry) {
    const ledgerAuditId = parsePositiveIntOrNull(entry.auditUserId !== undefined ? entry.auditUserId : entry.auditUser);
    const safeRefNo = entry.reference_no ? String(entry.reference_no).trim().slice(0, 100) : null;
    const safeDesc = entry.description ? String(entry.description).trim().slice(0, 500) : null;
    const safeMode = entry.payment_mode ? String(entry.payment_mode).trim().slice(0, 50) : null;
    const [res] = await connection.execute(
        `INSERT INTO fuel_supplier_ledger (
            fuel_supplier_id, transaction_type, reference_type, reference_id, reference_no,
            entry_date, description, payment_mode, payment_account_id,
            credit_amount, debit_amount, advance_amount,
            credit_balance_after, advance_balance_after, payables_balance_after,
            gl_journal_id, active, cd, md, cb, mb
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW(), ?, ?)`,
        [
            entry.fuel_supplier_id,
            entry.transaction_type,
            entry.reference_type || 'FUEL_SUPPLIER',
            entry.reference_id || entry.fuel_supplier_id,
            safeRefNo,
            entry.entry_date,
            safeDesc,
            safeMode,
            entry.payment_account_id || null,
            round2(entry.credit_amount),
            round2(entry.debit_amount),
            round2(entry.advance_amount),
            round2(entry.credit_balance_after),
            round2(entry.advance_balance_after),
            round2(entry.payables_balance_after),
            entry.gl_journal_id || null,
            ledgerAuditId,
            ledgerAuditId
        ]
    );
    return Number(res.insertId);
}

    async function resolveCompanyInfo(connection, companyId, companyText, auditUser = 'System') {
        let resolvedCompanyId = companyId ? Number(companyId) : null;
        let resolvedCompanyName = companyText ? String(companyText).trim() : '';

        if (resolvedCompanyId && Number.isFinite(resolvedCompanyId)) {
            try {
                const [compRows] = await connection.execute(
                    `SELECT id, name FROM company WHERE id = ? AND active = 1 LIMIT 1`,
                    [resolvedCompanyId]
                );
                if (compRows && compRows.length > 0) {
                    resolvedCompanyName = compRows[0].name || resolvedCompanyName;
                }
            } catch (err) {
                // Keep provided company text if company table lookup fails
            }
        } else if (resolvedCompanyName) {
            try {
                const [byNameRows] = await connection.execute(
                    `SELECT id, name FROM company WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND active = 1 LIMIT 1`,
                    [resolvedCompanyName]
                );
                if (byNameRows && byNameRows.length > 0) {
                    resolvedCompanyId = Number(byNameRows[0].id);
                    resolvedCompanyName = byNameRows[0].name || resolvedCompanyName;
                } else {
                    const [insComp] = await connection.execute(
                        `INSERT INTO company(name, CB, MB, CD, MD, active) VALUES(?, ?, ?, NOW(), NOW(), 1)`,
                        [resolvedCompanyName, auditUser, auditUser]
                    );
                    resolvedCompanyId = Number(insComp.insertId);
                }
            } catch (err) {
                // Leave null if company table is unavailable
            }
        }

        return {
            company_id: resolvedCompanyId || null,
        company_name: resolvedCompanyName || ''
        };
    }

    function formatSupplierRow(row) {
        if (!row) return null;
        const companyName = row.company_name || '';
        const payablesVal = round2(row.payables_balance);
        const openingVal = row.opening_payables !== undefined && row.opening_payables !== null
            ? round2(row.opening_payables)
            : payablesVal;
        return {
            id: Number(row.id),
            name: row.name || '',
            company_id: row.company_id ? Number(row.company_id) : null,
            company: companyName,
            company_name: companyName,
            code: row.code || '',
            contact_phone: row.contact_phone || '',
            phone_no: row.contact_phone || '',
            address: row.address || '',
            credit_balance: round2(row.credit_balance),
            Balance: round2(row.credit_balance),
            advance_balance: round2(row.advance_balance),
            payables_balance: payablesVal,
            opening_payables: openingVal,
            previous_payables: openingVal,
            total_payables: payablesVal,
            active: Number(row.active) === 1 ? 1 : 0,
            cd: row.cd,
            md: row.md,
            created_at: row.cd,
            updated_at: row.md,
            cb: row.cb !== undefined && row.cb !== null ? row.cb : null,
            mb: row.mb !== undefined && row.mb !== null ? row.mb : null
        };
    }

    async function recordCashOrBankMovement(connection, { direction, amount, paymentMode, bankTransferType, paymentAccountId, entryDate, purpose, referenceNo, auditUser }) {
        const absAmount = round2(amount);
        if (absAmount <= 0) return null;

        const safeAuditUser = String(auditUser || 'System').trim().slice(0, 45) || 'System';
        const safePurpose = String(purpose || 'Fuel Supplier Transaction').trim().slice(0, 255);
        const safeRefNo = referenceNo ? String(referenceNo).trim().slice(0, 100) : null;
        const normalizedMode = String(paymentMode || '').trim().toLowerCase();
        const isCash = normalizedMode === 'cash' || normalizedMode === 'cash in hand' || Number(paymentAccountId) === 999999;

        if (isCash) {
            const cashAccId = await getOrCreateGlAccount(connection, '1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
            const [lastCash] = await connection.execute(
                `SELECT balance FROM cash_in_hand WHERE active = 1 ORDER BY id DESC LIMIT 1 FOR UPDATE`
            );
            const prevCash = lastCash && lastCash.length > 0 ? round2(lastCash[0].balance) : 0;
            if (direction === 'OUT' && prevCash < absAmount) {
                const err = new Error(`Insufficient cash in hand balance. Available: ${prevCash.toFixed(2)}, Required: ${absAmount.toFixed(2)}`);
                err.statusCode = 400;
                throw err;
            }
            const debit = direction === 'OUT' ? absAmount : 0;
            const credit = direction === 'IN' ? absAmount : 0;
            const newCash = round2(prevCash + credit - debit);
            await connection.execute(
                `INSERT INTO cash_in_hand (debit, credit, balance, purpose, entry_date, created_at, active, CB, MB)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
                [debit, credit, newCash, safePurpose, entryDate, entryDate, safeAuditUser, safeAuditUser]
            );
            return cashAccId;
        }

        const bankId = parsePositiveIntOrNull(paymentAccountId);
        if (!bankId || bankId === 999999) {
            const err = new Error(`Active bank account (account_id) is required for ${paymentMode || 'Bank'} payment mode`);
            err.statusCode = 400;
            throw err;
        }

        const [bankRows] = await connection.execute(
            `SELECT ID, Balance, AccountTitle FROM accounts WHERE ID = ? AND active = 1 FOR UPDATE`,
            [bankId]
        );
        if (!bankRows || bankRows.length === 0) {
            const err = new Error('Selected bank account not found or inactive');
            err.statusCode = 400;
            throw err;
        }
        const currentBankBal = round2(bankRows[0].Balance);
        if (direction === 'OUT' && currentBankBal < absAmount) {
            const err = new Error(`Insufficient funds in bank account (${bankRows[0].AccountTitle}). Available: ${currentBankBal.toFixed(2)}`);
            err.statusCode = 400;
            throw err;
        }

        const [accUpdateRes] = await connection.execute(
            direction === 'OUT'
                ? `UPDATE accounts SET Balance = COALESCE(Balance, 0) - ?, MB = ?, MD = NOW() WHERE ID = ? AND active = 1`
                : `UPDATE accounts SET Balance = COALESCE(Balance, 0) + ?, MB = ?, MD = NOW() WHERE ID = ? AND active = 1`,
            [absAmount, safeAuditUser, bankId]
        );
        if (accUpdateRes && accUpdateRes.affectedRows !== undefined && Number(accUpdateRes.affectedRows) === 0) {
            throw new Error(`Failed to update balance for bank account ID ${bankId}`);
        }

        const debit = direction === 'OUT' ? absAmount : 0;
        const credit = direction === 'IN' ? absAmount : 0;
        const resolvedTxMode = bankTransferType
            || (normalizedMode.includes('cheque') || normalizedMode.includes('check')
                ? 'Cheque'
                : (normalizedMode.includes('online') ? 'Online Transfer' : (paymentMode || 'Bank')));
        const safeMode = String(resolvedTxMode).trim().slice(0, 100);
        await connection.execute(
            `INSERT INTO transactions (AccountID, Purpose, Debit, Credit, Date, PaymentMode, ReferenceNo, CB, MB, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [bankId, safePurpose, debit, credit, entryDate, safeMode, safeRefNo, safeAuditUser, safeAuditUser]
        );

        return resolveBankGlAccountId(connection, bankId);
    }

    // GET /api/fuel-suppliers  &  GET /api/getFuelSuppliers
    exports.getFuelSuppliers = async (req, res) => {
        let connection;
        try {
            connection = await db.getConnection();
            await ensureFuelSuppliersSchema(connection);

            const search = String(req.query.search || '').trim();
            const statusParam = String(req.query.status || '').trim().toLowerCase();
            const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const allRequested = req.query.all === '1' || req.query.limit === 'all';
            const limit = allRequested
                ? 500
                : Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 10));
            const offset = (page - 1) * limit;

            const conditions = [];
            const params = [];

            if (statusParam === 'inactive') {
                conditions.push('fs.active = 0');
            } else if (statusParam === 'all' || includeInactive) {
                // No active filter
            } else {
                conditions.push('fs.active = 1');
            }

            if (search) {
                conditions.push(`(
        fs.name LIKE CONCAT('%', ?, '%')
                OR COALESCE(c.name, '') LIKE CONCAT('%', ?, '%')
                OR COALESCE(fs.code, '') LIKE CONCAT('%', ?, '%')
                OR COALESCE(fs.contact_phone, '') LIKE CONCAT('%', ?, '%')
    )`);
                params.push(search, search, search, search);
            }

            const whereClause = conditions.length > 0 ? `WHERE ${ conditions.join(' AND ') } ` : '';

            const countSql = `
            SELECT COUNT(*) AS total
            FROM fuel_suppliers fs
            LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
            ${ whereClause }
    `;
            const [countRows] = await connection.execute(countSql, params);
            const total = Number(countRows[0]?.total) || 0;

            const dataSql = `
    SELECT
    fs.*,
        COALESCE(c.name, '') AS company_name
            FROM fuel_suppliers fs
            LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
            ${ whereClause }
            ORDER BY fs.id DESC
    LIMIT ? OFFSET ?
        `;
            const [rows] = await connection.query(dataSql, [...params, limit, offset]);
            const formatted = (rows || []).map(formatSupplierRow);
            const totalPages = Math.max(1, Math.ceil(total / limit));

            return res.status(200).json({
                success: true,
                data: formatted,
                pagination: {
                    total,
                    page,
                    limit,
                    totalPages
                }
            });
        } catch (err) {
            console.error('Error fetching fuel suppliers:', err);
            return res.status(500).json({
                success: false,
                message: 'Server Error',
                error: err.sqlMessage || err.message
            });
        } finally {
            if (connection) connection.release();
        }
    };

    // GET /api/fuel-suppliers/:id  &  GET /api/getFuelSupplier
    exports.getFuelSupplierById = async (req, res) => {
        let connection;
        try {
            const id = Number(req.params.id || req.query.id);
            if (!id) {
                return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
            }

            connection = await db.getConnection();
            await ensureFuelSuppliersSchema(connection);

            const [rows] = await connection.execute(
            `SELECT fs.*, COALESCE(c.name, '') AS company_name
             FROM fuel_suppliers fs
             LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
             WHERE fs.id = ?
        LIMIT 1`,
            [id]
        );
        if (!rows || rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Fuel supplier not found' });
        }

        return res.status(200).json({
            success: true,
            data: formatSupplierRow(rows[0])
        });
    } catch (err) {
        console.error('Error fetching fuel supplier:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// POST /api/fuel-suppliers  &  POST /api/addFuelSupplier
exports.addFuelSupplier = async (req, res) => {
    let connection;
    try {
        const body = req.body || {};
        const name = String(body.name || '').trim();
        const code = body.code !== undefined && body.code !== null ? String(body.code).trim() : '';
        const contactPhone = String(body.contact_phone ?? body.phone_no ?? '').trim();
        const address = body.address !== undefined && body.address !== null ? String(body.address).trim() : '';
        const entryDate = normalizeEntryDate(body.entry_date);

        if (!name) {
            return res.status(400).json({ success: false, message: 'Supplier name is required' });
        }
        if (code && !/^[a-zA-Z0-9_-]{3,}$/.test(code)) {
            return res.status(400).json({ success: false, message: 'Supplier Code must be alphanumeric and at least 3 characters' });
        }
        if (contactPhone) {
            const digitsOnly = contactPhone.replace(/[^0-9]/g, '');
            if (digitsOnly.length < 10 || digitsOnly.length > 15) {
                return res.status(400).json({ success: false, message: 'Contact phone must contain 10 to 15 numeric digits' });
            }
        }

        const creditParsed = parseNonNegativeAmount(
            body.credit_balance ?? body.Balance ?? body.credit_limit,
            'Credit balance'
        );
        if (!creditParsed.ok) return res.status(400).json({ success: false, message: creditParsed.message });

        const advanceParsed = parseNonNegativeAmount(body.advance_balance, 'Advance balance');
        if (!advanceParsed.ok) return res.status(400).json({ success: false, message: advanceParsed.message });

        const payablesParsed = parseNonNegativeAmount(
            body.payables_balance ?? body.opening_payables ?? body.previous_payables,
            'Payables balance'
        );
        if (!payablesParsed.ok) return res.status(400).json({ success: false, message: payablesParsed.message });

        const auditUser = resolveAuditUser(req);
        const auditUserId = resolveAuditUserId(req);
        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);
        const cols = await getFuelSuppliersColumnSet(connection);
        await connection.beginTransaction();

        const companyInfo = await resolveCompanyInfo(connection, body.company_id, body.company, auditUser);

        const [dupNameRows] = await connection.execute(
            `SELECT id FROM fuel_suppliers
             WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))
               AND COALESCE(company_id, 0) = COALESCE(?, 0)
               AND active = 1
             LIMIT 1`,
            [name, companyInfo.company_id || 0]
        );
        if (dupNameRows && dupNameRows.length > 0) {
            await connection.rollback();
            return res.status(400).json({
                success: false,
                message: `Fuel supplier "${name}" already exists${ companyInfo.company_name ? ` for ${companyInfo.company_name}` : '' }.`
            });
        }

        if (code) {
            const [dupCodeRows] = await connection.execute(
                `SELECT id FROM fuel_suppliers WHERE UPPER(TRIM(code)) = UPPER(TRIM(?)) AND active = 1 LIMIT 1`,
                [code]
            );
            if (dupCodeRows && dupCodeRows.length > 0) {
                await connection.rollback();
                return res.status(400).json({
                    success: false,
                    message: `Supplier code "${code}" is already in use.`
                });
            }
        }

        const creditBal = creditParsed.value;
        const advanceBal = advanceParsed.value;
        const openingPayables = payablesParsed.value;

        const insertCols = ['name', 'company_id', 'code', 'contact_phone'];
        const insertPlaceholders = ['?', '?', '?', '?'];
        const insertVals = [name, companyInfo.company_id, code || null, contactPhone || null];

        if (cols.has('address')) {
            insertCols.push('address');
            insertPlaceholders.push('?');
            insertVals.push(address || null);
        }

        insertCols.push('credit_balance', 'advance_balance', 'payables_balance');
        insertPlaceholders.push('?', '?', '?');
        insertVals.push(creditBal, advanceBal, openingPayables);

        if (cols.has('opening_payables')) {
            insertCols.push('opening_payables');
            insertPlaceholders.push('?');
            insertVals.push(openingPayables);
        }

        insertCols.push('active', 'cd', 'md', 'cb', 'mb');
        insertPlaceholders.push('1', 'NOW()', 'NOW()', '?', '?');
        insertVals.push(auditUserId, auditUserId);

        const [insertRes] = await connection.execute(
            `INSERT INTO fuel_suppliers(${ insertCols.join(', ') }) VALUES(${ insertPlaceholders.join(', ') })`,
            insertVals
        );
        const supplierId = Number(insertRes.insertId);

        if (creditBal > 0) {
            await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: supplierId,
                transaction_type: 'CREDIT_LIMIT_ADJUST',
                entry_date: entryDate,
                description: `Initial supplier credit limit set to ${ creditBal.toFixed(2) } `,
                credit_amount: creditBal,
                debit_amount: 0,
                credit_balance_after: creditBal,
                advance_balance_after: advanceBal,
                payables_balance_after: openingPayables,
                auditUserId
            });
        }

        if (advanceBal > 0) {
            const supAdvAccId = await getOrCreateGlAccount(connection, '1400', 'Supplier Advances', 'ASSET', 'Current Assets', 'DEBIT');
            const equityAccId = await getOrCreateGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');
            const advJournalId = await postBalancedGlJournal(connection, {
                entryDate,
                description: `Opening Advance Balance - Fuel Supplier ${ name } `,
                moduleSource: 'FUEL_SUPPLIER_OPENING_ADVANCE',
                moduleLinkId: supplierId,
                totalAmount: advanceBal,
                lines: [
                    { accountId: supAdvAccId, debit: advanceBal, credit: 0 },
                    { accountId: equityAccId, debit: 0, credit: advanceBal }
                ],
                createdBy: auditUser
            });

            await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: supplierId,
                transaction_type: 'ADVANCE_PAYMENT',
                entry_date: entryDate,
                description: `Opening supplier advance balance(${ advanceBal.toFixed(2) })`,
                advance_amount: advanceBal,
                credit_balance_after: creditBal,
                advance_balance_after: advanceBal,
                payables_balance_after: openingPayables,
                gl_journal_id: advJournalId,
                auditUserId
            });
        }

        if (openingPayables > 0) {
            const equityAccId = await getOrCreateGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');
            const apAccId = await getOrCreateGlAccount(connection, '2000', 'Accounts Payable', 'LIABILITY', 'Current Liabilities', 'CREDIT');
            const apJournalId = await postBalancedGlJournal(connection, {
                entryDate,
                description: `Opening Payables Balance - Fuel Supplier ${ name } `,
                moduleSource: 'FUEL_SUPPLIER_OPENING',
                moduleLinkId: supplierId,
                totalAmount: openingPayables,
                lines: [
                    { accountId: equityAccId, debit: openingPayables, credit: 0 },
                    { accountId: apAccId, debit: 0, credit: openingPayables }
                ],
                createdBy: auditUser
            });

            await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: supplierId,
                transaction_type: 'OPENING_BALANCE',
                entry_date: entryDate,
                description: `Opening Accounts Payable(${ openingPayables.toFixed(2) })`,
                credit_amount: openingPayables,
                debit_amount: 0,
                credit_balance_after: creditBal,
                advance_balance_after: advanceBal,
                payables_balance_after: openingPayables,
                gl_journal_id: apJournalId,
                auditUserId
            });
        }

            const [createdRows] = await connection.execute(
            `SELECT fs.*, COALESCE(c.name, '') AS company_name
             FROM fuel_suppliers fs
             LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
             WHERE fs.id = ? LIMIT 1`,
            [supplierId]
        );

        await connection.commit();
        return res.status(201).json({
            success: true,
            message: 'Fuel supplier added successfully',
            id: supplierId,
            data: formatSupplierRow(createdRows[0])
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (_) {}
        }
        console.error('Error adding fuel supplier:', err);
        return res.status(err.statusCode || 500).json({
            success: false,
            message: err.statusCode ? err.message : 'Server Error',
            error: err.sqlMessage || err.message
        });
    } finally {
        if (connection) connection.release();
    }
};

async function assertGlBalanced(connection) {
    const [bad] = await connection.execute(
        `SELECT j.id,
                ROUND(COALESCE(SUM(l.debit), 0), 2) AS total_debit,
                ROUND(COALESCE(SUM(l.credit), 0), 2) AS total_credit
         FROM gl_journals j
         LEFT JOIN gl_journal_lines l ON l.journal_id = j.id
         WHERE j.status = 'POSTED'
         GROUP BY j.id
         HAVING ABS(COALESCE(SUM(l.debit), 0) - COALESCE(SUM(l.credit), 0)) > 0.01
         LIMIT 1`
    );
    if (bad.length > 0) {
        const err = new Error(
            `GL balance check failed on journal #${bad[0].id} (Dr ${bad[0].total_debit} != Cr ${bad[0].total_credit}). Transaction rolled back.`
        );
        err.statusCode = 500;
        throw err;
    }
}

async function ensureSupplierOpeningPayablesAuditTable(connection) {
    await connection.execute(`
        CREATE TABLE IF NOT EXISTS supplier_opening_payables_audit (
            id INT AUTO_INCREMENT PRIMARY KEY,
            supplier_id INT NOT NULL,
            supplier_name VARCHAR(150) NULL,
            old_value DECIMAL(14,2) NOT NULL DEFAULT 0.00,
            new_value DECIMAL(14,2) NOT NULL DEFAULT 0.00,
            delta DECIMAL(14,2) NOT NULL DEFAULT 0.00,
            reason VARCHAR(500) NOT NULL,
            gl_journal_id INT NULL,
            changed_by VARCHAR(100) NOT NULL,
            changed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_sopa_supplier (supplier_id, changed_at)
        )
    `);
}

// GET /api/fuel-suppliers/:id/activity-summary
exports.getFuelSupplierActivitySummary = async (req, res) => {
    try {
        const supplierId = Number(req.params.id || req.query.id || req.query.supplier_id);
        if (!supplierId || supplierId <= 0) {
            return res.status(400).json({ success: false, message: 'Valid fuel supplier ID is required' });
        }

        const [[supplier]] = await db.execute(
            `SELECT id, name,
                    COALESCE(opening_payables, payables_balance, 0) AS opening_payables,
                    COALESCE(payables_balance, 0) AS payables_balance,
                    COALESCE(advance_balance, 0) AS advance_balance
             FROM fuel_suppliers
             WHERE id = ? LIMIT 1`,
            [supplierId]
        );
        if (!supplier) {
            return res.status(404).json({ success: false, message: 'Fuel supplier not found' });
        }

        const [[agg]] = await db.execute(
            `SELECT
                COUNT(*) AS ledger_count,
                SUM(CASE WHEN UPPER(transaction_type) IN ('PURCHASE', 'INVOICE', 'RETAIL_PURCHASE', 'MOBILE_OIL_PURCHASE') THEN 1 ELSE 0 END) AS purchase_count,
                SUM(CASE WHEN UPPER(transaction_type) IN ('PAYMENT', 'CHEQUE', 'BANK_PAYMENT', 'CASH_PAYMENT') THEN 1 ELSE 0 END) AS payment_count,
                SUM(CASE WHEN UPPER(transaction_type) LIKE '%ADVANCE%' THEN 1 ELSE 0 END) AS advance_count,
                COALESCE(SUM(CASE WHEN UPPER(transaction_type) IN ('PURCHASE', 'INVOICE', 'RETAIL_PURCHASE', 'MOBILE_OIL_PURCHASE') THEN credit_amount ELSE 0 END), 0) AS total_purchased,
                COALESCE(SUM(CASE WHEN UPPER(transaction_type) IN ('PAYMENT', 'CHEQUE', 'BANK_PAYMENT', 'CASH_PAYMENT') THEN debit_amount ELSE 0 END), 0) AS total_paid,
                COALESCE(SUM(CASE WHEN UPPER(transaction_type) LIKE '%ADVANCE%' THEN advance_amount ELSE 0 END), 0) AS total_advance
             FROM fuel_supplier_ledger
             WHERE fuel_supplier_id = ?
               AND active = 1
               AND UPPER(COALESCE(transaction_type, '')) != 'CREDIT_LIMIT_ADJUST'`,
            [supplierId]
        );

        const openingPayables = round2(supplier.opening_payables);
        const totalPurchased = round2(agg?.total_purchased || 0);
        const totalPaid = round2(agg?.total_paid || 0);
        const totalAdvance = round2(supplier.advance_balance || agg?.total_advance || 0);
        const netPayables = round2(supplier.payables_balance);
        const ledgerCount = Number(agg?.ledger_count || 0);
        const purchaseCount = Number(agg?.purchase_count || 0);
        const paymentCount = Number(agg?.payment_count || 0);
        const advanceCount = Number(agg?.advance_count || 0);

        return res.status(200).json({
            success: true,
            supplier_id: supplierId,
            supplier_name: supplier.name,
            openingPayables,
            totalPurchased,
            totalPaid,
            totalAdvance,
            netPayables,
            ledgerCount,
            purchaseCount,
            paymentCount,
            advanceCount,
            hasActivity: ledgerCount > 0 || purchaseCount > 0 || paymentCount > 0 || advanceCount > 0
        });
    } catch (err) {
        console.error('Error in getFuelSupplierActivitySummary:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.message });
    }
};

// PUT /api/fuel-suppliers/:id  &  POST/PUT /api/updateFuelSupplier
exports.updateFuelSupplier = async (req, res) => {
    let connection;
    try {
        const body = req.body || {};
        const id = Number(req.params.id || body.id);
        if (!id) {
            return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
        }

        const name = String(body.name || '').trim();
        const code = body.code !== undefined && body.code !== null ? String(body.code).trim() : '';
        const contactPhone = String(body.contact_phone ?? body.phone_no ?? '').trim();
        const address = body.address !== undefined && body.address !== null ? String(body.address).trim() : '';
        const entryDate = normalizeEntryDate(body.entry_date);

        if (!name) {
            return res.status(400).json({ success: false, message: 'Supplier name is required' });
        }
        if (code && !/^[a-zA-Z0-9_-]{3,}$/.test(code)) {
            return res.status(400).json({ success: false, message: 'Supplier Code must be alphanumeric and at least 3 characters' });
        }
        if (contactPhone) {
            const digitsOnly = contactPhone.replace(/[^0-9]/g, '');
            if (digitsOnly.length < 10 || digitsOnly.length > 15) {
                return res.status(400).json({ success: false, message: 'Contact phone must contain 10 to 15 numeric digits' });
            }
        }

        const creditParsed = parseNonNegativeAmount(
            body.credit_balance ?? body.Balance ?? body.credit_limit,
            'Credit balance'
        );
        if (!creditParsed.ok) return res.status(400).json({ success: false, message: creditParsed.message });

        const openingPayablesRaw = body.opening_payables ?? body.previous_payables ?? body.payables_balance;
        const payablesParsed = parseNonNegativeAmount(openingPayablesRaw, 'Payables balance');
        if (!payablesParsed.ok) return res.status(400).json({ success: false, message: payablesParsed.message });

        const auditUser = resolveAuditUser(req);
        const auditUserId = resolveAuditUserId(req);
        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);
        const cols = await getFuelSuppliersColumnSet(connection);
        const hasOpeningPayablesCol = cols.has('opening_payables');
        await connection.beginTransaction();

        const [existingRows] = await connection.execute(
            `SELECT * FROM fuel_suppliers WHERE id = ? FOR UPDATE`,
            [id]
        );
        if (!existingRows || existingRows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'Fuel supplier not found' });
        }
        const current = existingRows[0];
        const companyInfo = await resolveCompanyInfo(
            connection,
            body.company_id !== undefined ? body.company_id : current.company_id,
            body.company,
            auditUser
        );

        const [dupNameRows] = await connection.execute(
            `SELECT id FROM fuel_suppliers
             WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))
               AND COALESCE(company_id, 0) = COALESCE(?, 0)
               AND id != ?
               AND active = 1
             LIMIT 1`,
            [name, companyInfo.company_id || 0, id]
        );
        if (dupNameRows && dupNameRows.length > 0) {
            await connection.rollback();
            return res.status(400).json({
                success: false,
                message: `Another active fuel supplier named "${name}" already exists${ companyInfo.company_name ? ` for ${companyInfo.company_name}` : '' }.`
            });
        }

        if (code) {
            const [dupCodeRows] = await connection.execute(
                `SELECT id FROM fuel_suppliers WHERE UPPER(TRIM(code)) = UPPER(TRIM(?)) AND id != ? AND active = 1 LIMIT 1`,
                [code, id]
            );
            if (dupCodeRows && dupCodeRows.length > 0) {
                await connection.rollback();
                return res.status(400).json({
                    success: false,
                    message: `Supplier code "${code}" is already assigned to another supplier.`
                });
            }
        }

        const newCreditBal = creditParsed.provided ? creditParsed.value : round2(current.credit_balance);

        const existingOpening = hasOpeningPayablesCol && current.opening_payables !== undefined && current.opening_payables !== null
            ? round2(current.opening_payables)
            : round2(current.payables_balance);
        let newOpeningPayables = existingOpening;
        let newPayablesBalance = round2(current.payables_balance);
        let payablesDelta = 0;

        if (payablesParsed.provided) {
            if (body.opening_payables !== undefined || body.previous_payables !== undefined) {
                newOpeningPayables = payablesParsed.value;
                payablesDelta = round2(newOpeningPayables - existingOpening);
                newPayablesBalance = round2(newPayablesBalance + payablesDelta);
            } else {
                payablesDelta = round2(payablesParsed.value - round2(current.payables_balance));
                newPayablesBalance = payablesParsed.value;
                newOpeningPayables = round2(Math.max(0, existingOpening + payablesDelta));
            }
            if (newPayablesBalance < 0) {
                await connection.rollback();
                return res.status(400).json({ success: false, message: 'Resulting payables balance cannot be negative' });
            }
        }

        const currentAdvance = round2(current.advance_balance);

        const setClauses = [
            'name = ?',
            'company_id = ?',
            'code = ?',
            'contact_phone = ?'
        ];
        const updateParams = [
            name,
            companyInfo.company_id,
            code || null,
            contactPhone || null
        ];

        if (cols.has('address')) {
            setClauses.push('address = ?');
            updateParams.push(address || null);
        }

        setClauses.push('credit_balance = ?', 'payables_balance = ?');
        updateParams.push(newCreditBal, newPayablesBalance);

        if (hasOpeningPayablesCol) {
            setClauses.push('opening_payables = ?');
            updateParams.push(newOpeningPayables);
        }

        setClauses.push('mb = ?', 'md = NOW()');
        updateParams.push(auditUserId, id);

        await connection.execute(
            `UPDATE fuel_suppliers SET ${ setClauses.join(', ') } WHERE id = ? `,
            updateParams
        );

        const creditDelta = round2(newCreditBal - round2(current.credit_balance));
        if (creditDelta !== 0) {
            await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: id,
                transaction_type: 'CREDIT_LIMIT_ADJUST',
                entry_date: entryDate,
                description: `Credit limit updated from ${ round2(current.credit_balance).toFixed(2) } to ${ newCreditBal.toFixed(2) } `,
                credit_amount: creditDelta > 0 ? creditDelta : 0,
                debit_amount: creditDelta < 0 ? Math.abs(creditDelta) : 0,
                credit_balance_after: newCreditBal,
                advance_balance_after: currentAdvance,
                payables_balance_after: newPayablesBalance,
                auditUserId
            });
        }

        if (Math.abs(payablesDelta) > 0.005) {
            const auditReason = String(body.reason || body.opening_payables_reason || '').trim();
            const [[priorAgg]] = await connection.execute(
                `SELECT COUNT(*) AS cnt
                 FROM fuel_supplier_ledger
                 WHERE fuel_supplier_id = ?
                   AND active = 1
                   AND UPPER(COALESCE(transaction_type, '')) != 'CREDIT_LIMIT_ADJUST'`,
                [id]
            );
            const hasPriorActivity = Number(priorAgg?.cnt || 0) > 0;
            if (hasPriorActivity && !auditReason) {
                await connection.rollback();
                return res.status(400).json({
                    success: false,
                    message: 'A reason note is required when changing Opening Payables on a supplier with existing ledger, invoice, or payment activity.',
                    requiresReason: true
                });
            }

            const absDelta = Math.abs(payablesDelta);
            const equityAccId = await getOrCreateGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');
            const apAccId = await getOrCreateGlAccount(connection, '2000', 'Accounts Payable', 'LIABILITY', 'Current Liabilities', 'CREDIT');

            const lines = payablesDelta > 0
                ? [
                    { accountId: equityAccId, debit: absDelta, credit: 0 },
                    { accountId: apAccId, debit: 0, credit: absDelta }
                ]
                : [
                    { accountId: apAccId, debit: absDelta, credit: 0 },
                    { accountId: equityAccId, debit: 0, credit: absDelta }
                ];

            const journalId = await postBalancedGlJournal(connection, {
                entryDate,
                description: `Opening Payables Adjustment - Fuel Supplier ${ name }${ auditReason ? ' (' + auditReason.slice(0, 120) + ')' : '' }`,
                moduleSource: 'SUPPLIER_OPENING_PAYABLES',
                moduleLinkId: id,
                totalAmount: absDelta,
                lines,
                createdBy: auditUser
            });

            await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: id,
                transaction_type: 'ADJUSTMENT',
                entry_date: entryDate,
                description: `Opening payables adjusted by ${ payablesDelta > 0 ? '+' : '' }${ payablesDelta.toFixed(2) }${ auditReason ? ' — ' + auditReason.slice(0, 140) : '' }`,
                credit_amount: payablesDelta > 0 ? absDelta : 0,
                debit_amount: payablesDelta < 0 ? absDelta : 0,
                credit_balance_after: newCreditBal,
                advance_balance_after: currentAdvance,
                payables_balance_after: newPayablesBalance,
                gl_journal_id: journalId,
                auditUserId
            });

            await ensureSupplierOpeningPayablesAuditTable(connection);
            await connection.execute(
                `INSERT INTO supplier_opening_payables_audit
                    (supplier_id, supplier_name, old_value, new_value, delta, reason, gl_journal_id, changed_by, changed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
                [
                    id,
                    name,
                    existingOpening,
                    newOpeningPayables,
                    payablesDelta,
                    auditReason || 'Opening payables updated',
                    journalId,
                    auditUser
                ]
            );

            await assertGlBalanced(connection);
        }

        const [updatedRows] = await connection.execute(
            `SELECT fs.*, COALESCE(c.name, '') AS company_name
             FROM fuel_suppliers fs
             LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
             WHERE fs.id = ? LIMIT 1`,
            [id]
        );

        await connection.commit();
        return res.status(200).json({
            success: true,
            message: 'Fuel supplier updated successfully',
            data: formatSupplierRow(updatedRows[0])
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (_) { }
        }
        console.error('Error updating fuel supplier:', err);
        return res.status(err.statusCode || 500).json({
            success: false,
            message: err.statusCode ? err.message : 'Server Error',
            error: err.sqlMessage || err.message
        });
    } finally {
        if (connection) connection.release();
    }
};

// PATCH /api/fuel-suppliers/:id/toggle-status  &  POST /api/toggleFuelSupplierStatus
exports.toggleFuelSupplierStatus = async (req, res) => {
    let connection;
    try {
        const id = Number(req.params.id || req.body?.id);
        if (!id) {
            return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
        }

        const auditUserId = resolveAuditUserId(req);
        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);
        await connection.beginTransaction();

        const [rows] = await connection.execute(
            `SELECT id, name, active FROM fuel_suppliers WHERE id = ? FOR UPDATE`,
            [id]
        );
        if (!rows || rows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'Fuel supplier not found' });
        }

        const currentActive = Number(rows[0].active) === 1 ? 1 : 0;
        const explicitActive = req.body?.active !== undefined ? (Number(req.body.active) === 1 ? 1 : 0) : null;
        const nextActive = explicitActive !== null ? explicitActive : (currentActive === 1 ? 0 : 1);

        await connection.execute(
            `UPDATE fuel_suppliers SET active = ?, mb = ?, md = NOW() WHERE id = ? `,
            [nextActive, auditUserId, id]
        );

        const [updatedRows] = await connection.execute(
            `SELECT fs.*, COALESCE(c.name, '') AS company_name
             FROM fuel_suppliers fs
             LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
             WHERE fs.id = ? LIMIT 1`,
            [id]
        );

        await connection.commit();
        return res.status(200).json({
            success: true,
            message: nextActive === 1 ? 'Fuel supplier activated successfully' : 'Fuel supplier deactivated successfully',
            data: formatSupplierRow(updatedRows[0])
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (_) {}
        }
        console.error('Error toggling fuel supplier status:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// DELETE /api/fuel-suppliers/:id  &  DELETE /api/deleteFuelSupplier
exports.deleteFuelSupplier = async (req, res) => {
    let connection;
    try {
        const id = Number(req.params.id || req.body?.id || req.query.id);
        if (!id) {
            return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
        }

        const auditUserId = resolveAuditUserId(req);
        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);
        await connection.beginTransaction();

        const [rows] = await connection.execute(
            `SELECT id, active FROM fuel_suppliers WHERE id = ? FOR UPDATE`,
            [id]
        );
        if (!rows || rows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'Fuel supplier not found' });
        }
        if (Number(rows[0].active) === 0) {
            await connection.rollback();
            return res.status(400).json({ success: false, message: 'Fuel supplier is already deactivated' });
        }

        const [[ledgerCountRow]] = await connection.execute(
            `SELECT COUNT(*) AS cnt FROM fuel_supplier_ledger WHERE fuel_supplier_id = ? AND (active = 1 OR active IS NULL)`,
            [id]
        );
        let purchaseCount = 0;
        try {
            const [[purchaseCountRow]] = await connection.execute(
                `SELECT COUNT(*) AS cnt FROM retail_fuel_purchases WHERE (fuel_supplier_id = ? OR supplier_id = ?) AND (active = 1 OR active IS NULL)`,
                [id, id]
            );
            purchaseCount = Number(purchaseCountRow?.cnt || 0);
        } catch (_) {
            purchaseCount = 0;
        }
        const hasLinkedRecords = Number(ledgerCountRow?.cnt || 0) > 0 || purchaseCount > 0;

        await connection.execute(
            `UPDATE fuel_suppliers SET active = 0, mb = ?, md = NOW() WHERE id = ? `,
            [auditUserId, id]
        );

        await connection.commit();
        return res.status(200).json({
            success: true,
            softDeactivated: true,
            hasLinkedRecords,
            message: hasLinkedRecords
                ? 'Supplier has existing ledger or purchase records and cannot be permanently deleted; it has been deactivated (Active = 0) instead.'
                : 'Fuel supplier deactivated successfully'
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (_) {}
        }
        console.error('Error deactivating fuel supplier:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// GET /api/fuel-suppliers/:id/history  &  GET /api/getFuelSupplierHistory
exports.getFuelSupplierHistory = async (req, res) => {
    let connection;
    try {
        const supplierId = parsePositiveIntOrNull(
            req.params.id || req.query.fuelSupplierId || req.query.supplierId || req.query.id
        );
        if (!supplierId) {
            return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
        }

        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);

        const [supplierRows] = await connection.execute(
            `SELECT fs.*, COALESCE(c.name, '') AS company_name
             FROM fuel_suppliers fs
             LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
             WHERE fs.id = ?
             LIMIT 1`,
            [supplierId]
        );
        if (!supplierRows || supplierRows.length === 0) {
            return res.status(404).json({ success: false, message: 'Fuel supplier not found' });
        }
        const supplier = formatSupplierRow(supplierRows[0]);

        const [ledgerRows] = await connection.execute(
            `SELECT
                l.*,
                DATE_FORMAT(l.entry_date, '%Y-%m-%d') AS entry_date_str,
                a.AccountTitle AS account_title,
                a.AccountNo AS account_no,
                b.Name AS bank_name,
                a.AccountTitle AS payment_account_name,
                gj.module_source AS gl_module_source
             FROM fuel_supplier_ledger l
             LEFT JOIN accounts a ON l.payment_account_id = a.ID
             LEFT JOIN bank b ON a.BankID = b.ID
             LEFT JOIN gl_journals gj ON l.gl_journal_id = gj.id
             WHERE l.fuel_supplier_id = ?
               AND l.active = 1
             ORDER BY l.entry_date DESC, COALESCE(l.gl_journal_id, 0) DESC, l.id DESC`,
            [supplierId]
        );

        const transactions = (ledgerRows || []).map((r) => {
            const isCashRow = Number(r.payment_account_id) === 999999
                || ['cash', 'cash in hand'].includes(String(r.payment_mode || '').trim().toLowerCase());
            const accountTitle = r.account_title || r.payment_account_name || '';
            const bankName = r.bank_name || '';
            const accountNo = r.account_no || '';
            const paymentAccountName = accountTitle
                ? (bankName ? `${bankName} - ${accountTitle}` : accountTitle)
                : (isCashRow ? 'Cash in Hand' : '');

            return {
                id: Number(r.id),
                fuel_supplier_id: Number(r.fuel_supplier_id),
                transaction_type: r.transaction_type,
                reference_type: r.reference_type || '',
                reference_id: r.reference_id ? Number(r.reference_id) : null,
                reference_no: r.reference_no || '',
                entry_date: formatEntryDateValue(r.entry_date, r.entry_date_str),
                description: r.description || '',
                payment_mode: r.payment_mode || '',
                payment_account_id: r.payment_account_id ? Number(r.payment_account_id) : null,
                payment_account_name: paymentAccountName,
                account_title: accountTitle,
                bank_name: bankName,
                account_no: accountNo,
                credit_amount: round2(r.credit_amount),
                debit_amount: round2(r.debit_amount),
                advance_amount: round2(r.advance_amount),
                credit_balance_after: round2(r.credit_balance_after),
                advance_balance_after: round2(r.advance_balance_after),
                payables_balance_after: round2(r.payables_balance_after),
                gl_journal_id: r.gl_journal_id ? Number(r.gl_journal_id) : null,
                gl_module_source: r.gl_module_source || '',
                cd: r.cd,
                cb: r.cb !== undefined && r.cb !== null ? r.cb : null
            };
        });

        // Compute payables_balance_after dynamically in chronological order (entry_date ASC, id ASC)
        // skipping non-monetary CREDIT_LIMIT_ADJUST rows so backdated entries / opening adjustments stay accurate.
        const chronoTx = [...transactions].sort((a, b) => {
            const da = String(a.entry_date || '');
            const dbDate = String(b.entry_date || '');
            if (da !== dbDate) return da.localeCompare(dbDate);
            const ga = Number(a.gl_journal_id || 0);
            const gb = Number(b.gl_journal_id || 0);
            if (ga !== gb) return ga - gb;
            return a.id - b.id;
        });
        let runningPayables = 0;
        const computedPayablesById = new Map();
        for (const tx of chronoTx) {
            if (String(tx.transaction_type || '').toUpperCase() === 'CREDIT_LIMIT_ADJUST') {
                computedPayablesById.set(tx.id, null);
            } else {
                runningPayables = round2(runningPayables + (Number(tx.credit_amount) || 0) - (Number(tx.debit_amount) || 0));
                computedPayablesById.set(tx.id, runningPayables);
            }
        }
        for (const tx of transactions) {
            if (computedPayablesById.has(tx.id)) {
                tx.payables_balance_after = computedPayablesById.get(tx.id);
            }
        }

        const summary = transactions.reduce(
            (acc, tx) => {
                if (tx.transaction_type === 'PURCHASE') {
                    acc.total_purchased = round2(acc.total_purchased + tx.credit_amount);
                } else if (tx.transaction_type === 'PAYMENT') {
                    acc.total_paid = round2(acc.total_paid + tx.debit_amount);
                } else if (tx.transaction_type === 'ADVANCE_PAYMENT') {
                    acc.total_advance_paid = round2(acc.total_advance_paid + Math.max(0, tx.advance_amount));
                } else if (tx.transaction_type === 'ADVANCE_RECOVERY' || tx.transaction_type === 'RECOVERY') {
                    acc.total_advance_recovered = round2(acc.total_advance_recovered + Math.abs(Math.min(0, tx.advance_amount)));
                }
                return acc;
            },
            {
                credit_balance: supplier.credit_balance,
                advance_balance: supplier.advance_balance,
                payables_balance: transactions.length > 0 ? runningPayables : supplier.payables_balance,
                total_purchased: 0,
                total_paid: 0,
                total_advance_paid: 0,
                total_advance_recovered: 0
            }
        );

        return res.status(200).json({
            success: true,
            supplier,
            summary,
            transactions
        });
    } catch (err) {
        console.error('Error fetching fuel supplier history:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// POST /api/fuel-suppliers/:id/adjust-limit  &  POST /api/adjustFuelSupplierLimit
exports.adjustFuelSupplierLimit = async (req, res) => {
    let connection;
    try {
        const body = req.body || {};
        const supplierId = Number(req.params.id || body.fuel_supplier_id || body.id);
        const action = String(body.action || '').trim().toLowerCase();
        const amount = round2(body.amount);
        const entryDate = normalizeEntryDate(body.entry_date);

        if (!supplierId) {
            return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
        }
        if (action !== 'increase' && action !== 'decrease') {
            return res.status(400).json({ success: false, message: 'Action must be either increase or decrease' });
        }
        if (!Number.isFinite(amount) || amount <= 0) {
            return res.status(400).json({ success: false, message: 'Adjustment amount must be greater than 0' });
        }

        const auditUserId = resolveAuditUserId(req);
        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);
        await connection.beginTransaction();

        const [rows] = await connection.execute(
            `SELECT * FROM fuel_suppliers WHERE id = ? AND active = 1 FOR UPDATE`,
            [supplierId]
        );
        if (!rows || rows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'Active fuel supplier not found' });
        }

        const supplier = rows[0];
        const currentLimit = round2(supplier.credit_balance);
        const newLimit = round2(action === 'increase' ? currentLimit + amount : currentLimit - amount);

        if (newLimit < 0) {
            await connection.rollback();
            return res.status(400).json({
                success: false,
                message: 'Decrease amount cannot exceed current limit'
            });
        }

        await connection.execute(
            `UPDATE fuel_suppliers
             SET credit_balance = ?, mb = ?, md = NOW()
             WHERE id = ? `,
            [newLimit, auditUserId, supplierId]
        );

        const defaultDesc = `Credit limit ${ action }d by ${ amount.toFixed(2) } `;
        await insertSupplierLedgerRow(connection, {
            fuel_supplier_id: supplierId,
            transaction_type: 'CREDIT_LIMIT_ADJUST',
            entry_date: entryDate,
            description: String(body.notes || body.description || defaultDesc).trim(),
            credit_amount: action === 'increase' ? amount : 0,
            debit_amount: action === 'decrease' ? amount : 0,
            credit_balance_after: newLimit,
            advance_balance_after: round2(supplier.advance_balance),
            payables_balance_after: round2(supplier.payables_balance),
            auditUserId
        });

        await connection.commit();
        return res.status(200).json({
            success: true,
            message: `Supplier credit limit ${ action }d successfully`,
            credit_balance: newLimit
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (_) { }
        }
        console.error('Error adjusting fuel supplier limit:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// Short-lived idempotency guard to prevent duplicate rapid double-click submissions
const recentSupplierTxKeys = new Map();
const SUPPLIER_TX_IDEMPOTENCY_TTL_MS = 60 * 1000;

function acquireSupplierTxKey(key) {
    if (!key) return true;
    const now = Date.now();
    for (const [k, ts] of recentSupplierTxKeys.entries()) {
        if (now - ts > SUPPLIER_TX_IDEMPOTENCY_TTL_MS) recentSupplierTxKeys.delete(k);
    }
    if (recentSupplierTxKeys.has(key)) return false;
    recentSupplierTxKeys.set(key, now);
    return true;
}

// POST /api/fuel-suppliers/:id/transactions  &  POST /api/addFuelSupplierTransaction
exports.addFuelSupplierTransaction = async (req, res) => {
    let connection;
    let transactionStarted = false;
    const idempotencyKey = String(req.body?.idempotency_key || req.headers['x-idempotency-key'] || '').trim();
    if (idempotencyKey && !acquireSupplierTxKey(idempotencyKey)) {
        return res.status(409).json({
            success: false,
            message: 'Duplicate submission ignored — this transaction is already being processed.'
        });
    }
    try {
        const body = req.body || {};
        const supplierId = parsePositiveIntOrNull(req.params.id || body.fuel_supplier_id || body.supplier_id);
        const txType = String(body.transaction_type || '').trim().toUpperCase();
        const entryDate = normalizeEntryDate(body.entry_date);
        const {
            paymentMode,
            isAdvance,
            isBank,
            isValidPaymentMode,
            validationError,
            bankTransferType,
            hasExplicitTransferType,
            chequeNumber,
            transactionReference,
            referenceNo,
            effectiveReferenceNo,
            hasAccountInput,
            paymentAccountId
        } = normalizePaymentSelection(body);
        const notes = String(body.description || body.notes || '').trim();
        const auditUser = resolveAuditUser(req);
        const auditUserId = resolveAuditUserId(req);

        if (!supplierId) {
            return res.status(400).json({ success: false, message: 'Fuel supplier ID is required' });
        }
        if (!['PAYMENT', 'ADVANCE_PAYMENT', 'RECOVERY', 'PURCHASE'].includes(txType)) {
            return res.status(400).json({
                success: false,
                message: 'transaction_type must be one of PAYMENT, ADVANCE_PAYMENT, RECOVERY, PURCHASE'
            });
        }
        if (!isValidPaymentMode) {
            return res.status(400).json({
                success: false,
                message: validationError || 'Invalid payment mode'
            });
        }

        const amountParsed = parseNonNegativeAmount(body.amount ?? body.total_amount, 'Amount');
        if (!amountParsed.ok || amountParsed.value <= 0) {
            return res.status(400).json({ success: false, message: 'Transaction amount must be greater than 0' });
        }
        const amount = amountParsed.value;

        let purchasePaidAmt = 0;
        let purchaseAdvUsed = 0;
        if (txType === 'PURCHASE') {
            const paidParsed = parseNonNegativeAmount(body.paid_amount, 'Paid amount');
            if (!paidParsed.ok) {
                return res.status(400).json({ success: false, message: paidParsed.message });
            }
            const advUsedParsed = parseNonNegativeAmount(body.advance_used, 'Advance used');
            if (!advUsedParsed.ok) {
                return res.status(400).json({ success: false, message: advUsedParsed.message });
            }
            purchasePaidAmt = paidParsed.value;
            purchaseAdvUsed = advUsedParsed.value;
            if (round2(purchasePaidAmt + purchaseAdvUsed) > amount) {
                return res.status(400).json({
                    success: false,
                    message: 'Paid amount plus advance used cannot exceed total purchase amount'
                });
            }
        }

        const requiresCashOrBankMovement =
            (txType === 'PAYMENT' && !isAdvance)
            || txType === 'ADVANCE_PAYMENT'
            || txType === 'RECOVERY'
            || (txType === 'PURCHASE' && purchasePaidAmt > 0);

        if (isAdvance && txType !== 'PAYMENT') {
            return res.status(400).json({
                success: false,
                message: 'Settlement from Advance payment_mode is only valid for PAYMENT transactions'
            });
        }

        if (requiresCashOrBankMovement && isBank) {
            if (!paymentAccountId || paymentAccountId === 999999) {
                return res.status(400).json({
                    success: false,
                    message: hasAccountInput
                        ? `A valid active bank account (account_id) is required for ${paymentMode} payment mode`
                        : `Active bank account (account_id) is required for ${paymentMode} payment mode`
                });
            }
            if (bankTransferType === 'Cheque' && !(chequeNumber || referenceNo)) {
                return res.status(400).json({
                    success: false,
                    message: 'Cheque number (cheque_number) is required when bank_transfer_type is Cheque'
                });
            }
            if (hasExplicitTransferType && bankTransferType === 'Online Transfer' && !(transactionReference || referenceNo)) {
                return res.status(400).json({
                    success: false,
                    message: 'Transaction reference (transaction_reference) is required when bank_transfer_type is Online Transfer'
                });
            }
        }

        const txRefNo = (requiresCashOrBankMovement || isAdvance) ? effectiveReferenceNo : referenceNo;

        connection = await db.getConnection();
        await ensureFuelSuppliersSchema(connection);
        await connection.beginTransaction();
        transactionStarted = true;

        const [rows] = await connection.execute(
            `SELECT * FROM fuel_suppliers WHERE id = ? AND active = 1 FOR UPDATE`,
            [supplierId]
        );
        if (!rows || rows.length === 0) {
            await connection.rollback();
            transactionStarted = false;
            return res.status(404).json({ success: false, message: 'Active fuel supplier not found' });
        }
        const supplier = rows[0];

        const curCredit = round2(supplier.credit_balance);
        let nextAdvance = round2(supplier.advance_balance);
        let nextPayables = round2(supplier.payables_balance);
        let journalId = null;
        let ledgerId = null;

        const apAccId = await getOrCreateGlAccount(connection, '2000', 'Accounts Payable', 'LIABILITY', 'Current Liabilities', 'CREDIT');
        const supAdvAccId = await getOrCreateGlAccount(connection, '1400', 'Supplier Advances', 'ASSET', 'Current Assets', 'DEBIT');
        const refSuffix = txRefNo ? ` (${txRefNo})` : '';

        if (txType === 'PAYMENT') {
            if (isAdvance) {
                if (amount > nextAdvance) {
                    await connection.rollback();
                    transactionStarted = false;
                    return res.status(400).json({
                        success: false,
                        message: `Advance payment settlement (${amount.toFixed(2)}) exceeds available advance balance (${nextAdvance.toFixed(2)})`
                    });
                }
                if (amount > nextPayables) {
                    await connection.rollback();
                    transactionStarted = false;
                    return res.status(400).json({
                        success: false,
                        message: `Advance settlement (${amount.toFixed(2)}) exceeds current payables (${nextPayables.toFixed(2)})`
                    });
                }

                nextAdvance = round2(nextAdvance - amount);
                nextPayables = round2(nextPayables - amount);

                journalId = await postBalancedGlJournal(connection, {
                    entryDate,
                    description: notes || `Advance applied to Fuel Supplier ${supplier.name}${refSuffix}`,
                    moduleSource: 'FUEL_SUPPLIER_ADVANCE_SETTLE',
                    moduleLinkId: supplierId,
                    totalAmount: amount,
                    lines: [
                        { accountId: apAccId, debit: amount, credit: 0 },
                        { accountId: supAdvAccId, debit: 0, credit: amount }
                    ],
                    createdBy: auditUser
                });

                await connection.execute(
                    `UPDATE fuel_suppliers SET advance_balance = ?, payables_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
                    [nextAdvance, nextPayables, auditUserId, supplierId]
                );

                ledgerId = await insertSupplierLedgerRow(connection, {
                    fuel_supplier_id: supplierId,
                    transaction_type: 'PAYMENT',
                    reference_type: 'MANUAL_PAYMENT',
                    reference_no: txRefNo || null,
                    entry_date: entryDate,
                    description: notes || 'Payables settled from Advance Balance',
                    payment_mode: paymentMode,
                    payment_account_id: null,
                    debit_amount: amount,
                    credit_amount: 0,
                    advance_amount: -amount,
                    credit_balance_after: curCredit,
                    advance_balance_after: nextAdvance,
                    payables_balance_after: nextPayables,
                    gl_journal_id: journalId,
                    auditUserId
                });
            } else {
                const payableSettlement = round2(Math.min(amount, nextPayables));
                const excessAdvance = round2(amount - payableSettlement);
                nextPayables = round2(nextPayables - payableSettlement);
                nextAdvance = round2(nextAdvance + excessAdvance);

                const cashOrBankGlId = await recordCashOrBankMovement(connection, {
                    direction: 'OUT',
                    amount,
                    paymentMode,
                    bankTransferType,
                    paymentAccountId,
                    entryDate,
                    purpose: notes || `Payment to Fuel Supplier ${supplier.name}${refSuffix}`,
                    referenceNo: txRefNo,
                    auditUser
                });

                const lines = [];
                if (payableSettlement > 0) {
                    lines.push({ accountId: apAccId, debit: payableSettlement, credit: 0 });
                }
                if (excessAdvance > 0) {
                    lines.push({ accountId: supAdvAccId, debit: excessAdvance, credit: 0 });
                }
                lines.push({ accountId: cashOrBankGlId, debit: 0, credit: amount });

                journalId = await postBalancedGlJournal(connection, {
                    entryDate,
                    description: notes || `Payment to Fuel Supplier ${supplier.name}${refSuffix}`,
                    moduleSource: 'FUEL_SUPPLIER_PAYMENT',
                    moduleLinkId: supplierId,
                    totalAmount: amount,
                    lines,
                    createdBy: auditUser
                });

                await connection.execute(
                    `UPDATE fuel_suppliers SET advance_balance = ?, payables_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
                    [nextAdvance, nextPayables, auditUserId, supplierId]
                );

                ledgerId = await insertSupplierLedgerRow(connection, {
                    fuel_supplier_id: supplierId,
                    transaction_type: 'PAYMENT',
                    reference_type: 'MANUAL_PAYMENT',
                    reference_no: txRefNo || null,
                    entry_date: entryDate,
                    description: notes || (excessAdvance > 0
                        ? `Payment (${payableSettlement.toFixed(2)} AP + ${excessAdvance.toFixed(2)} Advance)`
                        : 'Payment to supplier'),
                    payment_mode: paymentMode,
                    payment_account_id: paymentAccountId,
                    debit_amount: payableSettlement,
                    credit_amount: 0,
                    advance_amount: excessAdvance,
                    credit_balance_after: curCredit,
                    advance_balance_after: nextAdvance,
                    payables_balance_after: nextPayables,
                    gl_journal_id: journalId,
                    auditUserId
                });
            }
        } else if (txType === 'ADVANCE_PAYMENT') {
            nextAdvance = round2(nextAdvance + amount);

            const cashOrBankGlId = await recordCashOrBankMovement(connection, {
                direction: 'OUT',
                amount,
                paymentMode,
                bankTransferType,
                paymentAccountId,
                entryDate,
                purpose: notes || `Advance Payment to Fuel Supplier ${supplier.name}${refSuffix}`,
                referenceNo: txRefNo,
                auditUser
            });

            journalId = await postBalancedGlJournal(connection, {
                entryDate,
                description: notes || `Advance Payment to Fuel Supplier ${supplier.name}${refSuffix}`,
                moduleSource: 'FUEL_SUPPLIER_ADVANCE',
                moduleLinkId: supplierId,
                totalAmount: amount,
                lines: [
                    { accountId: supAdvAccId, debit: amount, credit: 0 },
                    { accountId: cashOrBankGlId, debit: 0, credit: amount }
                ],
                createdBy: auditUser
            });

            await connection.execute(
                `UPDATE fuel_suppliers SET advance_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
                [nextAdvance, auditUserId, supplierId]
            );

            ledgerId = await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: supplierId,
                transaction_type: 'ADVANCE_PAYMENT',
                reference_type: 'PAYMENT',
                reference_no: txRefNo || null,
                entry_date: entryDate,
                description: notes || 'Advance paid to supplier',
                payment_mode: paymentMode,
                payment_account_id: paymentAccountId,
                debit_amount: 0,
                credit_amount: 0,
                advance_amount: amount,
                credit_balance_after: curCredit,
                advance_balance_after: nextAdvance,
                payables_balance_after: nextPayables,
                gl_journal_id: journalId,
                auditUserId
            });
        } else if (txType === 'RECOVERY') {
            if (amount > nextAdvance) {
                await connection.rollback();
                transactionStarted = false;
                return res.status(400).json({
                    success: false,
                    message: `Recovery amount (${amount.toFixed(2)}) cannot exceed supplier advance balance (${nextAdvance.toFixed(2)})`
                });
            }
            nextAdvance = round2(nextAdvance - amount);

            const cashOrBankGlId = await recordCashOrBankMovement(connection, {
                direction: 'IN',
                amount,
                paymentMode,
                bankTransferType,
                paymentAccountId,
                entryDate,
                purpose: notes || `Advance Recovery from Fuel Supplier ${supplier.name}${refSuffix}`,
                referenceNo: txRefNo,
                auditUser
            });

            journalId = await postBalancedGlJournal(connection, {
                entryDate,
                description: notes || `Advance Recovery from Fuel Supplier ${supplier.name}${refSuffix}`,
                moduleSource: 'FUEL_SUPPLIER_RECOVERY',
                moduleLinkId: supplierId,
                totalAmount: amount,
                lines: [
                    { accountId: cashOrBankGlId, debit: amount, credit: 0 },
                    { accountId: supAdvAccId, debit: 0, credit: amount }
                ],
                createdBy: auditUser
            });

            await connection.execute(
                `UPDATE fuel_suppliers SET advance_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
                [nextAdvance, auditUserId, supplierId]
            );

            ledgerId = await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: supplierId,
                transaction_type: 'RECOVERY',
                reference_type: 'RECOVERY',
                reference_no: txRefNo || null,
                entry_date: entryDate,
                description: notes || 'Advance refund / recovery received from supplier',
                payment_mode: paymentMode,
                payment_account_id: paymentAccountId,
                debit_amount: 0,
                credit_amount: 0,
                advance_amount: -amount,
                credit_balance_after: curCredit,
                advance_balance_after: nextAdvance,
                payables_balance_after: nextPayables,
                gl_journal_id: journalId,
                auditUserId
            });
        } else if (txType === 'PURCHASE') {
            if (purchaseAdvUsed > nextAdvance) {
                await connection.rollback();
                transactionStarted = false;
                return res.status(400).json({
                    success: false,
                    message: `Advance used (${purchaseAdvUsed.toFixed(2)}) exceeds available advance (${nextAdvance.toFixed(2)})`
                });
            }

            const payableAdded = round2(amount - purchasePaidAmt - purchaseAdvUsed);
            nextAdvance = round2(nextAdvance - purchaseAdvUsed);
            nextPayables = round2(nextPayables + payableAdded);

            const fuelTypeName = String(body.fuel_type || 'Petrol').trim();
            const invAccId = await resolveInventoryGlAccountId(connection, fuelTypeName);

            const lines = [{ accountId: invAccId, debit: amount, credit: 0 }];
            if (payableAdded > 0) {
                lines.push({ accountId: apAccId, debit: 0, credit: payableAdded });
            }
            if (purchaseAdvUsed > 0) {
                lines.push({ accountId: supAdvAccId, debit: 0, credit: purchaseAdvUsed });
            }
            if (purchasePaidAmt > 0) {
                const cashOrBankGlId = await recordCashOrBankMovement(connection, {
                    direction: 'OUT',
                    amount: purchasePaidAmt,
                    paymentMode,
                    bankTransferType,
                    paymentAccountId,
                    entryDate,
                    purpose: notes || `Purchase Payment to Fuel Supplier ${supplier.name}${refSuffix}`,
                    referenceNo: txRefNo,
                    auditUser
                });
                lines.push({ accountId: cashOrBankGlId, debit: 0, credit: purchasePaidAmt });
            }

            journalId = await postBalancedGlJournal(connection, {
                entryDate,
                description: notes || `Fuel Purchase from ${supplier.name}${refSuffix}`,
                moduleSource: 'FUEL_SUPPLIER_PURCHASE',
                moduleLinkId: supplierId,
                totalAmount: amount,
                lines,
                createdBy: auditUser
            });

            await connection.execute(
                `UPDATE fuel_suppliers SET advance_balance = ?, payables_balance = ?, mb = ?, md = NOW() WHERE id = ?`,
                [nextAdvance, nextPayables, auditUserId, supplierId]
            );

            ledgerId = await insertSupplierLedgerRow(connection, {
                fuel_supplier_id: supplierId,
                transaction_type: 'PURCHASE',
                reference_type: 'FUEL_SUPPLIER',
                reference_no: txRefNo || null,
                entry_date: entryDate,
                description: notes || `Fuel purchase (${fuelTypeName})`,
                payment_mode: payableAdded === 0
                    ? (purchasePaidAmt > 0 ? paymentMode : 'Advance')
                    : (purchasePaidAmt > 0 ? 'Partial' : 'Credit'),
                payment_account_id: purchasePaidAmt > 0 ? paymentAccountId : null,
                credit_amount: amount,
                debit_amount: purchasePaidAmt,
                advance_amount: purchaseAdvUsed > 0 ? -purchaseAdvUsed : 0,
                credit_balance_after: curCredit,
                advance_balance_after: nextAdvance,
                payables_balance_after: nextPayables,
                gl_journal_id: journalId,
                auditUserId
            });
        }

        const [updatedRows] = await connection.execute(
            `SELECT fs.*, COALESCE(c.name, '') AS company_name
             FROM fuel_suppliers fs
             LEFT JOIN company c ON fs.company_id = c.id AND c.active = 1
             WHERE fs.id = ? LIMIT 1`,
            [supplierId]
        );

        await connection.commit();
        transactionStarted = false;
        return res.status(200).json({
            success: true,
            message: 'Supplier transaction recorded successfully',
            ledger_id: ledgerId,
            gl_journal_id: journalId,
            supplier: formatSupplierRow(updatedRows[0])
        });
    } catch (err) {
        if (connection && transactionStarted) {
            try { await connection.rollback(); } catch (_) {}
        }
        console.error('Error recording fuel supplier transaction:', err);
        return res.status(err.statusCode || 500).json({
            success: false,
            message: err.statusCode ? err.message : 'Server Error',
            error: err.sqlMessage || err.message
        });
    } finally {
        if (connection) connection.release();
    }
};

// Sync retail_fuel_purchases record into fuel_suppliers & fuel_supplier_ledger without creating a duplicate GL journal
exports.syncRetailPurchaseToSupplierLedger = async (connection, {
    fuelSupplierId,
    purchaseId,
    referenceType,
    invoiceNo,
    fuelTypeName,
    total,
    paid,
    payable,
    entryDate,
    paymentAccountId,
    journalId,
    auditUser
}) => {
    const supplierId = Number(fuelSupplierId);
    if (!supplierId) return;

    await ensureFuelSuppliersSchema(connection);

    const [supRows] = await connection.execute(
        `SELECT * FROM fuel_suppliers WHERE id = ? AND active = 1 FOR UPDATE`,
        [supplierId]
    );
    if (!supRows || supRows.length === 0) {
        const err = new Error('Selected fuel supplier not found or inactive');
        err.statusCode = 404;
        throw err;
    }

    const sup = supRows[0];
    const resolvedRefType = referenceType || 'RETAIL_PURCHASE';
    const isMobileOil = resolvedRefType === 'MOBILE_OIL_PURCHASE';
    const totalAmt = round2(total);
    const paidAmt = round2(paid);
    const payableAmt = round2(payable);
    const curCredit = round2(sup.credit_balance);
    const curAdvance = round2(sup.advance_balance);
    const afterPurchasePayables = round2(round2(sup.payables_balance) + payableAmt);
    const auditUserId = parsePositiveIntOrNull(auditUser);

    if (payableAmt > 0) {
        await connection.execute(
            `UPDATE fuel_suppliers SET payables_balance = ?, mb = ?, md = NOW() WHERE id = ? `,
            [afterPurchasePayables, auditUserId, supplierId]
        );
    }

    await insertSupplierLedgerRow(connection, {
        fuel_supplier_id: supplierId,
        transaction_type: 'PURCHASE',
        reference_type: resolvedRefType,
        reference_id: purchaseId,
        reference_no: invoiceNo || null,
        entry_date: normalizeEntryDate(entryDate),
        description: `${isMobileOil ? 'Mobile Oil Purchase' : 'Fuel Purchase'} (${fuelTypeName || (isMobileOil ? 'Mobile Oil' : 'Fuel')})${invoiceNo ? ` - ${invoiceNo}` : ''}`,
        payment_mode: payableAmt === 0 ? 'Cash/Bank' : (paidAmt > 0 ? 'Partial' : 'Credit'),
        payment_account_id: paidAmt > 0 ? paymentAccountId : null,
        credit_amount: totalAmt,
        debit_amount: 0,
        advance_amount: 0,
        credit_balance_after: curCredit,
        advance_balance_after: curAdvance,
        payables_balance_after: round2(round2(sup.payables_balance) + totalAmt),
        gl_journal_id: journalId,
        auditUserId
    });

    if (paidAmt > 0) {
        await insertSupplierLedgerRow(connection, {
            fuel_supplier_id: supplierId,
            transaction_type: 'PAYMENT',
            reference_type: resolvedRefType,
            reference_id: purchaseId,
            reference_no: invoiceNo || null,
            entry_date: normalizeEntryDate(entryDate),
            description: `Upfront Purchase Payment${invoiceNo ? ` - ${invoiceNo}` : ''}`,
            payment_mode: Number(paymentAccountId) === 999999 ? 'Cash' : 'Bank',
            payment_account_id: paymentAccountId || null,
            credit_amount: 0,
            debit_amount: paidAmt,
            advance_amount: 0,
            credit_balance_after: curCredit,
            advance_balance_after: curAdvance,
            payables_balance_after: afterPurchasePayables,
            gl_journal_id: journalId,
            auditUserId
        });
    }
};

exports.ensureFuelSuppliersSchema = ensureFuelSuppliersSchema;
exports._resetSchemaCacheForTest = _resetSchemaCacheForTest;
exports.normalizePaymentSelection = normalizePaymentSelection;
exports.recordCashOrBankMovement = recordCashOrBankMovement;
