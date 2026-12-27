const db = require('../models/db');

// Get all fuel station customers
exports.getFuelStationCustomers = async (req, res) => {
    try {
        const query = `SELECT * FROM fuel_station_customer WHERE Active = 1 ORDER BY customer_name`;
        const [rows] = await db.execute(query);
        console.log('Fetched fuel station customers:', rows);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching fuel station customers:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

exports.getLocalCustomers = async (req, res) => {
    try {
        const query = `
            SELECT
                fsc.*,
                ROUND(COALESCE(cs.total_purchased, 0), 2) AS totalPurchased,
                ROUND(COALESCE(rec.total_received, 0), 2) AS totalReceived,
                ROUND(GREATEST(0, COALESCE(rec.total_received, 0) - (COALESCE(fsc.Previous_Dues, 0) + COALESCE(cs.total_purchased, 0))), 2) AS creditAdvance2100
            FROM fuel_station_customer fsc
            LEFT JOIN (
                SELECT fuel_station_customer_id, COALESCE(SUM(total_amount), 0) AS total_purchased
                FROM credit_sales
                WHERE Active = 1
                GROUP BY fuel_station_customer_id
            ) cs ON cs.fuel_station_customer_id = fsc.customer_id
            LEFT JOIN (
                SELECT customer_id, COALESCE(SUM(amount), 0) AS total_received
                FROM fuel_station_customer_recoveries
                WHERE Active = 1
                GROUP BY customer_id
            ) rec ON rec.customer_id = fsc.customer_id
            WHERE fsc.Active = 1
            ORDER BY fsc.customer_name
        `;
        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching local customers:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get single fuel station customer by ID
exports.getFuelStationCustomer = async (req, res) => {
    try {
        const customerId = req.query.customer_id;
        if (!customerId) {
            return res.status(400).json({ message: 'Customer ID is required' });
        }

        const query = `
            SELECT 
                customer_id,
                customer_name,
                phone_number,
                customer_type,
                COALESCE(Previous_Dues, 0) AS Previous_Dues,
                CB,
                CD,
                MB,
                MD,
                Active
            FROM fuel_station_customer
            WHERE customer_id = ? AND Active = 1
        `;
        const [rows] = await db.execute(query, [customerId]);

        if (rows.length === 0) {
            return res.status(404).json({ message: 'Fuel station customer not found' });
        }

        res.json(rows[0]);
    } catch (err) {
        console.error('Error fetching fuel station customer:', err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// Add new fuel station customer
exports.addFuelStationCustomer = async (req, res) => {
    try {
        const {
            customer_name,
            phone_number,
            customer_type,
            Previous_Dues
        } = req.body;

        if (!customer_name || !customer_name.trim()) {
            return res.status(400).json({ message: 'Customer name is required' });
        }
        if (!customer_type || !customer_type.trim()) {
            return res.status(400).json({ message: 'Customer type is required' });
        }

        const normalizedPhone = phone_number && String(phone_number).trim()
            ? String(phone_number).trim()
            : null;

        if (normalizedPhone) {
            // Validate phone number (11 digits) only when provided
            const phoneDigits = normalizedPhone.replace(/\D/g, '');
            if (phoneDigits.length !== 11) {
                return res.status(400).json({ message: 'Phone number must be exactly 11 digits' });
            }

            // Check for duplicate phone number
            const checkPhoneQuery = `
                SELECT customer_id FROM fuel_station_customer 
                WHERE phone_number = ? AND Active = 1
            `;
            const [existingPhone] = await db.execute(checkPhoneQuery, [normalizedPhone]);

            if (existingPhone.length > 0) {
                return res.status(400).json({
                    message: 'Customer with this phone number already exists'
                });
            }
        }

        const CB = req.body.CB || 'System';
        if (!CB) {
            return res.status(400).json({ message: 'CB (Created By - username) is required' });
        }
        const MB = req.body.MB || CB;

        const query = `
            INSERT INTO fuel_station_customer (
                customer_name, phone_number, customer_type, Previous_Dues,
                Active, CB, CD, MB, MD
            ) 
            VALUES (?, ?, ?, ?, 1, ?, NOW(), ?, NOW())
        `;

        const [result] = await db.execute(query, [
            customer_name.trim(),
            normalizedPhone,
            customer_type.trim(),
            Previous_Dues || 0,
            CB,
            MB
        ]);

        res.json({
            message: 'Fuel station customer added successfully',
            customer_id: result.insertId
        });
    } catch (err) {
        console.error('Error adding fuel station customer:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.status(500).json({ message: 'fuel_station_customer table does not exist. Please create the table first.' });
        } else if (err.code === 'ER_DUP_ENTRY') {
            res.status(400).json({ message: 'Duplicate entry. Customer with this phone number already exists.' });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

const round2 = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

async function ensureGlAccount(connection, code, name, type, group, normalBalance) {
    const [rows] = await connection.execute(
        `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
        [code]
    );
    if (rows.length > 0) return Number(rows[0].id);
    const [res] = await connection.execute(
        `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance, active)
         VALUES (?, ?, ?, ?, ?, 1)`,
        [code, name, type, group, normalBalance]
    );
    return Number(res.insertId);
}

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
        throw new Error(
            `GL balance check failed on journal #${bad[0].id} (Dr ${bad[0].total_debit} != Cr ${bad[0].total_credit}). Transaction rolled back.`
        );
    }
}

async function ensureOpeningDuesAuditTable(connection) {
    await connection.execute(`
        CREATE TABLE IF NOT EXISTS customer_opening_dues_audit (
            id INT AUTO_INCREMENT PRIMARY KEY,
            customer_id INT NOT NULL,
            customer_name VARCHAR(150) NULL,
            old_value DECIMAL(14,2) NOT NULL DEFAULT 0.00,
            new_value DECIMAL(14,2) NOT NULL DEFAULT 0.00,
            delta DECIMAL(14,2) NOT NULL DEFAULT 0.00,
            reason VARCHAR(500) NOT NULL,
            gl_journal_id INT NULL,
            changed_by VARCHAR(100) NOT NULL,
            changed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_coda_customer (customer_id, changed_at)
        )
    `);
}

// Get activity summary for a fuel station customer (used by Edit Customer modal warning)
exports.getFuelStationCustomerActivitySummary = async (req, res) => {
    try {
        const customerId = parseInt(req.query.customer_id || req.params.id, 10);
        if (!customerId || customerId <= 0) {
            return res.status(400).json({ message: 'Valid customer_id is required' });
        }

        const [[cust]] = await db.execute(
            `SELECT customer_id, customer_name, COALESCE(Previous_Dues, 0) AS previous_dues
             FROM fuel_station_customer WHERE customer_id = ? LIMIT 1`,
            [customerId]
        );
        if (!cust) {
            return res.status(404).json({ message: 'Fuel station customer not found' });
        }

        const [[salesRow]] = await db.execute(
            `SELECT COUNT(*) AS cnt, COALESCE(SUM(total_amount), 0) AS total_purchased
             FROM credit_sales
             WHERE fuel_station_customer_id = ? AND Active = 1`,
            [customerId]
        );

        const [[recRow]] = await db.execute(
            `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total_received
             FROM fuel_station_customer_recoveries
             WHERE customer_id = ? AND Active = 1`,
            [customerId]
        );

        const [[ledgerRow]] = await db.execute(
            `SELECT COUNT(*) AS cnt
             FROM customer_ledger
             WHERE customer_id = ? AND Active = 1`,
            [customerId]
        );

        const previousDues = round2(cust.previous_dues);
        const totalPurchased = round2(salesRow?.total_purchased || 0);
        const totalReceived = round2(recRow?.total_received || 0);
        const netBalance = round2(previousDues + totalPurchased - totalReceived);
        const recoveryCount = Number(recRow?.cnt || 0);
        const ledgerCount = Number(ledgerRow?.cnt || 0);
        const purchaseCount = Number(salesRow?.cnt || 0);

        return res.json({
            customer_id: customerId,
            customer_name: cust.customer_name,
            previousDues,
            openingBalance: previousDues,
            totalPurchased,
            totalReceived,
            netBalance,
            recoveryCount,
            ledgerCount,
            purchaseCount,
            hasActivity: recoveryCount > 0 || ledgerCount > 0 || purchaseCount > 0
        });
    } catch (err) {
        console.error('Error in getFuelStationCustomerActivitySummary:', err);
        return res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// Update fuel station customer (transactional with Opening Dues GL sync + audit trail)
exports.updateFuelStationCustomer = async (req, res) => {
    let connection;
    try {
        const {
            customer_id,
            customer_name,
            phone_number,
            customer_type,
            Previous_Dues,
            Active,
            active,
            reason,
            previous_dues_reason
        } = req.body;

        if (!customer_id) {
            return res.status(400).json({ message: 'Customer ID is required' });
        }
        if (!customer_name || !customer_name.trim()) {
            return res.status(400).json({ message: 'Customer name is required' });
        }
        if (!phone_number || !phone_number.trim()) {
            return res.status(400).json({ message: 'Phone number is required' });
        }
        if (!customer_type || !customer_type.trim()) {
            return res.status(400).json({ message: 'Customer type is required' });
        }

        // Validate phone number (11 digits)
        const phoneDigits = phone_number.replace(/\D/g, '');
        if (phoneDigits.length !== 11) {
            return res.status(400).json({ message: 'Phone number must be exactly 11 digits' });
        }

        const activeValue = Active !== undefined ? Active : (active !== undefined ? active : 1);
        const MB = String(req.body.MB || 'System').trim();
        if (!MB) {
            return res.status(400).json({ message: 'MB (Modified By - username) is required' });
        }

        connection = await db.getConnection();
        await connection.beginTransaction();

        // Check for duplicate phone number (excluding current record)
        const [existingPhone] = await connection.execute(
            `SELECT customer_id FROM fuel_station_customer
             WHERE phone_number = ? AND customer_id != ? AND Active = 1`,
            [phone_number.trim(), customer_id]
        );
        if (existingPhone.length > 0) {
            await connection.rollback();
            return res.status(400).json({
                message: 'Customer with this phone number already exists'
            });
        }

        // Lock customer row to compute authoritative Previous_Dues delta
        const [custRows] = await connection.execute(
            `SELECT customer_id, customer_name, COALESCE(Previous_Dues, 0) AS Previous_Dues
             FROM fuel_station_customer WHERE customer_id = ? FOR UPDATE`,
            [customer_id]
        );
        if (custRows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ message: 'Fuel station customer not found' });
        }

        const oldOpening = round2(custRows[0].Previous_Dues);
        const newOpening = round2(Previous_Dues !== undefined && Previous_Dues !== null && Previous_Dues !== '' ? Previous_Dues : oldOpening);
        const delta = round2(newOpening - oldOpening);
        const auditReason = String(reason || previous_dues_reason || '').trim();

        let glJournalId = null;

        if (Math.abs(delta) > 0.005) {
            const [[recCnt]] = await connection.execute(
                `SELECT COUNT(*) AS cnt FROM fuel_station_customer_recoveries WHERE customer_id = ? AND Active = 1`,
                [customer_id]
            );
            const [[ledCnt]] = await connection.execute(
                `SELECT COUNT(*) AS cnt FROM customer_ledger WHERE customer_id = ? AND Active = 1`,
                [customer_id]
            );
            const hasPriorActivity = Number(recCnt?.cnt || 0) > 0 || Number(ledCnt?.cnt || 0) > 0;

            if (hasPriorActivity && !auditReason) {
                await connection.rollback();
                return res.status(400).json({
                    message: 'A reason note is required when modifying Opening Dues on a customer with existing recoveries or ledger transactions.',
                    requiresReason: true
                });
            }

            // Sync CUSTOMER_OPENING_DUES GL journal (Dr 1100 / Cr 3000 for positive; Dr 3000 / Cr 2100 for negative)
            const arGlId = await ensureGlAccount(connection, '1100', 'Accounts Receivable (Customers)', 'ASSET', 'Accounts Receivable', 'DEBIT');
            const advGlId = await ensureGlAccount(connection, '2100', 'Customer Advances', 'LIABILITY', 'Current Liabilities', 'CREDIT');
            const equityGlId = await ensureGlAccount(connection, '3000', 'Capital / Opening Balance Equity', 'EQUITY', 'Equity', 'CREDIT');

            const [obJournals] = await connection.execute(
                `SELECT id FROM gl_journals WHERE module_source = 'CUSTOMER_OPENING_DUES' AND module_link_id = ? ORDER BY id DESC LIMIT 1`,
                [customer_id]
            );
            const absAmt = Math.abs(newOpening);
            const debitAccId = newOpening >= 0 ? arGlId : equityGlId;
            const creditAccId = newOpening >= 0 ? equityGlId : advGlId;

            if (obJournals.length > 0) {
                glJournalId = Number(obJournals[0].id);
                await connection.execute(`DELETE FROM gl_journal_lines WHERE journal_id = ?`, [glJournalId]);
                if (absAmt > 0) {
                    await connection.execute(
                        `UPDATE gl_journals SET total_amount = ?, description = ?, status = 'POSTED' WHERE id = ?`,
                        [absAmt, `Opening Balance Adjustment - ${customer_name.trim()}${auditReason ? ' (' + auditReason.slice(0, 120) + ')' : ''}`, glJournalId]
                    );
                    await connection.execute(
                        `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
                        [glJournalId, debitAccId, absAmt, glJournalId, creditAccId, absAmt]
                    );
                } else {
                    await connection.execute(`DELETE FROM gl_journals WHERE id = ?`, [glJournalId]);
                    glJournalId = null;
                }
            } else if (absAmt > 0) {
                const today = new Date().toISOString().slice(0, 10);
                const [jRes] = await connection.execute(
                    `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, status, CB)
                     VALUES (?, ?, 'CUSTOMER_OPENING_DUES', ?, ?, 'POSTED', ?)`,
                    [today, `Opening Balance Adjustment - ${customer_name.trim()}${auditReason ? ' (' + auditReason.slice(0, 120) + ')' : ''}`, customer_id, absAmt, MB]
                );
                glJournalId = Number(jRes.insertId);
                await connection.execute(
                    `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0), (?, ?, 0, ?)`,
                    [glJournalId, debitAccId, absAmt, glJournalId, creditAccId, absAmt]
                );
            }

            // Record immutable audit trail
            await ensureOpeningDuesAuditTable(connection);
            await connection.execute(
                `INSERT INTO customer_opening_dues_audit
                    (customer_id, customer_name, old_value, new_value, delta, reason, gl_journal_id, changed_by, changed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
                [
                    customer_id,
                    customer_name.trim(),
                    oldOpening,
                    newOpening,
                    delta,
                    auditReason || 'Opening dues updated',
                    glJournalId,
                    MB
                ]
            );
        }

        await connection.execute(
            `UPDATE fuel_station_customer SET
                customer_name = ?,
                phone_number = ?,
                customer_type = ?,
                Previous_Dues = ?,
                Active = ?,
                MB = ?,
                MD = NOW()
            WHERE customer_id = ?`,
            [
                customer_name.trim(),
                phone_number.trim(),
                customer_type.trim(),
                newOpening,
                activeValue ? 1 : 0,
                MB,
                customer_id
            ]
        );

        if (Math.abs(delta) > 0.005) {
            await assertGlBalanced(connection);
        }

        await connection.commit();

        res.json({
            message: 'Fuel station customer updated successfully',
            openingDuesChanged: Math.abs(delta) > 0.005,
            oldOpening,
            newOpening,
            delta,
            glJournalId
        });
    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (_) {}
        }
        console.error('Error updating fuel station customer:', err);
        if (err.code === 'ER_DUP_ENTRY') {
            res.status(400).json({ message: 'Duplicate entry. Customer with this phone number already exists.' });
        } else {
            res.status(500).json({ message: err.message || 'Server Error', error: err.message });
        }
    } finally {
        if (connection) connection.release();
    }
};

// Delete fuel station customer (soft delete - set Active=0)
exports.deleteFuelStationCustomer = async (req, res) => {
    try {
        const customerId = req.body.customer_id || req.params.customer_id;

        if (!customerId) {
            return res.status(400).json({ message: 'Customer ID is required' });
        }

        const query = 'UPDATE fuel_station_customer SET Active = 0, MD = NOW() WHERE customer_id = ?';
        const [result] = await db.execute(query, [customerId]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Fuel station customer not found' });
        }

        res.json({ message: 'Fuel station customer deleted successfully' });
    } catch (err) {
        console.error('Error deleting fuel station customer:', err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// Get all petrol pumps for fuel station dropdown
exports.getPetrolPumps = async (req, res) => {

    try {


        const query = `
            SELECT 
                id,
                name,
                manager_id
            FROM petrol_pumps
            WHERE Active = 1
            ORDER BY name
        `;


        const [rows] = await db.execute(query);

        res.json(rows);
    } catch (err) {
        console.error('============================================');
        console.error('ERROR in getPetrolPumps:', err);
        console.error('============================================');
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

