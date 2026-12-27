const db = require('../models/db');
const { resolveBankGlAccountId } = require('../helpers/glHelper');

/**
 * GET /api/getBalanceSheet
 * Query params: as_on_date (YYYY-MM-DD)
 * Generates Balance Sheet from General Ledger (gl_accounts, gl_journals, gl_journal_lines)
 */
exports.getBalanceSheet = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();
        const asOnDate = req.query.as_on_date || new Date().toISOString().substring(0, 10);

        const query = `
            SELECT 
                ga.account_type AS type,
                COALESCE(
                    ga.statement_group, 
                    CASE 
                        WHEN ga.account_type = 'ASSET' THEN 'Current Assets'
                        WHEN ga.account_type = 'LIABILITY' THEN 'Current Liabilities'
                        ELSE 'Equity'
                    END
                ) AS grp,
                ga.account_code AS code,
                ga.account_name AS name,
                COALESCE(SUM(CASE 
                    WHEN gj.id IS NOT NULL AND ga.account_type IN ('ASSET') THEN gjl.debit - gjl.credit 
                    WHEN gj.id IS NOT NULL AND ga.account_type IN ('LIABILITY', 'EQUITY') THEN gjl.credit - gjl.debit 
                    ELSE 0 
                END), 0) AS balance
            FROM gl_accounts ga
            LEFT JOIN gl_journal_lines gjl ON ga.id = gjl.account_id
            LEFT JOIN gl_journals gj ON gjl.journal_id = gj.id AND gj.entry_date <= ?
            WHERE (ga.Active = 1 OR ga.Active IS NULL)
              AND ga.account_type IN ('ASSET', 'LIABILITY', 'EQUITY')
            GROUP BY ga.id, ga.account_type, ga.statement_group, ga.account_code, ga.account_name
            ORDER BY ga.account_type DESC, ga.statement_group ASC, ga.account_code ASC
        `;

        const [rows] = await connection.execute(query, [asOnDate]);

        // 2. Calculate Net Profit / (Loss) up to asOnDate (Revenue - Expenses)
        const profitQuery = `
            SELECT 
                COALESCE(SUM(CASE WHEN UPPER(ga.account_type) IN ('REVENUE', 'INCOME') THEN gjl.credit - gjl.debit ELSE 0 END), 0) AS total_revenue,
                COALESCE(SUM(CASE WHEN UPPER(ga.account_type) IN ('EXPENSE', 'EXPENSES', 'COGS') THEN gjl.debit - gjl.credit ELSE 0 END), 0) AS total_expense
            FROM gl_accounts ga
            JOIN gl_journal_lines gjl ON ga.id = gjl.account_id
            JOIN gl_journals gj ON gjl.journal_id = gj.id
            WHERE gj.entry_date <= ? AND (ga.Active = 1 OR ga.Active IS NULL)
        `;

        const [profitRows] = await connection.execute(profitQuery, [asOnDate]);
        const totalRevenue = parseFloat(profitRows[0]?.total_revenue) || 0;
        const totalExpense = parseFloat(profitRows[0]?.total_expense) || 0;
        const netProfit = Math.round((totalRevenue - totalExpense) * 100) / 100;

        // Group the data by ASSET and LIABILITY/EQUITY
        const assets = {};
        const liabilities = {};
        let totalAssets = 0;
        let totalLiabilitiesEquity = 0;

        rows.forEach(row => {
            const balance = parseFloat(row.balance) || 0;
            const isInventoryGroup = String(row.grp || '').trim().toLowerCase() === 'inventory';
            if (balance === 0 && !isInventoryGroup) return; // Skip zero-balance accounts outside Inventory

            const item = { 
                code: row.code, 
                name: row.name, 
                amount: Math.round(balance * 100) / 100 
            };
            
            if (row.type === 'ASSET') {
                if (!assets[row.grp]) assets[row.grp] = [];
                assets[row.grp].push(item);
                totalAssets += balance;
            } else {
                if (!liabilities[row.grp]) liabilities[row.grp] = [];
                liabilities[row.grp].push(item);
                totalLiabilitiesEquity += balance;
            }
        });

        // 3. Inject dynamic Net Profit / (Loss) into Liabilities & Equity under "Current Earnings"
        if (netProfit !== 0) {
            const earningsGroup = 'Current Earnings';
            if (!liabilities[earningsGroup]) {
                liabilities[earningsGroup] = [];
            }
            liabilities[earningsGroup].push({
                code: '3999',
                name: 'Net Profit / (Loss) for the Period',
                amount: netProfit
            });
            totalLiabilitiesEquity += netProfit;
        }

        // Check if balanced (allow for 0.01 rounding difference)
        const isBalanced = Math.abs(totalAssets - totalLiabilitiesEquity) < 0.01;

        return res.status(200).json({
            asOnDate,
            assets,
            liabilities,
            totalAssets: Math.round(totalAssets * 100) / 100,
            totalLiabilitiesEquity: Math.round(totalLiabilitiesEquity * 100) / 100,
            isBalanced
        });

    } catch (err) {
        console.error('Error fetching balance sheet:', err);
        return res.status(500).json({ message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

/**
 * GET /api/getProfitLoss
 * Query params: start_date (YYYY-MM-DD), end_date (YYYY-MM-DD)
 * Generates Profit & Loss Statement (Income Statement) from General Ledger
 */
exports.getProfitLoss = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();
        const today = new Date();
        const defaultEndDate = today.toISOString().substring(0, 10);
        const defaultStartDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;

        const startDate = (req.query.start_date || defaultStartDate).toString().substring(0, 10);
        const endDate = (req.query.end_date || defaultEndDate).toString().substring(0, 10);

        const query = `
            SELECT 
                ga.id,
                ga.account_code AS code,
                ga.account_name AS name,
                ga.account_type AS type,
                ga.statement_group,
                SUM(CASE 
                    WHEN UPPER(ga.account_type) IN ('REVENUE', 'INCOME') THEN gjl.credit - gjl.debit 
                    WHEN UPPER(ga.account_type) IN ('EXPENSE', 'EXPENSES', 'COGS') THEN gjl.debit - gjl.credit 
                    ELSE 0 
                END) AS net_amount
            FROM gl_accounts ga
            JOIN gl_journal_lines gjl ON ga.id = gjl.account_id
            JOIN gl_journals gj ON gjl.journal_id = gj.id
            WHERE gj.entry_date BETWEEN ? AND ?
              AND UPPER(ga.account_type) IN ('REVENUE', 'EXPENSE')
              AND (ga.Active = 1 OR ga.Active IS NULL)
            GROUP BY ga.id, ga.account_code, ga.account_name, ga.account_type, ga.statement_group
            ORDER BY ga.account_code ASC
        `;

        const [rows] = await connection.execute(query, [startDate, endDate]);

        const revenue = [];
        const cogs = [];
        const expenses = [];

        let totalRevenue = 0;
        let totalCogs = 0;
        let totalExpenses = 0;

        for (const r of rows) {
            const amount = Math.round((parseFloat(r.net_amount) || 0) * 100) / 100;
            if (amount === 0) continue; // Skip zero balance accounts

            const type = String(r.type || '').toUpperCase().trim();
            const code = String(r.code || '').trim();
            const statementGroup = String(r.statement_group || '').toLowerCase().trim();

            const item = {
                name: r.name,
                amount: amount
            };

            if (type === 'REVENUE') {
                revenue.push(item);
                totalRevenue += amount;
            } else if (type === 'EXPENSE') {
                if (code.startsWith('5') || statementGroup === 'cost of sales' || statementGroup.includes('cost of goods')) {
                    cogs.push(item);
                    totalCogs += amount;
                } else {
                    expenses.push(item);
                    totalExpenses += amount;
                }
            }
        }

        totalRevenue = Math.round(totalRevenue * 100) / 100;
        totalCogs = Math.round(totalCogs * 100) / 100;
        const grossProfit = Math.round((totalRevenue - totalCogs) * 100) / 100;
        totalExpenses = Math.round(totalExpenses * 100) / 100;
        const netProfitLoss = Math.round((grossProfit - totalExpenses) * 100) / 100;

        return res.status(200).json({
            start_date: startDate,
            end_date: endDate,
            revenue,
            cogs,
            gross_profit: grossProfit,
            expenses,
            net_profit_loss: netProfitLoss
        });

    } catch (err) {
        console.error('Error fetching profit and loss statement:', err);
        return res.status(500).json({ message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

/**
 * GET /api/getDailyPurchaseStatement
 * Query params:
 *   - from_date (YYYY-MM-DD, optional)
 *   - to_date (YYYY-MM-DD, optional)
 *   - depo_id (number/string, optional)
 * Returns fuel purchase invoices, supplier info, and statement summary totals.
 */
exports.getDailyPurchaseStatement = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();

        // 1. Validate & Default Dates to current month
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        const defaultFromDate = `${y}-${m}-01`;
        const defaultToDate = `${y}-${m}-${d}`;

        const fromDate = req.query.from_date || defaultFromDate;
        const toDate = req.query.to_date || defaultToDate;
        const depoId = req.query.depo_id;
        const pumpId = req.query.pump_id ? Number(req.query.pump_id) : null;
        const hasDepoFilter = depoId !== undefined && depoId !== null && depoId !== '' && depoId !== 'ALL' && depoId !== 'null';

        // 2. Fetch Fuel Purchases (Petrol / Diesel)
        let hasSupplierCols = false;
        try {
            const [cols] = await connection.execute(`SHOW COLUMNS FROM retail_fuel_purchases`);
            const colSet = new Set((cols || []).map((c) => String(c.Field || '').toLowerCase()));
            hasSupplierCols = colSet.has('supplier_id') || colSet.has('fuel_supplier_id');
        } catch (_) {
            hasSupplierCols = false;
        }

        let query = `
            SELECT 
                rfp.id,
                DATE_FORMAT(COALESCE(rfp.entry_date, NOW()), '%Y-%m-%d') AS date,
                rfp.invoice_no,
                rfp.depo_id,
                ${hasSupplierCols
                    ? "COALESCE(fs.name, d.name, 'Supplier / Depo') AS depo_name,"
                    : "COALESCE(d.name, 'Supplier / Depo') AS depo_name,"}
                rfp.fuel_type_id,
                COALESCE(ft.name, 'Unknown Fuel') AS fuel_type,
                rfp.quantity_liters,
                rfp.rate_per_liter AS rate,
                rfp.total_amount,
                rfp.paid_amount,
                rfp.payable_amount,
                rfp.payment_status,
                rfp.tanker_number
            FROM retail_fuel_purchases rfp
            LEFT JOIN depo d ON rfp.depo_id = d.id
            ${hasSupplierCols ? 'LEFT JOIN fuel_suppliers fs ON COALESCE(rfp.supplier_id, rfp.fuel_supplier_id) = fs.id' : ''}
            LEFT JOIN fuel_types ft ON rfp.fuel_type_id = ft.id
            WHERE rfp.entry_date BETWEEN ? AND ?
              ${hasSupplierCols ? 'AND (rfp.depo_id IS NOT NULL OR COALESCE(rfp.supplier_id, rfp.fuel_supplier_id) IS NOT NULL)' : 'AND rfp.depo_id IS NOT NULL'}
              AND (rfp.Active = 1 OR rfp.Active IS NULL)
        `;

        const queryParams = [fromDate, toDate];

        if (hasDepoFilter) {
            query += ` AND rfp.depo_id = ?`;
            queryParams.push(depoId);
        }

        query += ` ORDER BY rfp.entry_date DESC, rfp.id DESC`;

        const [rows] = await connection.execute(query, queryParams);

        // 3. Fetch Mobile Oil Purchases (Lube Oil) — exclude Opening Stock by requiring
        //    a matching 'PURCHASE' batch in inventory_batches
        let mobileOilRows = [];
        if (!hasDepoFilter) {
            let moQuery = `
                SELECT
                    mop.id,
                    DATE_FORMAT(COALESCE(ib.entry_date, mop.cd, NOW()), '%Y-%m-%d') AS date,
                    mop.pump_id,
                    mop.lube_product_id,
                    COALESCE(lp.brand_name, 'Mobile Oil') AS brand_name,
                    mop.liters_purchased,
                    mop.rate_per_liter AS rate,
                    mop.total_amount
                FROM mobile_oil_purchase mop
                INNER JOIN inventory_batches ib
                    ON ib.reference_id = mop.id
                   AND ib.reference_type = 'PURCHASE'
                   AND (ib.Active = 1 OR ib.Active IS NULL)
                LEFT JOIN lube_products lp ON lp.id = mop.lube_product_id
                WHERE DATE(COALESCE(ib.entry_date, mop.cd)) BETWEEN ? AND ?
                  AND (mop.active = 1 OR mop.active IS NULL)
            `;
            const moParams = [fromDate, toDate];

            if (pumpId) {
                moQuery += ` AND mop.pump_id = ?`;
                moParams.push(pumpId);
            }

            moQuery += ` ORDER BY mop.cd DESC, mop.id DESC`;
            const [moRes] = await connection.execute(moQuery, moParams);
            mobileOilRows = moRes || [];
        }

        // 4. Compute Totals & Merge Records
        let totalLiters = 0;
        let totalPurchase = 0;
        let totalPaid = 0;
        let totalPayable = 0;

        const fuelRecords = (rows || []).map(r => {
            const qty = Number(r.quantity_liters) || 0;
            const rate = Number(r.rate) || 0;
            const total = Number(r.total_amount) || 0;
            const paid = Number(r.paid_amount) || 0;
            const payable = Number(r.payable_amount) || 0;

            totalLiters += qty;
            totalPurchase += total;
            totalPaid += paid;
            totalPayable += payable;

            return {
                id: r.id,
                date: r.date,
                invoice_no: r.invoice_no,
                depo_id: r.depo_id,
                depo_name: r.depo_name,
                fuel_type_id: r.fuel_type_id,
                fuel_type: r.fuel_type,
                quantity_liters: qty,
                quantity: qty,
                rate: rate,
                total_amount: total,
                total: total,
                paid_amount: paid,
                paid: paid,
                payable_amount: payable,
                payable: payable,
                payment_status: r.payment_status,
                tanker_number: r.tanker_number
            };
        });

        const lubeRecords = mobileOilRows.map(r => {
            const qty = Number(r.liters_purchased) || 0;
            const rate = Number(r.rate) || 0;
            const total = Number(r.total_amount) || Math.round(qty * rate * 100) / 100;
            const paid = total;
            const payable = 0;

            totalLiters += qty;
            totalPurchase += total;
            totalPaid += paid;
            totalPayable += payable;

            return {
                id: `mo-${r.id}`,
                date: r.date,
                invoice_no: `MO-${String(r.id).padStart(4, '0')}`,
                depo_id: null,
                depo_name: 'Lube Supplier',
                fuel_type_id: r.lube_product_id,
                fuel_type: r.brand_name || 'Mobile Oil',
                quantity_liters: qty,
                quantity: qty,
                rate: rate,
                total_amount: total,
                total: total,
                paid_amount: paid,
                paid: paid,
                payable_amount: payable,
                payable: payable,
                payment_status: 'Full Payment',
                tanker_number: ''
            };
        });

        const records = [...fuelRecords, ...lubeRecords].sort((a, b) =>
            String(b.date || '').localeCompare(String(a.date || ''))
        );

        totalLiters = Math.round(totalLiters * 100) / 100;
        totalPurchase = Math.round(totalPurchase * 100) / 100;
        totalPaid = Math.round(totalPaid * 100) / 100;
        totalPayable = Math.round(totalPayable * 100) / 100;

        return res.status(200).json({
            totals: {
                total_liters: totalLiters,
                total_purchase: totalPurchase,
                total_paid: totalPaid,
                total_payable: totalPayable,
                tanker_count: records.length
            },
            records
        });

    } catch (err) {
        console.error('Error fetching daily purchase statement:', err);
        return res.status(500).json({ message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

/**
 * GET /api/getDailySalesStatement
 * Query params:
 *   - date (YYYY-MM-DD, optional - defaults to current date)
 *   - fuel_type (string, optional - e.g. 'Super', 'Diesel', or 'ALL')
 * Returns daily fuel dispensers sales summary, nozzle meter readings, and revenue share.
 */
exports.getDailySalesStatement = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();

        // 1. Validate & Default Date (YYYY-MM-DD)
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        const filterDate = req.query.date || `${y}-${m}-${d}`;
        const fuelType = req.query.fuel_type && req.query.fuel_type !== 'ALL' && req.query.fuel_type !== 'null'
            ? String(req.query.fuel_type).trim()
            : '';
        const pumpId = req.query.pump_id ? Number(req.query.pump_id) : null;

        const fuelLower = fuelType.toLowerCase();
        const isPetrolOrDieselFilter = fuelType !== '' && (
            fuelLower.includes('petrol') || fuelLower.includes('super') || fuelLower.includes('pmg') ||
            fuelLower.includes('diesel') || fuelLower.includes('hsd')
        );
        const isMobileOilGenericFilter = fuelType !== '' && (
            fuelLower === 'mobile oil' || fuelLower === 'lube oil' || fuelLower === 'lube'
        );
        const isSpecificLubeBrandFilter = fuelType !== '' && !isPetrolOrDieselFilter && !isMobileOilGenericFilter;

        // 2. Fetch Nozzle Data (Petrol / Diesel) unless filtering strictly for Mobile Oil / Lube Brand
        let nozzleRows = [];
        if (!isMobileOilGenericFilter && !isSpecificLubeBrandFilter) {
            let query = `
                SELECT 
                    nr.id,
                    nr.daily_entry_id,
                    DATE_FORMAT(dse.entry_date, '%Y-%m-%d') AS entry_date,
                    n.nozzle_number,
                    n.nozzle_type,
                    COALESCE(ft.name, n.nozzle_type, 'Fuel') AS fuel_type,
                    m.machine_number,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.total_sold,
                    nr.sales_amount,
                    COALESCE(nr.sales_amount / NULLIF(nr.total_sold, 0), 0) AS calculated_rate
                FROM nozzle_readings nr
                INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                LEFT JOIN nozzles n ON nr.nozzle_id = n.id
                LEFT JOIN machines m ON n.machine_id = m.id
                LEFT JOIN fuel_types ft ON ft.name = n.nozzle_type
                WHERE (DATE(dse.entry_date) = ? OR dse.entry_date = ?)
                  AND (nr.Active = 1 OR nr.Active IS NULL)
                  AND (dse.Active = 1 OR dse.Active IS NULL)
            `;
            const queryParams = [filterDate, filterDate];

            if (pumpId) {
                query += ` AND dse.pump_id = ?`;
                queryParams.push(pumpId);
            }

            if (fuelType) {
                query += ` AND (n.nozzle_type = ? OR n.nozzle_type LIKE CONCAT(?, '%'))`;
                queryParams.push(fuelType, fuelType);
            }

            query += ` ORDER BY m.machine_number ASC, n.nozzle_number ASC, nr.id ASC`;
            const [rows] = await connection.execute(query, queryParams);
            nozzleRows = rows || [];
        }

        // 3. Fetch Mobile Oil Cash Sales (Lube Oil) unless filtering strictly for Petrol / Diesel
        let mobileOilRows = [];
        if (!isPetrolOrDieselFilter) {
            let lubeQuery = `
                SELECT
                    mos.id,
                    mos.daily_entry_id,
                    COALESCE(lp.brand_name, 'Mobile Oil') AS brand_name,
                    mos.liters_sold,
                    mos.rate_per_liter,
                    mos.total_amount
                FROM mobile_oil_cash_sales mos
                INNER JOIN daily_sales_entries dse ON mos.daily_entry_id = dse.id
                LEFT JOIN lube_products lp ON lp.id = mos.lube_product_id
                WHERE (DATE(dse.entry_date) = ? OR dse.entry_date = ?)
                  AND (mos.Active = 1 OR mos.Active IS NULL)
                  AND (dse.Active = 1 OR dse.Active IS NULL)
            `;
            const lubeParams = [filterDate, filterDate];

            if (pumpId) {
                lubeQuery += ` AND dse.pump_id = ?`;
                lubeParams.push(pumpId);
            }

            if (isSpecificLubeBrandFilter) {
                lubeQuery += ` AND (lp.brand_name = ? OR lp.brand_name LIKE CONCAT('%', ?, '%'))`;
                lubeParams.push(fuelType, fuelType);
            }

            lubeQuery += ` ORDER BY mos.id ASC`;
            const [rows] = await connection.execute(lubeQuery, lubeParams);
            mobileOilRows = rows || [];
        }

        // 4. Fetch Credit Share
        let creditQuery = `
            SELECT COALESCE(SUM(cs.total_amount), 0) AS total_credit
            FROM credit_sales cs
            INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id
            WHERE (DATE(dse.entry_date) = ? OR dse.entry_date = ?)
              AND (cs.Active = 1 OR cs.Active IS NULL)
              AND (dse.Active = 1 OR dse.Active IS NULL)
        `;
        const creditParams = [filterDate, filterDate];

        if (pumpId) {
            creditQuery += ` AND dse.pump_id = ?`;
            creditParams.push(pumpId);
        }

        if (fuelType) {
            creditQuery += ` AND (cs.fuel_type = ? OR cs.fuel_type LIKE CONCAT(?, '%'))`;
            creditParams.push(fuelType, fuelType);
        }

        const [creditRows] = await connection.execute(creditQuery, creditParams);
        const totalCredit = Math.round(Number(creditRows[0]?.total_credit || 0) * 100) / 100;

        // 5. Compute Totals & Merge Records
        let totalLiters = 0;
        let totalRevenue = 0;

        const nozzleRecords = nozzleRows.map(r => {
            const liters = Number(r.total_sold) || 0;
            const amount = Number(r.sales_amount) || 0;
            const rate = Number(r.calculated_rate) || (liters > 0 ? amount / liters : 0);

            totalLiters += liters;
            totalRevenue += amount;

            const machineLabel = r.machine_number ? `Dispenser ${r.machine_number}` : 'Dispenser';
            const nozzleLabel = r.nozzle_number ? `Nozzle ${r.nozzle_number}` : '';
            const dispenserInfo = nozzleLabel ? `${machineLabel} (${nozzleLabel})` : machineLabel;
            const fuelTypeLabel = r.fuel_type || r.nozzle_type || 'Fuel';

            return {
                id: r.id,
                fuel_type: fuelTypeLabel,
                dispenser_info: dispenserInfo,
                dispenser_no: dispenserInfo,
                account_name: dispenserInfo,
                opening_reading: Math.round(Number(r.opening_digital_reading || 0) * 100) / 100,
                closing_reading: Math.round(Number(r.closing_digital_reading || 0) * 100) / 100,
                liters_sold: Math.round(liters * 100) / 100,
                total_sold: Math.round(liters * 100) / 100,
                rate_per_liter: Math.round(rate * 100) / 100,
                sales_amount: Math.round(amount * 100) / 100,
                total_amount: Math.round(amount * 100) / 100
            };
        });

        const lubeRecords = mobileOilRows.map(r => {
            const liters = Number(r.liters_sold) || 0;
            const amount = Number(r.total_amount) || 0;
            const rate = Number(r.rate_per_liter) || (liters > 0 ? amount / liters : 0);

            totalLiters += liters;
            totalRevenue += amount;

            return {
                id: `lube-${r.id}`,
                fuel_type: r.brand_name || 'Mobile Oil',
                dispenser_info: 'Manual Sale',
                dispenser_no: 'Manual Sale',
                account_name: 'Manual Sale',
                opening_reading: 0,
                closing_reading: 0,
                liters_sold: Math.round(liters * 100) / 100,
                total_sold: Math.round(liters * 100) / 100,
                rate_per_liter: Math.round(rate * 100) / 100,
                sales_amount: Math.round(amount * 100) / 100,
                total_amount: Math.round(amount * 100) / 100
            };
        });

        const records = [...nozzleRecords, ...lubeRecords];

        totalLiters = Math.round(totalLiters * 100) / 100;
        totalRevenue = Math.round(totalRevenue * 100) / 100;
        const averageRate = totalLiters > 0 ? Math.round((totalRevenue / totalLiters) * 100) / 100 : 0;
        const cashShare = Math.round(Math.max(0, totalRevenue - totalCredit) * 100) / 100;
        const creditShare = totalCredit;

        return res.status(200).json({
            date: filterDate,
            totals: {
                total_liters: totalLiters,
                total_revenue: totalRevenue,
                average_rate: averageRate,
                cash_share: cashShare,
                credit_share: creditShare
            },
            records
        });

    } catch (err) {
        console.error('Error fetching daily sales statement:', err);
        return res.status(500).json({ message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

const CLEARING_GL_ACCOUNTS = {
    '1011': 'Bank Card Settlement',
    '1012': 'Shell Card Receivable',
    '1013': 'QR Pay Settlement'
};

/**
 * Rounds a monetary amount to 2 decimal places and normalizes -0 to 0.
 */
function roundMoney(value) {
    const rounded = Math.round((Number(value) || 0) * 100) / 100;
    return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Normalizes an optional settlement date string into YYYY-MM-DD format,
 * defaulting to today's local date when omitted.
 */
function normalizeSettlementDate(rawDate) {
    if (rawDate === undefined || rawDate === null || String(rawDate).trim() === '') {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        return { valid: true, date: `${year}-${month}-${day}` };
    }

    const trimmed = String(rawDate).trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*|\s.*)?$/.exec(trimmed);
    if (!match) {
        return { valid: false };
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const utcCheck = new Date(Date.UTC(year, month - 1, day));
    if (
        utcCheck.getUTCFullYear() !== year ||
        utcCheck.getUTCMonth() !== month - 1 ||
        utcCheck.getUTCDate() !== day
    ) {
        return { valid: false };
    }

    return { valid: true, date: `${match[1]}-${match[2]}-${match[3]}` };
}

/**
 * Parses a numeric input field from number or non-empty numeric string.
 */
function parseStrictNumber(raw) {
    if (typeof raw !== 'number' && typeof raw !== 'string') {
        return NaN;
    }
    if (typeof raw === 'string' && raw.trim() === '') {
        return NaN;
    }
    return Number(raw);
}

/**
 * Validates and normalizes request body parameters for POST /api/settleClearingGl.
 */
function parseSettleClearingPayload(body) {
    const payload = body || {};
    const clearingCode = String(payload.clearing_code ?? '').trim();
    if (!Object.prototype.hasOwnProperty.call(CLEARING_GL_ACCOUNTS, clearingCode)) {
        return { error: "clearing_code must be '1011', '1012', or '1013'." };
    }

    const rawBankId = parseStrictNumber(payload.bank_account_id);
    if (!Number.isInteger(rawBankId) || rawBankId <= 0) {
        return { error: 'bank_account_id must be a positive integer.' };
    }

    const rawSettled = parseStrictNumber(payload.settled_amount);
    if (!Number.isFinite(rawSettled) || rawSettled <= 0) {
        return { error: 'settled_amount must be greater than 0.' };
    }
    const settledAmount = roundMoney(rawSettled);
    if (settledAmount <= 0) {
        return { error: 'settled_amount must be greater than 0.' };
    }

    let extraCharges = 0;
    if (
        payload.extra_charges !== undefined &&
        payload.extra_charges !== null &&
        !(typeof payload.extra_charges === 'string' && payload.extra_charges.trim() === '')
    ) {
        const rawExtra = parseStrictNumber(payload.extra_charges);
        if (!Number.isFinite(rawExtra) || rawExtra < 0) {
            return { error: 'extra_charges must be 0 or greater.' };
        }
        extraCharges = roundMoney(rawExtra);
    }

    const dateResult = normalizeSettlementDate(payload.settlement_date);
    if (!dateResult.valid) {
        return { error: 'settlement_date must be a valid YYYY-MM-DD date.' };
    }

    const referenceNo =
        payload.reference_no !== undefined &&
        payload.reference_no !== null &&
        String(payload.reference_no).trim() !== ''
            ? String(payload.reference_no).trim().slice(0, 100)
            : null;
    const notes =
        payload.notes !== undefined && payload.notes !== null
            ? String(payload.notes).trim()
            : '';
    const rawUser =
        payload.current_user ??
        payload.CB ??
        payload.MB ??
        payload.userName ??
        payload.username ??
        'System';
    const currentUser = String(rawUser || 'System').trim().slice(0, 45) || 'System';

    return {
        data: {
            clearingCode,
            clearingLabel: CLEARING_GL_ACCOUNTS[clearingCode],
            bankAccountId: rawBankId,
            settledAmount,
            extraCharges,
            totalCleared: roundMoney(settledAmount + extraCharges),
            settlementDate: dateResult.date,
            referenceNo,
            notes,
            currentUser
        }
    };
}

/**
 * Resolves a GL account id by code, auto-creating it if missing.
 */
async function ensureGlAccountByCode(connection, code, name, type, statementGroup, normalBalance) {
    const [rows] = await connection.execute(
        `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
        [code]
    );
    if (rows && rows.length > 0) {
        return Number(rows[0].id);
    }
    const [inserted] = await connection.execute(
        `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
         VALUES (?, ?, ?, ?, ?)`,
        [code, name, type, statementGroup, normalBalance]
    );
    return Number(inserted.insertId);
}

/**
 * Builds balanced double-entry journal lines for clearing settlement and asserts Variance = 0.00.
 */
function buildClearingSettlementJournalLines({
    bankGlAccountId,
    feeGlAccountId,
    clearingGlAccountId,
    settledAmount,
    extraCharges,
    totalCleared
}) {
    const lines = [
        { account_id: Number(bankGlAccountId), debit: settledAmount, credit: 0 }
    ];
    if (extraCharges > 0) {
        lines.push({ account_id: Number(feeGlAccountId), debit: extraCharges, credit: 0 });
    }
    lines.push({ account_id: Number(clearingGlAccountId), debit: 0, credit: totalCleared });

    const totalDebits = roundMoney(lines.reduce((sum, line) => sum + roundMoney(line.debit), 0));
    const totalCredits = roundMoney(lines.reduce((sum, line) => sum + roundMoney(line.credit), 0));
    const variance = roundMoney(totalDebits - totalCredits);

    if (variance !== 0 || totalDebits !== totalCredits || totalDebits <= 0) {
        throw new Error(
            `Unbalanced CLEARING_SETTLEMENT GL entry (Debits=${totalDebits.toFixed(2)}, Credits=${totalCredits.toFixed(2)}, Variance=${variance.toFixed(2)})`
        );
    }

    return lines;
}

/**
 * POST /api/settleClearingGl
 * Settles positive balance from clearing GL (1011, 1012, 1013) into an active station bank account.
 */
exports.settleClearingGl = async (req, res) => {
    const parsed = parseSettleClearingPayload(req.body);
    if (parsed.error) {
        return res.status(400).json({ success: false, message: parsed.error });
    }

    const {
        clearingCode,
        clearingLabel,
        bankAccountId,
        settledAmount,
        extraCharges,
        totalCleared,
        settlementDate,
        referenceNo,
        notes,
        currentUser
    } = parsed.data;

    let connection;
    let transactionStarted = false;
    try {
        connection = await db.getConnection();
        await connection.beginTransaction();
        transactionStarted = true;

        // 1. Lock and verify target bank account is active
        const [bankRows] = await connection.execute(
            `SELECT ID, AccountNo, AccountTitle, COALESCE(Balance, 0) AS balance, active AS is_active
             FROM accounts
             WHERE ID = ?
             FOR UPDATE`,
            [bankAccountId]
        );
        if (!bankRows || bankRows.length === 0) {
            await connection.rollback();
            transactionStarted = false;
            return res.status(400).json({
                success: false,
                message: `Selected bank account (ID ${bankAccountId}) does not exist.`
            });
        }
        const bankAccount = bankRows[0];
        if (Number(bankAccount.is_active) !== 1) {
            await connection.rollback();
            transactionStarted = false;
            return res.status(400).json({
                success: false,
                message: `Selected bank account "${bankAccount.AccountTitle || bankAccountId}" is inactive.`
            });
        }

        // 2. Lock clearing GL row (to serialize concurrent settlements) and validate available balance
        const [clearingAccRows] = await connection.execute(
            `SELECT id, account_code, account_name
             FROM gl_accounts
             WHERE account_code = ?
               AND (Active = 1 OR Active IS NULL)
             ORDER BY id ASC
             LIMIT 1
             FOR UPDATE`,
            [clearingCode]
        );
        if (!clearingAccRows || clearingAccRows.length === 0) {
            await connection.rollback();
            transactionStarted = false;
            return res.status(400).json({
                success: false,
                message: `Insufficient clearing GL balance for ${clearingCode} (${clearingLabel}). Available: 0.00, Required: ${totalCleared.toFixed(2)}.`
            });
        }

        const clearingGlAccountId = Number(clearingAccRows[0].id);
        const [clearingBalRows] = await connection.execute(
            `SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS clearing_balance
             FROM gl_journal_lines
             WHERE account_id = ?`,
            [clearingGlAccountId]
        );
        const currentClearingBalance = Number(clearingBalRows[0]?.clearing_balance || 0);
        if (currentClearingBalance + 0.001 < totalCleared) {
            await connection.rollback();
            transactionStarted = false;
            return res.status(400).json({
                success: false,
                message: `Insufficient clearing GL balance for ${clearingCode} (${clearingLabel}). Available: ${roundMoney(currentClearingBalance).toFixed(2)}, Required: ${totalCleared.toFixed(2)}.`
            });
        }

        const rawRemaining = roundMoney(currentClearingBalance - totalCleared);
        const remainingClearingBalance = rawRemaining <= 0 ? 0 : rawRemaining;

        // 3. Credit bank account balance in Manage Banks (accounts)
        const [accUpdateRes] = await connection.execute(
            `UPDATE accounts SET Balance = Balance + ?, MD = NOW() WHERE ID = ? AND active = 1`,
            [settledAmount, bankAccountId]
        );
        if (!accUpdateRes || accUpdateRes.affectedRows !== 1) {
            throw new Error(`Failed to update balance for bank account ID ${bankAccountId}.`);
        }

        const [updatedAccRows] = await connection.execute(
            `SELECT COALESCE(Balance, 0) AS balance FROM accounts WHERE ID = ?`,
            [bankAccountId]
        );
        const newBankBalance = roundMoney(
            Number(updatedAccRows[0]?.balance ?? (Number(bankAccount.balance) + settledAmount))
        );

        // 4. Insert deposit record into bank transactions ledger
        const bankLabel = bankAccount.AccountTitle
            ? `${bankAccount.AccountTitle}${bankAccount.AccountNo ? ` (${bankAccount.AccountNo})` : ''}`
            : `Bank Account #${bankAccountId}`;
        const basePurpose = `Clearing Settlement - ${clearingLabel} (${clearingCode})`;
        const txPurpose = (notes ? `${basePurpose}: ${notes}` : basePurpose).slice(0, 255);

        const [txRes] = await connection.execute(
            `INSERT INTO transactions
               (trip_id, cash_in_hand_id, PaymentMode, ReferenceNo, Purpose, Debit, Credit, AccountID, Date, CD, CB, MD, Active)
             VALUES (NULL, NULL, 'Bank', ?, ?, 0, ?, ?, ?, NOW(), ?, NOW(), 1)`,
            [referenceNo, txPurpose, settledAmount, bankAccountId, settlementDate, currentUser]
        );
        const transactionId = Number(txRes.insertId);

        // 5. Post balanced double-entry GL journal (CLEARING_SETTLEMENT)
        const bankGlAccountId = await resolveBankGlAccountId(connection, bankAccountId);
        if (!bankGlAccountId) {
            throw new Error(`Unable to resolve Bank GL account for bank account ID ${bankAccountId}.`);
        }

        let feeGlAccountId = null;
        if (extraCharges > 0) {
            feeGlAccountId = await ensureGlAccountByCode(
                connection,
                '6020',
                'Bank / Card Service Charges',
                'EXPENSE',
                'Operating Expenses',
                'DEBIT'
            );
        }

        const glLines = buildClearingSettlementJournalLines({
            bankGlAccountId,
            feeGlAccountId,
            clearingGlAccountId,
            settledAmount,
            extraCharges,
            totalCleared
        });

        const journalDesc = (
            `Clearing Settlement (${clearingCode} - ${clearingLabel}) to ${bankLabel}` +
            `${referenceNo ? ` Ref: ${referenceNo}` : ''}` +
            `${notes ? ` - ${notes}` : ''}`
        ).slice(0, 255);

        const [journalRes] = await connection.execute(
            `INSERT INTO gl_journals (entry_date, description, module_source, module_link_id, total_amount, CB)
             VALUES (?, ?, 'CLEARING_SETTLEMENT', ?, ?, ?)`,
            [settlementDate, journalDesc, transactionId, totalCleared, currentUser]
        );
        const journalId = Number(journalRes.insertId);

        for (const line of glLines) {
            await connection.execute(
                `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, ?)`,
                [journalId, line.account_id, line.debit, line.credit]
            );
        }

        await connection.commit();
        transactionStarted = false;

        return res.status(200).json({
            success: true,
            message: `Clearing GL ${clearingCode} (${clearingLabel}) settled successfully into ${bankLabel}.`,
            journal_id: journalId,
            clearing_code: clearingCode,
            settled_amount: settledAmount,
            extra_charges: extraCharges,
            total_cleared: totalCleared,
            remaining_clearing_balance: remainingClearingBalance,
            bank_account_id: bankAccountId,
            new_bank_balance: newBankBalance
        });
    } catch (err) {
        if (connection && transactionStarted) {
            try {
                await connection.rollback();
            } catch (rbErr) {
                console.error('Error rolling back clearing settlement transaction:', rbErr);
            }
        }
        console.error('Error settling clearing GL:', err);
        return res.status(500).json({
            success: false,
            message: 'Server Error',
            error: err.sqlMessage || err.message
        });
    } finally {
        if (connection) {
            connection.release();
        }
    }
};




