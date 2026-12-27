const db = require('../models/db');
const { resolveBankGlAccountId } = require('../helpers/glHelper');

/**
 * Resolve GL account IDs for expense debit (6000) and cash/bank credit (1000 or 1010/linked bank).
 */
async function resolveExpenseGlAccounts(connection, isBank, accountId) {
    const [expAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '6000' LIMIT 1`);
    let expAccId = expAcc.length > 0 ? expAcc[0].id : null;
    if (!expAccId) {
        const [newExp] = await connection.execute(`
            INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
            VALUES ('6000', 'Operating Expenses', 'EXPENSE', 'Operating Expenses', 'DEBIT')
        `);
        expAccId = newExp.insertId;
    }

    let creditAccId = null;
    if (isBank) {
        creditAccId = await resolveBankGlAccountId(connection, accountId || null);
    } else {
        const [cashAcc] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);
        if (cashAcc.length > 0) {
            creditAccId = cashAcc[0].id;
        } else {
            const [newCash] = await connection.execute(`
                INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance) 
                VALUES ('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT')
            `);
            creditAccId = newCash.insertId;
        }
    }

    return { expAccId, creditAccId };
}

function resolveAuditUser(req) {
    const b = req.body || {};
    return (
        b.MB ||
        b.CB ||
        b.userName ||
        b.username ||
        b.UserName ||
        b.createdBy ||
        b.modifiedBy ||
        'System'
    ).toString().trim() || 'System';
}

// Get all expenses (combines direct expenses + Daily Sales Entry daily_expenses without double-counting)
exports.getExpenses = async (req, res) => {
    try {
        const expense_type = req.query.expense_type; // 'BUSINESS' or 'PERSONAL'
        const dateFilter = String(req.query.date || '').trim().slice(0, 10);
        const pumpId = req.query.pump_id ? parseInt(req.query.pump_id, 10) : null;

        const expWhere = ['e.active = 1', '(t.active = 1 OR t.ID IS NULL)'];
        const expParams = [];
        if (expense_type && (expense_type === 'BUSINESS' || expense_type === 'PERSONAL')) {
            expWhere.push('ec.expense_type = ?');
            expParams.push(expense_type);
        }
        if (dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
            expWhere.push('DATE(e.expense_date) = ?');
            expParams.push(dateFilter);
        }

        const dailyWhere = ['de.Active = 1'];
        const dailyParams = [];
        if (expense_type && (expense_type === 'BUSINESS' || expense_type === 'PERSONAL')) {
            dailyWhere.push("COALESCE(ec.expense_type, 'BUSINESS') = ?");
            dailyParams.push(expense_type);
        }
        if (dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
            dailyWhere.push('DATE(dse.entry_date) = ?');
            dailyParams.push(dateFilter);
        }
        if (pumpId && pumpId > 0) {
            dailyWhere.push('dse.pump_id = ?');
            dailyParams.push(pumpId);
        }

        const query = `
            SELECT * FROM (
                SELECT
                    e.id,
                    e.category_id,
                    e.transaction_id,
                    e.amount,
                    DATE_FORMAT(e.expense_date, '%Y-%m-%d') AS expense_date,
                    e.description,
                    e.CD,
                    ec.name AS category_name,
                    COALESCE(ec.expense_type, 'BUSINESS') AS expense_type,
                    t.Purpose AS transaction_purpose,
                    t.AccountID,
                    t.cash_in_hand_id,
                    t.PaymentMode,
                    t.ReferenceNo,
                    'EXPENSE' AS source_type
                FROM expenses e
                LEFT JOIN expense_categories ec ON e.category_id = ec.id
                LEFT JOIN transactions t ON e.transaction_id = t.ID
                WHERE ${expWhere.join(' AND ')}

                UNION ALL

                SELECT
                    de.id,
                    de.expense_category AS category_id,
                    NULL AS transaction_id,
                    de.amount,
                    DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS expense_date,
                    de.Description AS description,
                    de.cd AS CD,
                    COALESCE(ec.name, 'Other') AS category_name,
                    COALESCE(ec.expense_type, 'BUSINESS') AS expense_type,
                    'Daily Sales Register (Cash)' AS transaction_purpose,
                    NULL AS AccountID,
                    de.cash_management_id AS cash_in_hand_id,
                    'Cash' AS PaymentMode,
                    NULL AS ReferenceNo,
                    'DAILY_SALES' AS source_type
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE ${dailyWhere.join(' AND ')}
            ) combined_expenses
            ORDER BY expense_date DESC, CD DESC
        `;

        const [rows] = await db.execute(query, [...expParams, ...dailyParams]);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching expenses:', err);
        res.status(500).json({
            message: 'Server Error',
            error: err.message
        });
    }
};

// Get single expense
exports.getExpense = async (req, res) => {
    try {
        const id = req.query.id;

        if (!id) {
            return res.status(400).json({ message: 'Expense ID is required' });
        }

        const query = `
            SELECT 
                e.id,
                e.category_id,
                e.transaction_id,
                e.amount,
                e.expense_date,
                e.description,
                e.CD,
                ec.name as category_name,
                ec.expense_type,
                t.Purpose as transaction_purpose,
                t.AccountID,
                t.cash_in_hand_id,
                t.PaymentMode,
                t.ReferenceNo
            FROM expenses e
            LEFT JOIN expense_categories ec ON e.category_id = ec.id
            LEFT JOIN transactions t ON e.transaction_id = t.ID
            WHERE e.active=1 and t.active=1e.id = ?
        `;
        const [rows] = await db.execute(query, [id]);

        if (rows.length === 0) {
            return res.status(404).json({ message: 'Expense not found' });
        }

        res.json(rows[0]);
    } catch (err) {
        console.error('Error fetching expense:', err);
        res.status(500).json({
            message: 'Server Error',
            error: err.message
        });
    }
};

// Get total expenses by type
exports.getTotalExpenses = async (req, res) => {
    try {
        const expense_type = req.query.expense_type; // 'BUSINESS' or 'PERSONAL'

        let query = `
            SELECT 
                COALESCE(SUM(e.amount), 0) as total
            FROM expenses e
            LEFT JOIN expense_categories ec ON e.category_id = ec.id 
        `;

        const params = [];
        if (expense_type && (expense_type === 'BUSINESS' || expense_type === 'PERSONAL')) {
            query += ' WHERE e.active=1 and ec.expense_type = ?';
            params.push(expense_type);
        }

        const [rows] = await db.execute(query, params);
        res.json({ total: parseFloat(rows[0]?.total || 0) });
    } catch (err) {
        console.error('Error fetching total expenses:', err);
        res.status(500).json({
            message: 'Server Error',
            error: err.message
        });
    }
};

// Add expense
exports.addExpense = async (req, res) => {
    try {
        const {
            category_id,
            amount,
            expense_date,
            description,
            account_head,
            AccountID,
            cash_in_hand_id,
            PaymentMode,
            ReferenceNo
        } = req.body;

        // Validation
        if (!category_id) {
            return res.status(400).json({ message: 'Category is required' });
        }
        if (!amount || amount <= 0) {
            return res.status(400).json({ message: 'Amount is required and must be greater than 0' });
        }
        if (!expense_date) {
            return res.status(400).json({ message: 'Expense date is required' });
        }
        if (!account_head || !['cash_in_hand', 'bank'].includes(account_head)) {
            return res.status(400).json({ message: 'Account head must be cash_in_hand or bank' });
        }
        if (account_head === 'bank' && !AccountID) {
            return res.status(400).json({ message: 'Account ID is required when account head is bank' });
        }
        if (account_head === 'bank' && !PaymentMode) {
            return res.status(400).json({ message: 'Payment mode is required when account head is bank' });
        }
        if (account_head === 'cash_in_hand' && !cash_in_hand_id) {
            return res.status(400).json({ message: 'Cash in hand ID is required when account head is cash_in_hand' });
        }

        const connection = await db.getConnection();
        const auditUser = resolveAuditUser(req);

        try {
            await connection.beginTransaction();

            // Get category name for transaction purpose
            const [categoryRows] = await connection.execute(
                'SELECT name FROM expense_categories WHERE id = ?',
                [category_id]
            );

            if (categoryRows.length === 0) {
                await connection.rollback();
                connection.release();
                return res.status(404).json({ message: 'Expense category not found' });
            }

            const categoryName = categoryRows[0].name;
            const transactionPurpose = categoryName;

            // Check balance before processing
            if (account_head === 'bank') {
                // Check account balance
                const [accountRows] = await connection.execute(
                    'SELECT Balance FROM accounts WHERE ID = ? AND active = 1',
                    [AccountID]
                );

                if (accountRows.length === 0) {
                    await connection.rollback();
                    connection.release();
                    return res.status(404).json({ message: 'Account not found or inactive' });
                }

                const currentBalance = parseFloat(accountRows[0].Balance) || 0;
                const expenseAmt = Number(amount) || 0;
                if (currentBalance < expenseAmt) {
                    await connection.rollback();
                    connection.release();
                    const roleStr = String(req.user?.role || req.session?.user?.role || req.body?.userRole || req.body?.role || '').trim().toLowerCase();
                    const isAdmin = roleStr === 'admin' || roleStr === 'superadmin' || roleStr === 'super admin';
                    return res.status(400).json({
                        message: isAdmin
                            ? `Insufficient balance in selected account. Available: ${currentBalance.toFixed(2)}, Required: ${expenseAmt.toFixed(2)}`
                            : 'Insufficient balance in selected account.'
                    });
                }
            } else if (account_head === 'cash_in_hand') {
                // Step 1: Check if there's already a row for the current date
                const expenseDateOnly = expense_date.split('T')[0]; // Get YYYY-MM-DD format
                const [existingDateRows] = await connection.execute(
                    `SELECT id FROM cash_in_hand 
                     WHERE DATE(created_at) = ? AND Active = 1
                     ORDER BY created_at ASC, id ASC
                     LIMIT 1`,
                    [expenseDateOnly]
                );

                // Step 2: If no row exists for current date, create opening balance row
                if (existingDateRows.length === 0) {
                    // Get balance from last active row (most recent record)
                    const [lastRow] = await connection.execute(
                        `SELECT balance FROM cash_in_hand 
                         WHERE Active = 1
                         ORDER BY created_at DESC, id DESC
                         LIMIT 1`
                    );

                    const lastBalance = lastRow.length > 0 ? parseFloat(lastRow[0].balance || 0) : 0;

                    // Create opening balance row: debit=0, credit=0, balance=last row balance
                    const openingBalanceQuery = `
                        INSERT INTO cash_in_hand (
                            purpose,
                            debit,
                            credit,
                            balance,
                            created_at,
                            CB,
                            MB
                        ) VALUES (?, 0, 0, ?, ?, ?, ?)
                    `;

                    await connection.execute(openingBalanceQuery, [
                        'Opening Balance',
                        lastBalance, // Balance = last row balance (just copy, no calculation)
                        expenseDateOnly + ' 00:00:00', // Set to start of day
                        auditUser,
                        auditUser
                    ]);
                }

                // Step 3: Get current balance from last active row (not calculation)
                const [lastBalanceRow] = await connection.execute(
                    `SELECT balance FROM cash_in_hand 
                     WHERE Active = 1
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1`
                );

                const currentBalance = lastBalanceRow.length > 0 ? parseFloat(lastBalanceRow[0].balance || 0) : 0;

                // Step 4: Check if balance is sufficient
                const expenseAmt = Number(amount) || 0;
                if (currentBalance < expenseAmt) {
                    await connection.rollback();
                    connection.release();
                    const roleStr = String(req.user?.role || req.session?.user?.role || req.body?.userRole || req.body?.role || '').trim().toLowerCase();
                    const isAdmin = roleStr === 'admin' || roleStr === 'superadmin' || roleStr === 'super admin';
                    return res.status(400).json({
                        message: isAdmin
                            ? `Insufficient balance in selected account. Available: ${currentBalance.toFixed(2)}, Required: ${expenseAmt.toFixed(2)}`
                            : 'Insufficient balance in selected account.'
                    });
                }
            }

            let cashInHandRecordId = null;

            // If cash in hand, insert into cash_in_hand table first to get the ID
            if (account_head === 'cash_in_hand') {
                // Get previous active row's balance (not calculation)
                const [previousBalanceRow] = await connection.execute(
                    `SELECT balance FROM cash_in_hand 
                     WHERE Active = 1
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1`
                );

                const previousBalance = previousBalanceRow.length > 0 ? parseFloat(previousBalanceRow[0].balance || 0) : 0;
                const newBalance = previousBalance - amount; // Balance = Previous balance - expense amount

                // Insert into cash_in_hand table with debit (expense amount)
                const cashInHandQuery = `
                    INSERT INTO cash_in_hand (
                        purpose,
                        debit,
                        credit,
                        balance,
                        created_at,
                        CB,
                        MB
                    ) VALUES (?, ?, 0, ?, NOW(), ?, ?)
                `;

                const [cashInHandResult] = await connection.execute(cashInHandQuery, [
                    transactionPurpose,
                    amount, // Debit = expense amount from UI
                    newBalance, // Balance = Previous row balance - expense amount
                    auditUser,
                    auditUser
                ]);

                cashInHandRecordId = cashInHandResult.insertId;
            }

            // Insert into transactions table
            // For expenses: Debit = amount (money going out)
            const transactionQuery = `
                INSERT INTO transactions (
                    AccountID,
                    cash_in_hand_id,
                    Purpose,
                    Debit,
                    Credit,
                    Date,
                    PaymentMode,
                    ReferenceNo,
                    active
                ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 1)
            `;

            const [transactionResult] = await connection.execute(transactionQuery, [
                account_head === 'bank' ? AccountID : null,
                account_head === 'cash_in_hand' ? cashInHandRecordId : null,
                transactionPurpose,
                amount, // Debit = amount (money paid out)
                expense_date,
                account_head === 'bank' ? PaymentMode : null,
                account_head === 'bank' ? (ReferenceNo || null) : null
            ]);

            const transactionID = transactionResult.insertId;

            // Update account balance if bank
            if (account_head === 'bank') {
                const [accountRows] = await connection.execute(
                    'SELECT Balance FROM accounts WHERE ID = ? AND active = 1',
                    [AccountID]
                );
                const currentBalance = parseFloat(accountRows[0].Balance) || 0;
                const newBalance = currentBalance - amount; // Debit reduces balance

                await connection.execute(
                    'UPDATE accounts SET Balance = ?, MB = ?, MD = NOW() WHERE ID = ?',
                    [newBalance, auditUser, AccountID]
                );
            }

            // Insert into expenses table
            const expenseQuery = `
                INSERT INTO expenses (
                    category_id,
                    transaction_id,
                    amount,
                    expense_date,
                    description,
                    CB,
                    MB,
                    CD,
                    active
                ) VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), 1)
            `;

            const [expenseResult] = await connection.execute(expenseQuery, [
                category_id,
                transactionID,
                amount,
                expense_date,
                description || null,
                auditUser,
                auditUser
            ]);

            // GL Entry for Standalone Expense
            const expenseAmount = Number(amount) || 0;
            const expenseDate = expense_date ? expense_date.toString().substring(0, 10) : new Date().toISOString().substring(0, 10);

            if (expenseAmount > 0) {
                // 1. Create Journal Header
                const [journal] = await connection.execute(`
                    INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
                    VALUES (?, ?, 'EXPENSE', ?, ?)
                `, [expenseDate, description || categoryName || 'Operating Expense', expenseAmount, auditUser]);
                const journalId = journal.insertId;

                // 2. Get Account IDs
                const { expAccId, creditAccId } = await resolveExpenseGlAccounts(
                    connection,
                    account_head === 'bank',
                    AccountID
                );

                if (expAccId && creditAccId) {
                    // Debit Expense (6000)
                    await connection.execute(`
                        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
                        VALUES (?, ?, ?, 0)
                    `, [journalId, expAccId, expenseAmount]);

                    // Credit Cash (1000) or Bank
                    await connection.execute(`
                        INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
                        VALUES (?, ?, 0, ?)
                    `, [journalId, creditAccId, expenseAmount]);
                }
            }

            await connection.commit();
            connection.release();

            res.json({
                message: 'Expense added successfully',
                id: expenseResult.insertId,
                transaction_id: transactionID
            });

        } catch (err) {
            await connection.rollback();
            connection.release();
            throw err;
        }

    } catch (err) {
        console.error('Error adding expense:', err);
        res.status(500).json({
            message: 'Server Error',
            error: err.message
        });
    }
};

// Update expense
exports.updateExpense = async (req, res) => {
    try {
        const {
            id,
            category_id,
            amount,
            expense_date,
            description,
            account_head,
            AccountID,
            cash_in_hand_id,
            PaymentMode,
            ReferenceNo
        } = req.body;

        // Validation
        if (!id) {
            return res.status(400).json({ message: 'Expense ID is required' });
        }
        if (!category_id) {
            return res.status(400).json({ message: 'Category is required' });
        }
        if (!amount || amount <= 0) {
            return res.status(400).json({ message: 'Amount is required and must be greater than 0' });
        }
        if (!expense_date) {
            return res.status(400).json({ message: 'Expense date is required' });
        }
        if (!account_head || !['cash_in_hand', 'bank'].includes(account_head)) {
            return res.status(400).json({ message: 'Account head must be cash_in_hand or bank' });
        }
        if (account_head === 'bank' && !AccountID) {
            return res.status(400).json({ message: 'Account ID is required when account head is bank' });
        }
        if (account_head === 'bank' && !PaymentMode) {
            return res.status(400).json({ message: 'Payment mode is required when account head is bank' });
        }
        if (account_head === 'cash_in_hand' && !cash_in_hand_id) {
            return res.status(400).json({ message: 'Cash in hand ID is required when account head is cash_in_hand' });
        }

        const connection = await db.getConnection();
        const auditUser = resolveAuditUser(req);

        try {
            await connection.beginTransaction();

            // Get existing expense
            const [expenseRows] = await connection.execute(
                'SELECT transaction_id FROM expenses WHERE id = ?',
                [id]
            );

            if (expenseRows.length === 0) {
                await connection.rollback();
                connection.release();
                return res.status(404).json({ message: 'Expense not found' });
            }

            const transactionID = expenseRows[0].transaction_id;

            // Get existing transaction
            const [transactionRows] = await connection.execute(
                'SELECT AccountID, cash_in_hand_id, Debit, Credit FROM transactions WHERE ID = ?',
                [transactionID]
            );

            if (transactionRows.length === 0) {
                await connection.rollback();
                connection.release();
                return res.status(404).json({ message: 'Transaction not found' });
            }

            const oldTransaction = transactionRows[0];
            const oldAmount = parseFloat(oldTransaction.Debit || oldTransaction.Credit || 0);
            const oldAccountID = oldTransaction.AccountID;
            const oldCashInHandId = oldTransaction.cash_in_hand_id;

            // Reverse old transaction
            if (oldAccountID) {
                // Reverse bank account balance
                const [accountRows] = await connection.execute(
                    'SELECT Balance FROM accounts WHERE ID = ? AND active = 1',
                    [oldAccountID]
                );
                if (accountRows.length > 0) {
                    const currentBalance = parseFloat(accountRows[0].Balance) || 0;
                    const newBalance = currentBalance + oldAmount; // Add back the old amount
                    await connection.execute(
                        'UPDATE accounts SET Balance = ?, MB = ?, MD = NOW() WHERE ID = ?',
                        [newBalance, auditUser, oldAccountID]
                    );
                }
            } else if (oldCashInHandId) {
                // Reverse cash in hand - delete the old cash_in_hand record
                await connection.execute(
                    'UPDATE cash_in_hand SET Active = 0, MB = ?, MD = NOW() WHERE id = ? AND Active = 1',
                    [auditUser, oldCashInHandId]
                );
            }

            // Get category name for transaction purpose
            const [categoryRows] = await connection.execute(
                'SELECT name FROM expense_categories WHERE id = ?',
                [category_id]
            );

            if (categoryRows.length === 0) {
                await connection.rollback();
                connection.release();
                return res.status(404).json({ message: 'Expense category not found' });
            }

            const categoryName = categoryRows[0].name;
            const transactionPurpose = categoryName;

            // Check balance before processing
            if (account_head === 'bank') {
                const [accountRows] = await connection.execute(
                    'SELECT Balance FROM accounts WHERE ID = ? AND active = 1',
                    [AccountID]
                );

                if (accountRows.length === 0) {
                    await connection.rollback();
                    connection.release();
                    return res.status(404).json({ message: 'Account not found or inactive' });
                }

                const currentBalance = parseFloat(accountRows[0].Balance) || 0;
                const expenseAmt = Number(amount) || 0;
                if (currentBalance < expenseAmt) {
                    await connection.rollback();
                    connection.release();
                    const roleStr = String(req.user?.role || req.session?.user?.role || req.body?.userRole || req.body?.role || '').trim().toLowerCase();
                    const isAdmin = roleStr === 'admin' || roleStr === 'superadmin' || roleStr === 'super admin';
                    return res.status(400).json({
                        message: isAdmin
                            ? `Insufficient balance in selected account. Available: ${currentBalance.toFixed(2)}, Required: ${expenseAmt.toFixed(2)}`
                            : 'Insufficient balance in selected account.'
                    });
                }
            } else if (account_head === 'cash_in_hand') {
                // Step 1: Check if there's already a row for the current date
                const expenseDateOnly = expense_date.split('T')[0]; // Get YYYY-MM-DD format
                const [existingDateRows] = await connection.execute(
                    `SELECT id FROM cash_in_hand 
                     WHERE DATE(created_at) = ? AND Active = 1
                     ORDER BY created_at ASC, id ASC
                     LIMIT 1`,
                    [expenseDateOnly]
                );

                // Step 2: If no row exists for current date, create opening balance row
                if (existingDateRows.length === 0) {
                    // Get balance from last active row (most recent record)
                    const [lastRow] = await connection.execute(
                        `SELECT balance FROM cash_in_hand 
                         WHERE Active = 1
                         ORDER BY created_at DESC, id DESC
                         LIMIT 1`
                    );

                    const lastBalance = lastRow.length > 0 ? parseFloat(lastRow[0].balance || 0) : 0;

                    // Create opening balance row: debit=0, credit=0, balance=last row balance
                    const openingBalanceQuery = `
                        INSERT INTO cash_in_hand (
                            purpose,
                            debit,
                            credit,
                            balance,
                            created_at,
                            CB,
                            MB
                        ) VALUES (?, 0, 0, ?, ?, ?, ?)
                    `;

                    await connection.execute(openingBalanceQuery, [
                        'Opening Balance',
                        lastBalance, // Balance = last row balance (just copy, no calculation)
                        expenseDateOnly + ' 00:00:00', // Set to start of day
                        auditUser,
                        auditUser
                    ]);
                }

                // Step 3: Get current balance from last active row (not calculation)
                const [lastBalanceRow] = await connection.execute(
                    `SELECT balance FROM cash_in_hand 
                     WHERE Active = 1
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1`
                );

                const currentBalance = lastBalanceRow.length > 0 ? parseFloat(lastBalanceRow[0].balance || 0) : 0;

                // Step 4: Check if balance is sufficient
                const expenseAmt = Number(amount) || 0;
                if (currentBalance < expenseAmt) {
                    await connection.rollback();
                    connection.release();
                    const roleStr = String(req.user?.role || req.session?.user?.role || req.body?.userRole || req.body?.role || '').trim().toLowerCase();
                    const isAdmin = roleStr === 'admin' || roleStr === 'superadmin' || roleStr === 'super admin';
                    return res.status(400).json({
                        message: isAdmin
                            ? `Insufficient balance in selected account. Available: ${currentBalance.toFixed(2)}, Required: ${expenseAmt.toFixed(2)}`
                            : 'Insufficient balance in selected account.'
                    });
                }
            }

            let newCashInHandRecordId = null;

            // If cash in hand, insert new cash_in_hand record
            if (account_head === 'cash_in_hand') {
                // Get previous active row's balance (not calculation)
                const [previousBalanceRow] = await connection.execute(
                    `SELECT balance FROM cash_in_hand 
                     WHERE Active = 1
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1`
                );

                const previousBalance = previousBalanceRow.length > 0 ? parseFloat(previousBalanceRow[0].balance || 0) : 0;
                const newBalance = previousBalance - amount; // Balance = Previous balance - expense amount

                // Insert into cash_in_hand table with debit (expense amount)
                const cashInHandQuery = `
                    INSERT INTO cash_in_hand (
                        purpose,
                        debit,
                        credit,
                        balance,
                        created_at,
                        CB,
                        MB
                    ) VALUES (?, ?, 0, ?, NOW(), ?, ?)
                `;

                const [cashInHandResult] = await connection.execute(cashInHandQuery, [
                    transactionPurpose,
                    amount, // Debit = expense amount from UI
                    newBalance, // Balance = Previous row balance - expense amount
                    auditUser,
                    auditUser
                ]);

                newCashInHandRecordId = cashInHandResult.insertId;
            }

            // Update transaction
            const transactionQuery = `
                UPDATE transactions
                SET AccountID = ?,
                    cash_in_hand_id = ?,
                    Purpose = ?,
                    Debit = ?,
                    Credit = 0,
                    Date = ?,
                    PaymentMode = ?,
                    ReferenceNo = ?
                WHERE ID = ?
            `;

            await connection.execute(transactionQuery, [
                account_head === 'bank' ? AccountID : null,
                account_head === 'cash_in_hand' ? newCashInHandRecordId : null,
                transactionPurpose,
                amount,
                expense_date,
                account_head === 'bank' ? PaymentMode : null,
                account_head === 'bank' ? (ReferenceNo || null) : null,
                transactionID
            ]);

            // Update account balance if bank
            if (account_head === 'bank') {
                const [accountRows] = await connection.execute(
                    'SELECT Balance FROM accounts WHERE ID = ? AND active = 1',
                    [AccountID]
                );
                const currentBalance = parseFloat(accountRows[0].Balance) || 0;
                const newBalance = currentBalance - amount; // Debit reduces balance

                await connection.execute(
                    'UPDATE accounts SET Balance = ?, MB = ?, MD = NOW() WHERE ID = ?',
                    [newBalance, auditUser, AccountID]
                );
            }

            // Update expense
            const expenseQuery = `
                UPDATE expenses
                SET category_id = ?,
                    amount = ?,
                    expense_date = ?,
                    description = ?,
                    MB = ?,
                    MD = NOW()
                WHERE id = ?
            `;

            await connection.execute(expenseQuery, [
                category_id,
                amount,
                expense_date,
                description || null,
                auditUser,
                id
            ]);

            // GL Entry for Expense Update / Adjustment
            const newAmount = Number(amount) || 0;
            const expenseDiff = Math.round((newAmount - oldAmount) * 100) / 100;
            if (expenseDiff !== 0) {
                const absDiff = Math.abs(expenseDiff);
                const expenseDateOnly = expense_date ? expense_date.toString().substring(0, 10) : new Date().toISOString().substring(0, 10);
                const desc = expenseDiff > 0
                    ? `Operating Expense Adjustment (Increase) - ${description || transactionPurpose || 'Expense'}`
                    : `Operating Expense Adjustment (Decrease) - ${description || transactionPurpose || 'Expense'}`;

                const [adjJournal] = await connection.execute(`
                    INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
                    VALUES (?, ?, 'EXPENSE_ADJUSTMENT', ?, ?)
                `, [expenseDateOnly, desc, absDiff, auditUser]);
                const adjJournalId = adjJournal.insertId;

                const { expAccId, creditAccId } = await resolveExpenseGlAccounts(
                    connection,
                    account_head === 'bank',
                    AccountID
                );

                if (expAccId && creditAccId) {
                    if (expenseDiff > 0) {
                        // Expense increased: Debit Expense (6000), Credit Cash/Bank
                        await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`, [adjJournalId, expAccId, absDiff]);
                        await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`, [adjJournalId, creditAccId, absDiff]);
                    } else {
                        // Expense decreased: Debit Cash/Bank, Credit Expense (6000)
                        await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`, [adjJournalId, creditAccId, absDiff]);
                        await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`, [adjJournalId, expAccId, absDiff]);
                    }
                }
            }

            await connection.commit();
            connection.release();

            res.json({
                message: 'Expense updated successfully'
            });

        } catch (err) {
            await connection.rollback();
            connection.release();
            throw err;
        }

    } catch (err) {
        console.error('Error updating expense:', err);
        res.status(500).json({
            message: 'Server Error',
            error: err.message
        });
    }
};

// Delete expense
exports.deleteExpense = async (req, res) => {
    try {
        // Check both query params and body for ID (frontend sends in body for DELETE)
        const id = req.query.id || req.body?.id;

        if (!id) {
            return res.status(400).json({ message: 'Expense ID is required' });
        }

        const connection = await db.getConnection();
        const auditUser = resolveAuditUser(req);

        try {
            await connection.beginTransaction();

            // Get expense with transaction
            const [expenseRows] = await connection.execute(
                'SELECT transaction_id FROM expenses WHERE id = ?',
                [id]
            );

            if (expenseRows.length === 0) {
                await connection.rollback();
                connection.release();
                return res.status(404).json({ message: 'Expense not found' });
            }

            const transactionID = expenseRows[0].transaction_id;

            // Get transaction details
            const [transactionRows] = await connection.execute(
                'SELECT AccountID, cash_in_hand_id, Debit, Credit FROM transactions WHERE ID = ?',
                [transactionID]
            );

            if (transactionRows.length > 0) {
                const transaction = transactionRows[0];
                const amount = parseFloat(transaction.Debit || transaction.Credit || 0);

                // Reverse transaction - add back to balance
                if (transaction.AccountID) {
                    // Reverse bank account balance
                    const [accountRows] = await connection.execute(
                        'SELECT Balance FROM accounts WHERE ID = ? AND active = 1',
                        [transaction.AccountID]
                    );
                    if (accountRows.length > 0) {
                        const currentBalance = parseFloat(accountRows[0].Balance) || 0;
                        const newBalance = currentBalance + amount; // Add back the amount
                        await connection.execute(
                            'UPDATE accounts SET Balance = ?, MB = ?, MD = NOW() WHERE ID = ?',
                            [newBalance, auditUser, transaction.AccountID]
                        );
                    }
                } else if (transaction.cash_in_hand_id) {
                    // Get cash_in_hand record details
                    const [cashInHandRows] = await connection.execute(
                        'SELECT id, debit, credit, balance, created_at FROM cash_in_hand WHERE id = ? AND Active = 1',
                        [transaction.cash_in_hand_id]
                    );

                    if (cashInHandRows.length > 0) {
                        const cashInHandRecord = cashInHandRows[0];
                        const deletedAmount = parseFloat(cashInHandRecord.debit || cashInHandRecord.credit || 0);
                        const deletedRecordId = cashInHandRecord.id;
                        const deletedCreatedAt = cashInHandRecord.created_at;

                        // Set Active=0 for the cash_in_hand record
                        await connection.execute(
                            'UPDATE cash_in_hand SET Active = 0, MB = ?, MD = NOW() WHERE id = ?',
                            [auditUser, deletedRecordId]
                        );

                        // Recalculate balances for all subsequent records
                        // Get all records that were created after this one (or have higher id)
                        const [subsequentRows] = await connection.execute(
                            `SELECT id, debit, credit, balance FROM cash_in_hand 
                             WHERE Active = 1 
                             AND (created_at > ? OR (created_at = ? AND id > ?))
                             ORDER BY created_at ASC, id ASC`,
                            [deletedCreatedAt, deletedCreatedAt, deletedRecordId]
                        );

                        // Recalculate balances: add back the deleted amount to all subsequent records
                        for (const record of subsequentRows) {
                            const currentBalance = parseFloat(record.balance || 0);
                            const newBalance = currentBalance + deletedAmount; // Add back the deleted amount

                            await connection.execute(
                                'UPDATE cash_in_hand SET balance = ?, MB = ?, MD = NOW() WHERE id = ?',
                                [newBalance, auditUser, record.id]
                            );
                        }
                    }
                }

                // Delete transaction
                await connection.execute(
                    'UPDATE transactions SET Active = 0 WHERE ID = ?',
                    [transactionID]
                );
            }

            // Delete expense
            await connection.execute(
                'UPDATE expenses SET Active = 0, MB = ?, MD = NOW() WHERE ID = ?',
                [auditUser, id]
            );

            // GL Entry for Expense Reversal (Deletion)
            if (amount > 0) {
                const [delJournal] = await connection.execute(`
                    INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB) 
                    VALUES (CURDATE(), 'Operating Expense Reversal (Deleted)', 'EXPENSE_ADJUSTMENT', ?, ?)
                `, [amount, auditUser]);
                const delJournalId = delJournal.insertId;

                const { expAccId, creditAccId } = await resolveExpenseGlAccounts(
                    connection,
                    Boolean(transaction.AccountID),
                    transaction.AccountID
                );

                if (expAccId && creditAccId) {
                    // Reversal: Debit Cash/Bank, Credit Expense (6000)
                    await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`, [delJournalId, creditAccId, amount]);
                    await connection.execute(`INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`, [delJournalId, expAccId, amount]);
                }
            }

            await connection.commit();
            connection.release();

            res.json({
                message: 'Expense deleted successfully'
            });

        } catch (err) {
            await connection.rollback();
            connection.release();
            throw err;
        }

    } catch (err) {
        console.error('Error deleting expense:', err);
        res.status(500).json({
            message: 'Server Error',
            error: err.message
        });
    }
};

