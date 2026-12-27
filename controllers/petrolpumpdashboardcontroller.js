const db = require('../models/db');

const LOW_STOCK_THRESHOLD_L = 5000;

/** Get local date as YYYY-MM-DD (matches daily_sales_entries.entry_date format). */
function getLocalDateStr(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** Normalize a Date instance or date string into YYYY-MM-DD for SQL range filters. */
function formatQueryDateStr(value) {
    if (!value) return '';
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? '' : getLocalDateStr(value);
    }
    return String(value).trim().slice(0, 10);
}



exports.getPetrolPumpDashboard_old = async (req, res) => {
    try {
        const today = getLocalDateStr();
        const y = new Date().getFullYear();
        const m = String(new Date().getMonth() + 1).padStart(2, '0');
        const monthStart = `${y}-${m}-01`;

        // Tables aligned with dailysalesentrycontroller: petrol_pumps, daily_sales_entries, nozzle_readings, etc.
        const [pumpRows] = await db.execute(
            `SELECT COUNT(*) as cnt FROM petrol_pumps WHERE Active = 1`
        );
        const totalPumps = (pumpRows && pumpRows[0] && pumpRows[0].cnt) || 0;

        // Month/today sales from nozzle_readings + daily_sales_entries (same as getPumpDashboardData)
        const [[monthRows], [todayRows]] = await Promise.all([
            db.execute(
                `SELECT COALESCE(SUM(nr.sales_amount), 0) as total
                 FROM nozzle_readings nr
                 INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                 WHERE dse.Active = 1 AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= LAST_DAY(?) AND nr.Active = 1`,
                [monthStart, monthStart]
            ),
            db.execute(
                `SELECT COALESCE(SUM(nr.sales_amount), 0) as total
                 FROM nozzle_readings nr
                 INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                 WHERE dse.Active = 1 AND DATE(dse.entry_date) = ? AND nr.Active = 1`,
                [today]
            )
        ]);
        const totalFuelSalesMonth = (monthRows && monthRows[0] && parseFloat(monthRows[0].total)) || 0;
        const todayFuelSales = (todayRows && todayRows[0] && parseFloat(todayRows[0].total)) || 0;

        // Inventory from fuel_tanks (per-pump tanks; same schema as getPumpDashboardData / pumps)
        const [tankRows] = await db.execute(
            `SELECT fuel_type, SUM(current_level) as current_level, SUM(capacity) as capacity
             FROM fuel_tanks
             WHERE Active = 1
             GROUP BY fuel_type`
        );
        const inventory = [];
        let lowStockCount = 0;
        for (const row of tankRows || []) {
            const fuel_type_name = row.fuel_type || 'N/A';
            const stock_liters = Math.round(parseFloat(row.current_level) || 0);
            const capacity = parseFloat(row.capacity) || 0;
            const pct = capacity > 0 ? Math.round((stock_liters / capacity) * 100) : null;
            inventory.push({ fuel_type_name, stock_liters, pct });
            if (stock_liters < LOW_STOCK_THRESHOLD_L) lowStockCount++;
        }

        res.json({
            totalPumps,
            totalFuelSalesMonth,
            todayFuelSales,
            lowStockCount,
            inventory
        });
    } catch (err) {
        console.error('Error getPetrolPumpDashboard:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json({ totalPumps: 0, totalFuelSalesMonth: 0, todayFuelSales: 0, lowStockCount: 0, inventory: [] });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};


exports.getPetrolPumpDashboard = async (req, res) => {
    try {
        // Use a single connection for all queries to improve performance
        const connection = await db.getConnection();

        try {
            // Start transaction for data consistency
            await connection.beginTransaction();

            const today = getLocalDateStr();
            const monthStart = getMonthStartStr();

            // Use prepared statements with parameterized queries
            const [results] = await connection.query(`
                SELECT 
                    -- Total active pumps
                    (SELECT COUNT(*) FROM petrol_pumps WHERE Active = 1) as totalPumps,
                    
                    -- Monthly fuel sales
                    (SELECT COALESCE(SUM(nr.sales_amount), 0) 
                     FROM nozzle_readings nr
                     INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                     WHERE dse.Active = 1 
                       AND dse.entry_date >= ? 
                       AND dse.entry_date < DATE_ADD(LAST_DAY(?), INTERVAL 1 DAY)
                       AND nr.Active = 1) as totalFuelSalesMonth,
                    
                    -- Today's fuel sales
                    (SELECT COALESCE(SUM(nr.sales_amount), 0)
                     FROM nozzle_readings nr
                     INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                     WHERE dse.Active = 1 
                       AND dse.entry_date >= ? 
                       AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                       AND nr.Active = 1) as todayFuelSales
            `, [monthStart, monthStart, today, today]);

            // Get inventory data with better handling
            const [inventoryRows] = await connection.query(`
                SELECT 
                    fuel_type, 
                    SUM(current_level) as current_level, 
                    SUM(capacity) as capacity,
                    COUNT(*) as tank_count
                FROM fuel_tanks
                WHERE Active = 1
                GROUP BY fuel_type
                ORDER BY fuel_type
            `);

            // Process inventory with better type safety
            const inventory = [];
            let lowStockCount = 0;

            for (const row of inventoryRows || []) {
                const stockLiters = Math.max(0, Math.round(parseFloat(row.current_level) || 0));
                const capacity = Math.max(0, parseFloat(row.capacity) || 0);

                // Calculate percentage with safer division
                const percentage = capacity > 0
                    ? Math.min(100, Math.round((stockLiters / capacity) * 100))
                    : null;

                // Determine stock status
                let status = 'good';
                if (stockLiters < LOW_STOCK_THRESHOLD_L) {
                    status = 'low';
                    lowStockCount++;
                } else if (stockLiters < LOW_STOCK_THRESHOLD_L * 2) {
                    status = 'medium';
                }

                inventory.push({
                    fuelType: row.fuel_type || 'Unknown',
                    stockLiters,
                    capacity,
                    percentage,
                    status,
                    tankCount: row.tank_count || 1,
                    threshold: LOW_STOCK_THRESHOLD_L
                });
            }

            // Calculate additional metrics
            const totalCapacity = inventory.reduce((sum, item) => sum + (item.capacity || 0), 0);
            const totalStock = inventory.reduce((sum, item) => sum + (item.stockLiters || 0), 0);
            const overallUtilization = totalCapacity > 0
                ? Math.round((totalStock / totalCapacity) * 100)
                : 0;

            // Prepare response with additional useful data
            const responseData = {
                success: true,
                timestamp: new Date().toISOString(),
                data: {
                    totalPumps: parseInt(results[0]?.totalPumps) || 0,
                    totalFuelSalesMonth: parseFloat(results[0]?.totalFuelSalesMonth) || 0,
                    todayFuelSales: parseFloat(results[0]?.todayFuelSales) || 0,
                    lowStockCount,
                    inventory,
                    summary: {
                        totalCapacity,
                        totalStock,
                        overallUtilization,
                        fuelTypes: inventory.length,
                        totalTanks: inventory.reduce((sum, item) => sum + (item.tankCount || 0), 0)
                    }
                }
            };

            // Commit transaction
            await connection.commit();

            // Log successful request (optional)
            logger.info('Dashboard data fetched successfully', {
                totalPumps: responseData.data.totalPumps,
                fuelTypes: inventory.length,
                lowStockCount
            });

            res.json(responseData);

        } catch (error) {
            // Rollback transaction on error
            await connection.rollback();
            throw error;
        } finally {
            // Always release connection back to pool
            connection.release();
        }

    } catch (err) {
        console.error('Error in getPetrolPumpDashboard:', err);

        // Handle specific MySQL errors
        if (err.code === 'ER_NO_SUCH_TABLE') {
            // Return safe default for missing tables
            return res.json({
                success: true,
                timestamp: new Date().toISOString(),
                data: {
                    totalPumps: 0,
                    totalFuelSalesMonth: 0,
                    todayFuelSales: 0,
                    lowStockCount: 0,
                    inventory: [],
                    summary: {
                        totalCapacity: 0,
                        totalStock: 0,
                        overallUtilization: 0,
                        fuelTypes: 0,
                        totalTanks: 0
                    }
                },
                warnings: ['Database tables are not fully configured']
            });
        }

        // Handle connection errors
        if (err.code === 'ETIMEDOUT' || err.code === 'ECONNREFUSED') {
            return res.status(503).json({
                success: false,
                message: 'Database service temporarily unavailable',
                error: 'DB_CONNECTION_FAILED'
            });
        }

        // Generic error response
        res.status(500).json({
            success: false,
            message: 'Failed to fetch dashboard data',
            error: process.env.NODE_ENV === 'development' ? err.message : 'INTERNAL_SERVER_ERROR',
            code: err.code || 'UNKNOWN_ERROR'
        });
    }
};

/** Get date range [dateFrom, dateTo] for period (daily, weekly, monthly, yearly), anchored to a selected date. */
function getDateRangeForPeriod(period, anchorDateStr = getLocalDateStr()) {
    const anchorDate = new Date(`${anchorDateStr}T00:00:00`);
    const base = isNaN(anchorDate.getTime()) ? new Date() : anchorDate;
    const today = getLocalDateStr(base);
    const p = (period || 'daily').toLowerCase();
    if (p === 'daily') return { dateFrom: today, dateTo: today };
    if (p === 'weekly') {
        const d = new Date(base);
        d.setDate(d.getDate() - 6);
        return { dateFrom: getLocalDateStr(d), dateTo: today };
    }
    if (p === 'monthly') {
        const y = base.getFullYear(), m = String(base.getMonth() + 1).padStart(2, '0');
        return { dateFrom: `${y}-${m}-01`, dateTo: today };
    }
    if (p === 'yearly') {
        const y = base.getFullYear();
        return { dateFrom: `${y}-01-01`, dateTo: today };
    }
    return { dateFrom: today, dateTo: today };
}

exports.getPumpDashboardData_old = async (req, res) => {

    let connection;
    try {

        connection = await db.getConnection();
        const pumpId = req.query.pump_id;
        const minimal = req.query.minimal === '1' || req.query.minimal === 'true';
        const period = (req.query.period || 'daily').toLowerCase();
        const requestedEntryDate = String(req.query.entry_date || '').trim();
        const hasExplicitDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedEntryDate);

        if (!pumpId) {
            return res.status(400).json({ message: 'pump_id is required' });
        }

        const today = getLocalDateStr();
        const targetDate = hasExplicitDate ? requestedEntryDate : today;
        const { dateFrom, dateTo } = getDateRangeForPeriod(period, targetDate);
        //console.log('Date From ' + dateFrom + 'Date To ' + dateTo)
        //console.log(`getPumpDashboardData: pump_id=${pumpId}, minimal=${minimal}, period=${period}, entry_date=${requestedEntryDate}, hasExplicitDate=${hasExplicitDate}`);
        // Get selected date entry first (DATE() so DATETIME column compares correctly)
        let [todayEntry] = await connection.execute(
            `SELECT id, entry_date FROM daily_sales_entries WHERE pump_id = ? AND DATE(entry_date) = ? AND Active = 1 LIMIT 1`,
            [pumpId, targetDate]
        );

        let todayEntryId = todayEntry && todayEntry[0] ? todayEntry[0].id : null;
        let entryDateUsed = targetDate;

        // Fallback to latest only when no explicit date was requested.
        /* if (!todayEntryId && !hasExplicitDate) {
            const [latestEntry] = await db.execute(
                `SELECT id, entry_date FROM daily_sales_entries WHERE pump_id = ? AND Active = 1 ORDER BY entry_date DESC LIMIT 1`,
                [pumpId]
            );
            if (latestEntry && latestEntry[0]) {
                todayEntryId = latestEntry[0].id;
                const d = latestEntry[0].entry_date;
                entryDateUsed = d ? (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10)) : today;
            }
        } */

        // Minimal mode: only Today's Sales + Cash Sales (2 cards) - 3 queries in parallel
        if (minimal) {
            const [salesAndLitersResult, creditSalesResult, mobileOilResult, unloadNotificationsResult] = await Promise.all([
                todayEntryId ? connection.execute(
                    `SELECT 
                        SUM(nr.sales_amount) as total_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.sales_amount ELSE 0 END) as petrol_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.sales_amount ELSE 0 END) as diesel_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.total_sold ELSE 0 END) as petrol_liters,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.total_sold ELSE 0 END) as diesel_liters
                    FROM nozzle_readings nr
                    JOIN nozzles n ON nr.nozzle_id = n.id
                    JOIN machines m ON n.machine_id = m.id
                    WHERE nr.daily_entry_id = ? AND nr.Active = 1`,
                    [todayEntryId]
                ) : Promise.resolve([[]]),
                todayEntryId ? connection.execute(
                    `SELECT COALESCE(SUM(total_amount), 0) as total FROM credit_sales 
                    WHERE daily_entry_id = ? AND Active = 1`,
                    [todayEntryId]
                ) : Promise.resolve([[{ total: 0 }]]),
                connection.execute(
                    `SELECT
                        COALESCE(SUM(mo.total_amount), 0) as total_amount,
                        COALESCE(SUM(mo.liters_sold), 0) as liters_sold
                     FROM mobile_oil_cash_sales mo
                     WHERE mo.Active = 1
                       AND mo.daily_entry_id IN (
                            SELECT dse.id
                            FROM daily_sales_entries dse
                            WHERE dse.pump_id = ?
                              AND DATE(dse.entry_date) = ?
                              AND dse.Active = 1
                       )`,
                    [pumpId, targetDate]
                ),
                connection.execute(
                    `SELECT
                                                fp.id,
                                                COALESCE(fp.fuel_type, 'Fuel') as fuel_type,
                                                fp.purchase_reference as trip_ref,
                                                GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) as liters_remaining
                                         FROM fuel_purchased fp
                                         LEFT JOIN (
                                                SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) as total_unloaded
                                                FROM fuel_unload
                                                WHERE Active = 1
                                                GROUP BY fuel_purchase_id
                                         ) fu ON fu.fuel_purchase_id = fp.id
                                         WHERE fp.Active = 1
                                             AND EXISTS (
                                                        SELECT 1
                                                        FROM trips t
                                                        INNER JOIN pol_sale ps ON ps.trip_id = t.id AND ps.Active = 1
                                                   WHERE CONCAT('Trip#', t.trip_no) COLLATE utf8mb4_unicode_ci = fp.purchase_reference COLLATE utf8mb4_unicode_ci
                                                            AND ps.client_id = ?
                                                            AND DATE(ps.date) = ?
                                             )
                                             AND GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) > 0
                                         ORDER BY fp.id DESC
                                         LIMIT 25`,
                    [pumpId, targetDate]
                )
            ]);
            const salesData = salesAndLitersResult[0] && salesAndLitersResult[0][0] ? salesAndLitersResult[0][0] : {};
            const fuelTotal = parseFloat(salesData.total_sales) || 0;
            const mobileOilRow = mobileOilResult[0] && mobileOilResult[0][0] ? mobileOilResult[0][0] : {};
            const mobileOilSales = parseFloat(mobileOilRow.total_amount) || 0;
            const mobileOilLiters = parseFloat(mobileOilRow.liters_sold) || 0;
            const todayTotalSales = fuelTotal + mobileOilSales;
            const petrolLiters = parseFloat(salesData.petrol_liters) || 0;
            const dieselLiters = parseFloat(salesData.diesel_liters) || 0;
            const creditSales = (creditSalesResult[0] && creditSalesResult[0][0] && parseFloat(creditSalesResult[0][0].total)) || 0;
            const cashSales = todayTotalSales - creditSales;
            const nrMinimal = (await connection.execute(
                `SELECT
                    nr.nozzle_id,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.opening_mechanical_reading,
                    nr.closing_mechanical_reading
                 FROM nozzle_readings nr
                 INNER JOIN nozzles n ON n.id = nr.nozzle_id
                 INNER JOIN machines m ON m.id = n.machine_id
                 INNER JOIN (
                    SELECT
                        nr2.nozzle_id,
                        MAX(nr2.daily_entry_id) AS latest_daily_entry_id
                    FROM nozzle_readings nr2
                    INNER JOIN nozzles n2 ON n2.id = nr2.nozzle_id
                    INNER JOIN machines m2 ON m2.id = n2.machine_id
                    INNER JOIN daily_sales_entries dse2 ON dse2.id = nr2.daily_entry_id AND dse2.Active = 1
                    WHERE nr2.Active = 1
                      AND m2.pump_id = ?
                    GROUP BY nr2.nozzle_id
                 ) latest ON latest.nozzle_id = nr.nozzle_id
                        AND latest.latest_daily_entry_id = nr.daily_entry_id
                 WHERE nr.Active = 1
                   AND m.pump_id = ?`,
                [pumpId, pumpId]
            ))[0] || [];
            const unloadNotifications = (unloadNotificationsResult[0] || []).map((row) => ({
                title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
                detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
            }));
            const parseNum = (v) => (v != null ? parseFloat(v) : null);
            const nozzleReadingsMinimal = (nrMinimal || []).map(row => {
                const od = parseNum(row.opening_digital_reading);
                const cd = parseNum(row.closing_digital_reading);
                const om = parseNum(row.opening_mechanical_reading);
                const cm = parseNum(row.closing_mechanical_reading);
                return {
                    nozzle_id: row.nozzle_id,
                    opening_reading: od ?? om ?? 0,
                    closing_reading: cd ?? cm ?? 0,
                    opening_digital_reading: od,
                    closing_digital_reading: cd,
                    opening_mechanical_reading: om,
                    closing_mechanical_reading: cm
                };
            });
            return res.json({
                entryDateUsed,
                nozzleReadings: nozzleReadingsMinimal,
                todayTotalSales: Math.round(todayTotalSales * 100) / 100,
                petrolSales: 0,
                dieselSales: 0,
                petrolLiters: Math.round(petrolLiters * 100) / 100,
                dieselLiters: Math.round(dieselLiters * 100) / 100,
                mobileOilSales: Math.round(mobileOilSales * 100) / 100,
                mobileOilLiters: Math.round(mobileOilLiters * 100) / 100,
                cashSales: Math.round(cashSales * 100) / 100,
                creditSales: Math.round(creditSales * 100) / 100,
                bankTransfers: 0,
                cashOutflowNet: 0,
                cashOutflowOwner: 0,
                totalExpenses: 0,
                previousDayCash: 0,
                cashInHand: 0,
                outstandingDues: 0,
                staffSalary: 0,
                fuelStock: [],
                salesByFuelType: [],
                weeklyTrend: [],
                unloadNotifications
            });
        }

        // Full mode: use date range for period (daily = single day; weekly/monthly/yearly = aggregate)
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const sevenDaysAgoStr = getLocalDateStr(sevenDaysAgo);

        // Execute all independent queries in parallel for better performance
        const [
            salesAndLitersResult, //1   
            mobileOilResult,    //2
            creditSalesResult,  //3
            bankTransfersResult,  //4
            cashOutflowNetResult, //5
            cashOutflowOwnerResult,  //6
            expensesResult,     //7
            cashInHandResult,   //8
            outstandingDuesResult,  //9
            outstandingDuesCountResult,   //10
            outstandingDuesListResult,   //11
            customerRecoveriesListResult,   //12
            dailyExpensesBreakdownResult,   //13
            dailyExpensesDetailResult,     //14
            fuelStockResult,     //15
            salesByFuelTypeResult,   //16
            tankSalesBreakdownResult,   //17
            weeklyTrendResult,   //18
            nozzleReadingsResult,   //19
            staffSalaryResult,  //20
            unloadNotificationsResult   //21
        ] = await Promise.all([
            // 1. Combined sales and liters over date range (dse in range)
            connection.execute(
                `SELECT 
                    COALESCE(SUM(nr.sales_amount), 0) as total_sales,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.sales_amount ELSE 0 END), 0) as petrol_sales,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.sales_amount ELSE 0 END), 0) as diesel_sales,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.total_sold ELSE 0 END), 0) as petrol_liters,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.total_sold ELSE 0 END), 0) as diesel_liters
                FROM nozzle_readings nr
                JOIN nozzles n ON nr.nozzle_id = n.id
                JOIN machines m ON n.machine_id = m.id
                INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND nr.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ),

            // 2. Mobile oil sales over date range
            connection.execute(
                `SELECT
                    COALESCE(SUM(mo.total_amount), 0) as total_amount,
                    COALESCE(SUM(mo.liters_sold), 0) as liters_sold
                 FROM mobile_oil_cash_sales mo
                                 INNER JOIN daily_sales_entries dse
                                        ON mo.daily_entry_id = dse.id
                                     AND dse.Active = 1
                                 WHERE mo.Active = 1
                                     AND dse.pump_id = ?
                                     AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),

            // 3. Credit sales over date range
            connection.execute(
                `SELECT COALESCE(SUM(cs.total_amount), 0) as total FROM credit_sales cs
                INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND cs.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ),

            // 4. Bank transfers over date range (from cash_outflow_bank table)
            connection.execute(
                `SELECT COALESCE(SUM(cob.amount), 0) as total FROM cash_outflow_bank cob
                INNER JOIN cash_management cm ON cob.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),
            // 5. Cash outflow Net over date range (from cash_outflow_net table)
            connection.execute(
                `SELECT COALESCE(SUM(con.amount), 0) as total FROM cash_outflow_net con
                INNER JOIN cash_management cm ON con.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),
            // 6. Cash outflow Owner over date range (from cash_outflow_owner table)
            connection.execute(
                `SELECT COALESCE(SUM(coo.amount), 0) as total FROM cash_outflow_owner coo
                INNER JOIN cash_management cm ON coo.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),

            // 7. Expenses over date range
            connection.execute(
                `SELECT COALESCE(SUM(de.amount), 0) as total FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ),

            // 8. Cash in hand and previous day cash: latest entry in range (most recent day)
            connection.execute(
                `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day FROM cash_management cm
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                ORDER BY dse.entry_date DESC LIMIT 1`,
                [pumpId, dateFrom, dateTo]
            ),

            // 9. Outstanding dues total: local dues + ws customer dues from customers/pol_sale/recoveries + ws credit sales

            connection.execute(
                `
    WITH customer_list AS (
        SELECT DISTINCT 
            'local' AS customer_type,
            cs.fuel_station_customer_id AS customer_id
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.fuel_station_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
        
        UNION
        
        SELECT DISTINCT 
            'ws' AS customer_type,
            cs.ws_customer_id AS customer_id
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.ws_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
    ),

    credit_sales_totals AS (
        SELECT 
            'local' AS customer_type,
            cs.fuel_station_customer_id AS customer_id,
            SUM(cs.total_amount) AS total_sales
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.fuel_station_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
        GROUP BY cs.fuel_station_customer_id
        
        UNION ALL
        
        SELECT 
            'ws' AS customer_type,
            cs.ws_customer_id AS customer_id,
            SUM(cs.total_amount) AS total_sales
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.ws_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
        GROUP BY cs.ws_customer_id
    ),

    local_ledger AS (
        SELECT 
            customer_id,
            SUM(debit) AS total_debit,
            SUM(credit) AS total_credit
        FROM customer_ledger
        WHERE Active = 1
        GROUP BY customer_id
    ),

    ws_previous_dues AS (
        SELECT 
            id AS customer_id,
            Previous_Dues AS previous_dues
        FROM customers
        WHERE active = 1
    ),

    ws_sales AS (
        SELECT 
            client_id AS customer_id,
            SUM(total_amount) AS total_sales
        FROM pol_sale
        WHERE Active = 1
        GROUP BY client_id
    ),

    ws_recoveries AS (
        SELECT 
            ws_customer_id AS customer_id,
            SUM(amount) AS total_recovered
        FROM fuel_station_customer_recoveries
        WHERE Active = 1 
            AND station_id = ?
            AND ws_customer_id IS NOT NULL
        GROUP BY ws_customer_id
    ),

    customer_dues AS (
        SELECT 
            cl.customer_type,
            cl.customer_id,
            
            CASE 
                WHEN cl.customer_type = 'local' THEN
                    COALESCE(cs.total_sales, 0) + COALESCE(ll.total_debit, 0) - COALESCE(ll.total_credit, 0)
                
                ELSE
                    COALESCE(wpd.previous_dues, 0)
                    + GREATEST(0, 
                        COALESCE(ws.total_sales, 0) - 
                        GREATEST(0, COALESCE(wr.total_recovered, 0) - COALESCE(wpd.previous_dues, 0))
                    )
                    + COALESCE(cs.total_sales, 0)
            END AS customer_due
            
        FROM customer_list cl
        
        LEFT JOIN credit_sales_totals cs 
            ON cl.customer_id = cs.customer_id 
            AND cl.customer_type = cs.customer_type
        
        LEFT JOIN local_ledger ll 
            ON cl.customer_id = ll.customer_id 
            AND cl.customer_type = 'local'
        
        LEFT JOIN ws_previous_dues wpd 
            ON cl.customer_id = wpd.customer_id 
            AND cl.customer_type = 'ws'
        
        LEFT JOIN ws_sales ws 
            ON cl.customer_id = ws.customer_id 
            AND cl.customer_type = 'ws'
        
        LEFT JOIN ws_recoveries wr 
            ON cl.customer_id = wr.customer_id 
            AND cl.customer_type = 'ws'
    )

    SELECT 
        COALESCE(SUM(GREATEST(customer_due, 0)), 0) AS total_due
    FROM customer_dues
    `,
                [
                    pumpId, dateFrom, dateTo,  // customer_list - local
                    pumpId, dateFrom, dateTo,  // customer_list - ws
                    pumpId, dateFrom, dateTo,  // credit_sales_totals - local
                    pumpId, dateFrom, dateTo,  // credit_sales_totals - ws
                    pumpId                     // ws_recoveries - station_id
                ]
            ),

            // 10. Outstanding dues count with date filter
            connection.execute(
                `SELECT COUNT(*) AS cnt
                FROM (
                    SELECT
                        base.customer_type,
                        base.customer_id,
                        GREATEST(
                            CASE
                                WHEN base.customer_type = 'local'
                                    THEN CASE
                                        WHEN COALESCE(cl.debit_total, 0) > 0
                                            THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0)
                                        ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0)
                                    END
                                ELSE (
                                    COALESCE(wc.previous_dues, 0) +
                                    GREATEST(
                                        0,
                                        COALESCE(ws_sales.total_sales_amount, 0) -
                                        GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(wc.previous_dues, 0))
                                    ) +
                                    COALESCE(cs.credit_sales_total, 0)
                                )
                            END,
                            0
                        ) AS customer_due
                    FROM (
                        -- local customers with date filter
                        SELECT DISTINCT 'local' AS customer_type, cs.fuel_station_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        
                        UNION
                        
                        -- WS customers with date filter
                        SELECT DISTINCT 'ws' AS customer_type, cs.ws_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ) base
                    
                    LEFT JOIN (
                        SELECT
                            'local' AS customer_type,
                            cs.fuel_station_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.fuel_station_customer_id
                        
                        UNION ALL
                        
                        SELECT
                            'ws' AS customer_type,
                            cs.ws_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.ws_customer_id
                    ) cs ON base.customer_id = cs.customer_id AND base.customer_type = cs.customer_type
                    
                    LEFT JOIN (
                        SELECT
                            c.id AS customer_id,
                            COALESCE(c.Previous_Dues, 0) AS previous_dues
                        FROM customers c
                        WHERE c.active = 1
                    ) wc ON base.customer_id = wc.customer_id AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            ps.client_id AS customer_id,
                            COALESCE(SUM(ps.total_amount), 0) AS total_sales_amount
                        FROM pol_sale ps
                        WHERE ps.Active = 1
                        GROUP BY ps.client_id
                    ) ws_sales ON base.customer_id = ws_sales.customer_id AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            customer_id,
                            COALESCE(SUM(debit), 0) AS debit_total,
                            COALESCE(SUM(credit), 0) AS credit_total
                        FROM customer_ledger
                        WHERE Active = 1
                        GROUP BY customer_id
                    ) cl ON base.customer_id = cl.customer_id AND base.customer_type = 'local'
                    
                    LEFT JOIN (
                        SELECT
                            fscr.ws_customer_id AS customer_id,
                            COALESCE(SUM(fscr.amount), 0) AS total_recovery
                        FROM fuel_station_customer_recoveries fscr
                        WHERE fscr.Active = 1
                            AND fscr.station_id = ?
                            AND fscr.ws_customer_id IS NOT NULL
                        GROUP BY fscr.ws_customer_id
                    ) ws_recovery ON base.customer_id = ws_recovery.customer_id AND base.customer_type = 'ws'
                ) dues
                WHERE customer_due > 0`,
                [
                    // Base - local (3 params)
                    pumpId, dateFrom, dateTo,
                    // Base - WS (3 params)
                    pumpId, dateFrom, dateTo,
                    // Credit sales - local (3 params)
                    pumpId, dateFrom, dateTo,
                    // Credit sales - WS (3 params)
                    pumpId, dateFrom, dateTo,
                    // Recoveries station_id (1 param)
                    pumpId
                ]
            ),

            //11. Outstanding dues customer list with date filter
            /*  db.execute(
                 `
     SELECT 
         base.customer_type,
         base.customer_id,
         COALESCE(
             CASE 
                 WHEN base.customer_type = 'local' THEN fsc.customer_name
                 ELSE wc.name
             END, 
             ''
         ) AS customer_name,
         COALESCE(
             CASE 
                 WHEN base.customer_type = 'local' THEN fsc.phone_number
                 ELSE wc.phone
             END, 
             ''
         ) AS customer_phone,
         GREATEST(
             CASE
                 WHEN base.customer_type = 'local'
                     THEN CASE WHEN COALESCE(cl.debit_total, 0) > 0 THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0) ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0) END
                 ELSE (
                     COALESCE(wc.Previous_Dues, 0) +
                     GREATEST(
                         0,
                         COALESCE(ws_sales.total_sales_amount, 0) -
                         GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(wc.Previous_Dues, 0))
                     ) +
                     COALESCE(cs.credit_sales_total, 0)
                 )
             END,
             0
         ) AS remaining_amount,
         cs.first_credit_date AS due_since,
         COALESCE(
             CASE 
                 WHEN base.customer_type = 'local' THEN lp.last_payment_amount
                 ELSE ws_recovery.last_recovery_amount
             END, 
             0
         ) AS last_payment,
         CASE 
             WHEN base.customer_type = 'local' THEN NULL
             ELSE ws_recovery.last_recovery_date
         END AS recovery_date,
         COALESCE(
             CASE 
                 WHEN base.customer_type = 'local' THEN lp.last_payment_amount
                 ELSE ws_recovery.last_recovery_amount
             END, 
             0
         ) AS recovery_last_amount,
         DATEDIFF(CURDATE(), cs.first_credit_date) AS due_since_days
     FROM (
         -- Get all local customers with credit sales in date range
         SELECT DISTINCT 'local' AS customer_type, cs.fuel_station_customer_id AS customer_id
         FROM credit_sales cs
         INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
         WHERE dse.pump_id = ? 
             AND cs.Active = 1 
             AND cs.fuel_station_customer_id IS NOT NULL
             AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
         
         UNION
         
         -- Get all WS customers with credit sales in date range
         SELECT DISTINCT 'ws' AS customer_type, cs.ws_customer_id AS customer_id
         FROM credit_sales cs
         INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
         WHERE dse.pump_id = ? 
             AND cs.Active = 1 
             AND cs.ws_customer_id IS NOT NULL
             AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
     ) base
     
     -- For local customers: Join directly to fuel_station_customer table
     LEFT JOIN fuel_station_customer fsc 
         ON base.customer_id = fsc.customer_id 
         AND fsc.Active = 1 
         AND base.customer_type = 'local'
     
     -- For WS customers: Join directly to customers table
     LEFT JOIN customers wc 
         ON base.customer_id = wc.id 
         AND wc.active = 1 
         AND base.customer_type = 'ws'
     
     -- Credit sales totals with first credit date
     LEFT JOIN (
         SELECT
             'local' AS customer_type,
             cs.fuel_station_customer_id AS customer_id,
             COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total,
             MIN(DATE(dse.entry_date)) AS first_credit_date
         FROM credit_sales cs
         INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
         WHERE dse.pump_id = ? 
             AND cs.Active = 1 
             AND cs.fuel_station_customer_id IS NOT NULL
             AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
         GROUP BY cs.fuel_station_customer_id
         
         UNION ALL
         
         SELECT
             'ws' AS customer_type,
             cs.ws_customer_id AS customer_id,
             COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total,
             MIN(DATE(dse.entry_date)) AS first_credit_date
         FROM credit_sales cs
         INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
         WHERE dse.pump_id = ? 
             AND cs.Active = 1 
             AND cs.ws_customer_id IS NOT NULL
             AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
         GROUP BY cs.ws_customer_id
     ) cs ON base.customer_id = cs.customer_id AND base.customer_type = cs.customer_type
     
     -- WS sales (POL sales)
     LEFT JOIN (
         SELECT
             ps.client_id AS customer_id,
             COALESCE(SUM(ps.total_amount), 0) AS total_sales_amount
         FROM pol_sale ps
         WHERE ps.Active = 1
         GROUP BY ps.client_id
     ) ws_sales ON base.customer_id = ws_sales.customer_id AND base.customer_type = 'ws'
     
     -- Local customer ledger
     LEFT JOIN (
         SELECT
             cl.customer_id,
             COALESCE(SUM(cl.debit), 0) AS debit_total,
             COALESCE(SUM(cl.credit), 0) AS credit_total
         FROM customer_ledger cl
         WHERE cl.Active = 1
         GROUP BY cl.customer_id
     ) cl ON base.customer_id = cl.customer_id AND base.customer_type = 'local'
     
     -- WS recoveries with last recovery info
     LEFT JOIN (
         SELECT
             fscr.ws_customer_id AS customer_id,
             COALESCE(SUM(fscr.amount), 0) AS total_recovery,
             MAX(fscr.amount) AS last_recovery_amount,
             MAX(fscr.recovery_date) AS last_recovery_date
         FROM fuel_station_customer_recoveries fscr
         WHERE fscr.Active = 1
             AND fscr.station_id = ?
             AND fscr.ws_customer_id IS NOT NULL
         GROUP BY fscr.ws_customer_id
     ) ws_recovery ON base.customer_id = ws_recovery.customer_id AND base.customer_type = 'ws'
     
     -- Local last payment from ledger
     LEFT JOIN (
         SELECT
             customer_id,
             MAX(credit) AS last_payment_amount
         FROM customer_ledger
         WHERE Active = 1 AND credit > 0
         GROUP BY customer_id
     ) lp ON base.customer_id = lp.customer_id AND base.customer_type = 'local'
     
     WHERE GREATEST(
         CASE
             WHEN base.customer_type = 'local'
                 THEN CASE WHEN COALESCE(cl.debit_total, 0) > 0 THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0) ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0) END
             ELSE (
                 COALESCE(wc.Previous_Dues, 0) +
                 GREATEST(
                     0,
                     COALESCE(ws_sales.total_sales_amount, 0) -
                     GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(wc.Previous_Dues, 0))
                 ) +
                 COALESCE(cs.credit_sales_total, 0)
             )
         END,
         0
     ) > 0
     ORDER BY remaining_amount DESC
     `,
                 [
                     // Base subquery - local customers (3 params)
                     pumpId, dateFrom, dateTo,
                     // Base subquery - WS customers (3 params)
                     pumpId, dateFrom, dateTo,
                     // Credit sales totals - local (3 params)
                     pumpId, dateFrom, dateTo,
                     // Credit sales totals - WS (3 params)
                     pumpId, dateFrom, dateTo,
                     // Recoveries - station_id (1 param)
                     pumpId
                 ]
             ), */
            connection.execute(
                ` SELECT 
                        base.customer_type,
                        base.customer_id,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN fsc.customer_name
                                WHEN base.customer_type = 'ws' THEN COALESCE(wc.name, pp.name, 'Unknown')
                                ELSE NULL
                            END, 
                            'Unknown'
                        ) AS customer_name,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN fsc.phone_number
                                WHEN base.customer_type = 'ws' THEN COALESCE(wc.phone, 'Not Available')
                                ELSE NULL
                            END, 
                            ''
                        ) AS customer_phone,
                        GREATEST(
                            CASE
                                WHEN base.customer_type = 'local'
                                    THEN CASE
                                        WHEN COALESCE(cl.debit_total, 0) > 0
                                            THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0)
                                        ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0)
                                    END
                                ELSE (
                                    COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0) +
                                    GREATEST(
                                        0,
                                        COALESCE(ws_sales.total_sales_amount, 0) -
                                        GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0))
                                    ) +
                                    COALESCE(cs.credit_sales_total, 0)
                                )
                            END,
                            0
                        ) AS remaining_amount,
                        cs.first_credit_date AS due_since,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN lp.last_payment_amount
                                ELSE ws_recovery.last_recovery_amount
                            END, 
                            0
                        ) AS last_payment,
                        CASE 
                            WHEN base.customer_type = 'local' THEN NULL
                            ELSE ws_recovery.last_recovery_date
                        END AS recovery_date,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN lp.last_payment_amount
                                ELSE ws_recovery.last_recovery_amount
                            END, 
                            0
                        ) AS recovery_last_amount,
                        DATEDIFF(CURDATE(), cs.first_credit_date) AS due_since_days
                    FROM (
                        -- Get all local customers with credit sales in date range
                        SELECT DISTINCT 'local' AS customer_type, cs.fuel_station_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        
                        UNION
                        
                        -- Get all WS customers with credit sales in date range
                        SELECT DISTINCT 'ws' AS customer_type, cs.ws_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ) base
                    
                    -- For local customers: Join directly to fuel_station_customer table
                    LEFT JOIN fuel_station_customer fsc 
                        ON base.customer_id = fsc.customer_id 
                        AND fsc.Active = 1 
                        AND base.customer_type = 'local'
                    
                    -- For WS customers: First try to join to customers table
                    LEFT JOIN customers wc 
                        ON base.customer_id = wc.id 
                        AND base.customer_type = 'ws'
                    
                    -- For WS customers: Also try to join to petrol_pumps table
                    LEFT JOIN petrol_pumps pp 
                        ON base.customer_id = pp.id 
                        AND pp.Active = 1 
                        AND base.customer_type = 'ws'
                    
                    -- Credit sales totals with first credit date
                    LEFT JOIN (
                        SELECT
                            'local' AS customer_type,
                            cs.fuel_station_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total,
                            MIN(DATE(dse.entry_date)) AS first_credit_date
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.fuel_station_customer_id
                        
                        UNION ALL
                        
                        SELECT
                            'ws' AS customer_type,
                            cs.ws_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total,
                            MIN(DATE(dse.entry_date)) AS first_credit_date
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.ws_customer_id
                    ) cs ON base.customer_id = cs.customer_id AND base.customer_type = cs.customer_type
                    
                    -- WS sales (POL sales)
                    LEFT JOIN (
                        SELECT
                            ps.client_id AS customer_id,
                            COALESCE(SUM(ps.total_amount), 0) AS total_sales_amount
                        FROM pol_sale ps
                        WHERE ps.Active = 1
                        GROUP BY ps.client_id
                    ) ws_sales ON base.customer_id = ws_sales.customer_id AND base.customer_type = 'ws'
                    
                    -- Local customer ledger
                    LEFT JOIN (
                        SELECT
                            cl.customer_id,
                            COALESCE(SUM(cl.debit), 0) AS debit_total,
                            COALESCE(SUM(cl.credit), 0) AS credit_total
                        FROM customer_ledger cl
                        WHERE cl.Active = 1
                        GROUP BY cl.customer_id
                    ) cl ON base.customer_id = cl.customer_id AND base.customer_type = 'local'
                    
                    -- WS recoveries with last recovery info
                    LEFT JOIN (
                        SELECT
                            fscr.ws_customer_id AS customer_id,
                            COALESCE(SUM(fscr.amount), 0) AS total_recovery,
                            MAX(fscr.amount) AS last_recovery_amount,
                            MAX(fscr.recovery_date) AS last_recovery_date
                        FROM fuel_station_customer_recoveries fscr
                        WHERE fscr.Active = 1
                            AND fscr.station_id = ?
                            AND fscr.ws_customer_id IS NOT NULL
                        GROUP BY fscr.ws_customer_id
                    ) ws_recovery ON base.customer_id = ws_recovery.customer_id AND base.customer_type = 'ws'
                    
                    -- Local last payment from ledger
                    LEFT JOIN (
                        SELECT
                            customer_id,
                            MAX(credit) AS last_payment_amount
                        FROM customer_ledger
                        WHERE Active = 1 AND credit > 0
                        GROUP BY customer_id
                    ) lp ON base.customer_id = lp.customer_id AND base.customer_type = 'local'
                    
                    WHERE GREATEST(
                        CASE
                            WHEN base.customer_type = 'local'
                                THEN CASE WHEN COALESCE(cl.debit_total, 0) > 0 THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0) ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0) END
                            ELSE (
                                COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0) +
                                GREATEST(
                                    0,
                                    COALESCE(ws_sales.total_sales_amount, 0) -
                                    GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0))
                                ) +
                                COALESCE(cs.credit_sales_total, 0)
                            )
                        END,
                        0
                    ) > 0
                    ORDER BY remaining_amount DESC
                    `,
                [
                    // Base subquery - local customers (3 params)
                    pumpId, dateFrom, dateTo,
                    // Base subquery - WS customers (3 params)
                    pumpId, dateFrom, dateTo,
                    // Credit sales totals - local (3 params)
                    pumpId, dateFrom, dateTo,
                    // Credit sales totals - WS (3 params)
                    pumpId, dateFrom, dateTo,
                    // Recoveries - station_id (1 param)
                    pumpId
                ]
            ),
            // 12. Customer recoveries list from fuel_station_customer_recoveries (local + ws mapping)
            connection.execute(
                `SELECT
                    agg.customer_type,
                    agg.customerId,
                    CASE
                        WHEN agg.customer_type = 'ws'
                            THEN COALESCE(wc.name, CONCAT('Customer #', agg.customerId))
                        ELSE COALESCE(fsc.customer_name, CONCAT('Customer #', agg.customerId))
                    END AS customer_name,
                    agg.remaining_amount,
                    NULL AS due_since,
                    0 AS last_payment,
                    agg.recovery_last_amount,
                    agg.recovery_date
                 FROM (
                     SELECT
                         CASE
                             WHEN fscr.ws_customer_id IS NOT NULL THEN 'ws'
                             ELSE 'local'
                         END AS customer_type,
                         COALESCE(fscr.ws_customer_id, fscr.customer_id) AS customerId,
                         COALESCE(SUM(fscr.amount), 0) AS remaining_amount,
                         MAX(fscr.amount) AS recovery_last_amount,
                         MAX(DATE(fscr.recovery_date)) AS recovery_date
                     FROM fuel_station_customer_recoveries fscr
                     WHERE fscr.Active = 1
                       AND fscr.station_id = ?
                       AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                       AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)
                     GROUP BY
                         CASE
                             WHEN fscr.ws_customer_id IS NOT NULL THEN 'ws'
                             ELSE 'local'
                         END,
                         COALESCE(fscr.ws_customer_id, fscr.customer_id)
                 ) agg
                 LEFT JOIN fuel_station_customer fsc
                        ON agg.customer_type = 'local'
                       AND agg.customerId = fsc.customer_id
                       AND fsc.Active = 1
                 LEFT JOIN customers wc
                        ON agg.customer_type = 'ws'
                       AND agg.customerId = wc.id
                       AND wc.active = 1
                 ORDER BY agg.remaining_amount DESC, agg.recovery_date DESC
                 LIMIT 15`,
                [pumpId, dateFrom, dateTo]
            ),
            // 13. Daily expenses breakdown by category (with category name from expense_categories)
            connection.execute(
                `SELECT COALESCE(ec.name, 'Other') as expense_category_name, SUM(de.amount) as amount
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1
                GROUP BY de.expense_category, ec.name
                ORDER BY amount DESC`,
                [pumpId, dateFrom, dateTo]
            ),
            // 14. Daily expenses detail (each row with category name from expense_categories)
            connection.execute(
                `SELECT COALESCE(ec.name, 'Other') as expense_category_name, de.amount, de.description, DATE(dse.entry_date) as entry_date
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1
                ORDER BY dse.entry_date DESC, de.id DESC`,
                [pumpId, dateFrom, dateTo]
            ),

            // 15. Fuel stock - fetched via nozzles table
            connection.execute(
                `SELECT DISTINCT
                    ft.id AS tank_id,
                    ft.tank_number,
                    ft.fuel_type,
                    ft.current_level,
                    ft.capacity,
                    ft.low_alert_level,
                    COALESCE((
                        SELECT dti.opening_level
                        FROM daily_tank_inventory dti
                        INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id AND dse.Active = 1
                        WHERE dti.Active = 1
                          AND dti.tank_id = ft.id
                          AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        ORDER BY dse.entry_date DESC, dti.id DESC
                        LIMIT 1
                    ), 0) AS old_stock,
                                        CASE
                                                WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                                                    OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                                                THEN COALESCE((
                                                        SELECT SUM(mop.liters_purchased)
                                                        FROM mobile_oil_purchase mop
                                                        WHERE (mop.active = 1 OR mop.active IS NULL)
                                                            AND mop.pump_id = ft.pump_id
                                                            AND DATE(mop.cd) BETWEEN ? AND ?
                                                ), 0)
                                                ELSE COALESCE((
                                                        SELECT SUM(fu.liters_unloaded)
                                                        FROM fuel_unload fu
                                                        WHERE fu.Active = 1
                                                            AND fu.fuel_tank_id = ft.id
                                                            AND DATE(fu.CD) BETWEEN ? AND ?
                                                ), 0)
                                        END AS supply_purchased,
                                        COALESCE((
                                                SELECT SUM(nr.total_sold)
                                                FROM nozzle_readings nr
                                                INNER JOIN nozzles n ON n.id = nr.nozzle_id
                                                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND dse.Active = 1
                                                WHERE nr.Active = 1
                                                    AND n.tank_id = ft.id
                                                    AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                                        ), 0) AS sold_liters,
                                        COALESCE((
                                                SELECT SUM(tr.liters_returned)
                                                FROM tank_returns tr
                                                INNER JOIN daily_sales_entries dse ON dse.id = tr.daily_entry_id AND dse.Active = 1
                                                WHERE tr.Active = 1
                                                    AND tr.fuel_tank_id = ft.id
                                                    AND dse.pump_id = ?
                                                    AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                                        ), 0) AS returned_liters,
                    COALESCE((
                        SELECT pdr.volume_liters
                        FROM physical_dip_readings pdr
                        WHERE pdr.Active = 1
                          AND pdr.tank_id = ft.id
                          AND DATE(COALESCE(pdr.reading_time, pdr.CD)) BETWEEN ? AND ?
                        ORDER BY COALESCE(pdr.reading_time, pdr.CD) DESC, pdr.id DESC
                        LIMIT 1
                    ), 0) AS dip_stock,
                    COALESCE((
                    SELECT fta.adjustment_value
                    FROM fuel_tank_adjustments fta
                    WHERE fta.tank_id = ft.id
                    AND fta.Active = 1
                    ORDER BY fta.CD DESC
                    LIMIT 1
                ), 0) AS last_adjustment   -- <-- new column
                FROM fuel_tanks ft
                LEFT JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                WHERE ft.pump_id = ? AND ft.Active = 1
                ORDER BY ft.fuel_type, ft.tank_number, ft.id`,
                [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, pumpId, dateFrom, dateTo, dateFrom, dateTo, pumpId]
            ),

            // 16. Sales by fuel type (last 7 days)
            connection.execute(
                `SELECT 
                    n.nozzle_type as fuel_type,
                    SUM(nr.sales_amount) as total_sales
                FROM nozzle_readings nr
                INNER JOIN nozzles n ON nr.nozzle_id = n.id
                INNER JOIN machines m ON n.machine_id = m.id
                INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                WHERE dse.pump_id = ? AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= ? 
                AND nr.Active = 1 AND dse.Active = 1
                GROUP BY n.nozzle_type`,
                [pumpId, sevenDaysAgoStr, today]
            ),

            // 17. Tank-wise sold liters for selected period
            connection.execute(
                `
                SELECT
                    ft.id AS tank_id,
                    ft.fuel_type,
                    ft.tank_number,
                    COALESCE(SUM(nr.total_sold), 0) AS sold_liters
                FROM fuel_tanks ft
                INNER JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                INNER JOIN nozzle_readings nr ON nr.nozzle_id = n.id AND nr.Active = 1
                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id 
                    AND dse.Active = 1 
                    AND dse.pump_id = ?
                    AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                WHERE ft.pump_id = ?
                    AND ft.Active = 1
                    AND ft.fuel_type NOT IN ('Mobile Oil', 'mobile oil')
                GROUP BY ft.id, ft.fuel_type, ft.tank_number
                ORDER BY ft.fuel_type, ft.tank_number, ft.id
                `,
                [pumpId, dateFrom, dateTo, pumpId]
            ),

            // 18. Weekly trend (last 7 days) - optimized
            connection.execute(
                `SELECT 
                    DATE(dse.entry_date) as entry_date,
                    COALESCE(SUM(nr.sales_amount), 0) as daily_sales
                FROM daily_sales_entries dse
                LEFT JOIN nozzle_readings nr ON dse.id = nr.daily_entry_id AND nr.Active = 1
                WHERE dse.pump_id = ? AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= ? 
                AND dse.Active = 1
                GROUP BY DATE(dse.entry_date)
                ORDER BY DATE(dse.entry_date) ASC`,
                [pumpId, sevenDaysAgoStr, today]
            ),
            // 19. Latest nozzle readings per nozzle by daily_entry_id for selected pump
            connection.execute(
                `SELECT
                    nr.nozzle_id,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.opening_mechanical_reading,
                    nr.closing_mechanical_reading
                 FROM nozzle_readings nr
                 INNER JOIN nozzles n ON n.id = nr.nozzle_id
                 INNER JOIN machines m ON m.id = n.machine_id
                 INNER JOIN (
                    SELECT
                        nr2.nozzle_id,
                        MAX(nr2.daily_entry_id) AS latest_daily_entry_id
                    FROM nozzle_readings nr2
                    INNER JOIN nozzles n2 ON n2.id = nr2.nozzle_id
                    INNER JOIN machines m2 ON m2.id = n2.machine_id
                    INNER JOIN daily_sales_entries dse2 ON dse2.id = nr2.daily_entry_id AND dse2.Active = 1
                    WHERE nr2.Active = 1
                      AND m2.pump_id = ?
                    GROUP BY nr2.nozzle_id
                 ) latest ON latest.nozzle_id = nr.nozzle_id
                        AND latest.latest_daily_entry_id = nr.daily_entry_id
                 WHERE nr.Active = 1
                   AND m.pump_id = ?`,
                [pumpId, pumpId]
            ),

            // 20. Staff advance credit over date range
            connection.execute(
                `SELECT COALESCE(SUM(sas.debit), 0) as total
                FROM staff_advance_salary sas
                INNER JOIN cash_management cm ON sas.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ?
                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                AND sas.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ), ,

            // 21. Self-customer sales that should be unloaded in respective tanks.
            connection.execute(
                `SELECT
                            fp.id,
                            COALESCE(fp.fuel_type, 'Fuel') as fuel_type,
                            fp.purchase_reference as trip_ref,
                            GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) as liters_remaining
                        FROM fuel_purchased fp
                        LEFT JOIN (
                            SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) as total_unloaded
                            FROM fuel_unload
                            WHERE Active = 1
                            GROUP BY fuel_purchase_id
                        ) fu ON fu.fuel_purchase_id = fp.id
                        WHERE fp.Active = 1
                            AND EXISTS (
                                    SELECT 1
                                    FROM trips t
                                    INNER JOIN pol_sale ps ON ps.trip_id = t.id AND ps.Active = 1
                                WHERE CONCAT('Trip#', t.trip_no) COLLATE utf8mb4_unicode_ci = fp.purchase_reference COLLATE utf8mb4_unicode_ci
                                        AND ps.client_id = ?
                                        AND DATE(ps.date) BETWEEN ? AND ?
                            )
                            AND GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) > 0
                        ORDER BY fp.id DESC
                        LIMIT 50`,
                [pumpId, dateFrom, dateTo]
            )
        ]);

        // Process results
        //console.log('Pump:', pumpId + ', Date Range:', dateFrom, 'to', dateTo);

        const salesData = salesAndLitersResult[0] && salesAndLitersResult[0][0] ? salesAndLitersResult[0][0] : {};
        const fuelTotal = parseFloat(salesData.total_sales) || 0;
        const mobileOilRow = mobileOilResult[0] && mobileOilResult[0][0] ? mobileOilResult[0][0] : {};
        const mobileOilSales = parseFloat(mobileOilRow.total_amount) || 0;
        const mobileOilLiters = parseFloat(mobileOilRow.liters_sold) || 0;
        const todayTotalSales = fuelTotal + mobileOilSales;
        const petrolSales = parseFloat(salesData.petrol_sales) || 0;
        const dieselSales = parseFloat(salesData.diesel_sales) || 0;
        const petrolLiters = parseFloat(salesData.petrol_liters) || 0;
        const dieselLiters = parseFloat(salesData.diesel_liters) || 0;

        const creditSales = (creditSalesResult[0] && creditSalesResult[0][0] && parseFloat(creditSalesResult[0][0].total)) || 0;
        const bankTransfers = (bankTransfersResult[0] && bankTransfersResult[0][0] && parseFloat(bankTransfersResult[0][0].total)) || 0;
        const cashOutflowNet = (cashOutflowNetResult[0] && cashOutflowNetResult[0][0] && parseFloat(cashOutflowNetResult[0][0].total)) || 0;
        const cashOutflowOwner = (cashOutflowOwnerResult[0] && cashOutflowOwnerResult[0][0] && parseFloat(cashOutflowOwnerResult[0][0].total)) || 0;
        const cashSales = todayTotalSales - creditSales;
        const totalExpenses = (expensesResult[0] && expensesResult[0][0] && parseFloat(expensesResult[0][0].total)) || 0;
        const cashInHandRow = cashInHandResult[0] && cashInHandResult[0][0] ? cashInHandResult[0][0] : {};
        const cashInHand = parseFloat(cashInHandRow.final_cash_in_hand) || 0;
        const previousDayCash = parseFloat(cashInHandRow.cash_from_previous_day) || 0;
        const outstandingDues = (outstandingDuesResult[0] && outstandingDuesResult[0][0] && parseFloat(outstandingDuesResult[0][0].total_due)) || 0;
        const outstandingDuesCount = (outstandingDuesCountResult[0] && outstandingDuesCountResult[0][0] && parseInt(outstandingDuesCountResult[0][0].cnt, 10)) || 0;

        const outstandingDuesList = (outstandingDuesListResult[0] || []).map(row => ({
            customerId: row.customerId,
            customer_name: row.customer_name || 'Unknown',
            remaining_amount: parseFloat(row.remaining_amount) || 0,
            due_since: row.due_since,
            last_payment: parseFloat(row.last_payment) || 0,
            recovery_last_amount: parseFloat(row.recovery_last_amount) || 0,
            recovery_date: row.recovery_date
        }));
        console.log('Outstanding Dues List:', outstandingDuesListResult[0]);
        const customerRecoveriesList = (customerRecoveriesListResult[0] || []).map(row => ({
            customerId: row.customerId,
            customer_name: row.customer_name || 'Unknown',
            remaining_amount: parseFloat(row.remaining_amount) || 0,
            due_since: row.due_since,
            last_payment: parseFloat(row.last_payment) || 0,
            recovery_last_amount: parseFloat(row.recovery_last_amount) || 0,
            recovery_date: row.recovery_date
        }));
        const customerRecoveries = customerRecoveriesList.reduce((sum, row) => sum + (Number(row.remaining_amount) || 0), 0);
        const dailyExpensesBreakdown = (dailyExpensesBreakdownResult[0] || []).map(row => ({
            expense_category: row.expense_category_name || 'Other',
            amount: parseFloat(row.amount) || 0
        }));
        const dailyExpensesDetail = (dailyExpensesDetailResult[0] || []).map(row => ({
            expense_category: row.expense_category_name != null ? String(row.expense_category_name) : 'Other',
            amount: parseFloat(row.amount) || 0,
            description: row.description != null && String(row.description).trim() !== '' ? String(row.description).trim() : null,
            entry_date: row.entry_date
        }));
        const staffSalary = (staffSalaryResult[0] && staffSalaryResult[0][0] && parseFloat(staffSalaryResult[0][0].total)) || 0;

        const unloadNotifications = (unloadNotificationsResult && unloadNotificationsResult[0])
            ? unloadNotificationsResult[0].map((row) => ({
                title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
                detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
            }))
            : [];

        /*   const unloadNotifications = (unloadNotificationsResult[0] || []).map((row) => ({
              title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
              detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
          })); */

        const fuelStock = (fuelStockResult[0] || []).map(row => {
            const newStock = parseFloat(row.current_level) || 0;
            const dipStock = parseFloat(row.dip_stock) || 0;
            const lowAlertLevel = parseFloat(row.low_alert_level) || 0;
            return {
                tank_id: row.tank_id,
                tank_number: row.tank_number,
                fuel_type: row.fuel_type || 'N/A',
                old_stock: parseFloat(row.old_stock) || 0,
                supply_purchased: parseFloat(row.supply_purchased) || 0,
                sold_liters: parseFloat(row.sold_liters) || 0,
                returned_liters: parseFloat(row.returned_liters) || 0,
                new_stock: newStock,
                dip_stock: dipStock,
                variance: Math.round((dipStock - newStock) * 100) / 100,
                current_level: newStock,
                capacity: parseFloat(row.capacity) || 0,
                is_low_level: newStock <= lowAlertLevel,
                alert_status: newStock <= lowAlertLevel ? 'Low Level Alert' : 'Normal',
                last_adjustment: parseFloat(row.last_adjustment) || 0
            };
        });

        const salesByFuelType = (salesByFuelTypeResult[0] || []).map(row => ({
            fuel_type: row.fuel_type || 'N/A',
            total_sales: parseFloat(row.total_sales) || 0
        }));

        const tankSalesBreakdown = (tankSalesBreakdownResult[0] || []).map(row => {
            const tankNumber = row.tank_number != null ? row.tank_number : row.tank_id;
            return {
                tank_id: row.tank_id,
                tank_name: `${row.fuel_type || 'Fuel'} Tank ${tankNumber}`,
                fuel_type: row.fuel_type || 'N/A',
                sold_liters: Math.round((parseFloat(row.sold_liters) || 0) * 100) / 100
            };
        });

        const weeklyTrend = (weeklyTrendResult[0] || []).map(row => ({
            date: row.entry_date,
            sales: parseFloat(row.daily_sales) || 0
        }));

        const parseNr = (v) => (v != null ? parseFloat(v) : null);
        const nozzleReadings = (nozzleReadingsResult[0] || []).map(row => {
            const od = parseNr(row.opening_digital_reading);
            const cd = parseNr(row.closing_digital_reading);
            const om = parseNr(row.opening_mechanical_reading);
            const cm = parseNr(row.closing_mechanical_reading);
            return {
                nozzle_id: row.nozzle_id,
                opening_reading: od ?? om ?? 0,
                closing_reading: cd ?? cm ?? 0,
                opening_digital_reading: od,
                closing_digital_reading: cd,
                opening_mechanical_reading: om,
                closing_mechanical_reading: cm
            };
        });

        res.json({
            period: period,
            dateFrom,
            dateTo,
            entryDateUsed,
            nozzleReadings,
            todayTotalSales: Math.round(todayTotalSales * 100) / 100,
            petrolSales: Math.round(petrolSales * 100) / 100,
            dieselSales: Math.round(dieselSales * 100) / 100,
            petrolLiters: Math.round(petrolLiters * 100) / 100,
            dieselLiters: Math.round(dieselLiters * 100) / 100,
            mobileOilSales: Math.round(mobileOilSales * 100) / 100,
            mobileOilLiters: Math.round(mobileOilLiters * 100) / 100,
            cashSales: Math.round(cashSales * 100) / 100,
            creditSales: Math.round(creditSales * 100) / 100,
            bankTransfers: Math.round(bankTransfers * 100) / 100,
            cashOutflowNet: Math.round(cashOutflowNet * 100) / 100,
            cashOutflowOwner: Math.round(cashOutflowOwner * 100) / 100,
            totalExpenses: Math.round(totalExpenses * 100) / 100,
            previousDayCash: Math.round(previousDayCash * 100) / 100,
            cashInHand: Math.round(cashInHand * 100) / 100,
            outstandingDues: Math.round(outstandingDues * 100) / 100,
            outstandingDuesCount,
            outstandingDuesList,
            customerRecoveries: Math.round(customerRecoveries * 100) / 100,
            customerRecoveriesList,
            dailyExpensesBreakdown,
            dailyExpensesDetail,
            staffSalary: Math.round(staffSalary * 100) / 100,
            fuelStock,
            salesByFuelType,
            tankSalesBreakdown,
            weeklyTrend,
            unloadNotifications
        });
    } catch (err) {
        console.error('Error getPumpDashboardData:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json({
                nozzleReadings: [],
                todayTotalSales: 0,
                petrolSales: 0,
                dieselSales: 0,
                petrolLiters: 0,
                dieselLiters: 0,
                mobileOilSales: 0,
                mobileOilLiters: 0,
                cashSales: 0,
                creditSales: 0,
                bankTransfers: 0,
                cashOutflowNet: 0,
                cashOutflowOwner: 0,
                totalExpenses: 0,
                previousDayCash: 0,
                cashInHand: 0,
                outstandingDues: 0,
                outstandingDuesCount: 0,
                outstandingDuesList: [],
                dailyExpensesBreakdown: [],
                dailyExpensesDetail: [],
                staffSalary: 0,
                fuelStock: [],
                salesByFuelType: [],
                weeklyTrend: [],
                unloadNotifications: []
            });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    } finally {
        if (connection) {
            connection.release();
        }
    }
};



exports._geetPumpDashboardData = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();
        const pumpId = req.query.pump_id;
        const minimal = req.query.minimal === '1' || req.query.minimal === 'true';
        const period = (req.query.period || 'daily').toLowerCase();
        const requestedEntryDate = String(req.query.entry_date || '').trim();
        const hasExplicitDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedEntryDate);

        if (!pumpId) {
            return res.status(400).json({ message: 'pump_id is required' });
        }

        const today = getLocalDateStr();
        const targetDate = hasExplicitDate ? requestedEntryDate : today;
        const { dateFrom, dateTo } = getDateRangeForPeriod(period, targetDate);

        // Get selected date entry first (sargable index-friendly range)
        let [todayEntry] = await connection.execute(
            `SELECT id, entry_date FROM daily_sales_entries
             WHERE pump_id = ? AND entry_date >= CONCAT(?, ' 00:00:00') AND entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND Active = 1
             LIMIT 1`,
            [pumpId, targetDate, targetDate]
        );

        let todayEntryId = todayEntry && todayEntry[0] ? todayEntry[0].id : null;
        let entryDateUsed = targetDate;

        // Minimal mode: only Today's Sales + Cash Sales (2 cards) - 3 queries in parallel
        if (minimal) {
            const [salesAndLitersResult, creditSalesResult, mobileOilResult, unloadNotificationsResult] = await Promise.all([
                todayEntryId ? connection.execute(
                    `SELECT 
                        SUM(nr.sales_amount) as total_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.sales_amount ELSE 0 END) as petrol_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.sales_amount ELSE 0 END) as diesel_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.total_sold ELSE 0 END) as petrol_liters,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.total_sold ELSE 0 END) as diesel_liters
                    FROM nozzle_readings nr
                    JOIN nozzles n ON nr.nozzle_id = n.id
                    JOIN machines m ON n.machine_id = m.id
                    WHERE nr.daily_entry_id = ? AND nr.Active = 1`,
                    [todayEntryId]
                ) : Promise.resolve([[]]),
                todayEntryId ? connection.execute(
                    `SELECT COALESCE(SUM(total_amount), 0) as total FROM credit_sales 
                    WHERE daily_entry_id = ? AND Active = 1`,
                    [todayEntryId]
                ) : Promise.resolve([[{ total: 0 }]]),
                connection.execute(
                    `SELECT
                        COALESCE(SUM(mo.total_amount), 0) as total_amount,
                        COALESCE(SUM(mo.liters_sold), 0) as liters_sold
                     FROM mobile_oil_cash_sales mo
                     WHERE mo.Active = 1
                       AND mo.daily_entry_id IN (
                            SELECT dse.id
                            FROM daily_sales_entries dse
                            WHERE dse.pump_id = ?
                              AND DATE(dse.entry_date) = ?
                              AND dse.Active = 1
                       )`,
                    [pumpId, targetDate]
                ),
                connection.execute(
                    `SELECT
                        fp.id,
                        COALESCE(fp.fuel_type, 'Fuel') as fuel_type,
                        fp.purchase_reference as trip_ref,
                        GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) as liters_remaining
                     FROM fuel_purchased fp
                     LEFT JOIN (
                        SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) as total_unloaded
                        FROM fuel_unload
                        WHERE Active = 1
                        GROUP BY fuel_purchase_id
                     ) fu ON fu.fuel_purchase_id = fp.id
                     WHERE fp.Active = 1
                         AND EXISTS (
                            SELECT 1
                            FROM trips t
                            INNER JOIN pol_sale ps ON ps.trip_id = t.id AND ps.Active = 1
                            WHERE CONCAT('Trip#', t.trip_no) COLLATE utf8mb4_unicode_ci = fp.purchase_reference COLLATE utf8mb4_unicode_ci
                                AND ps.client_id = ?
                                AND DATE(ps.date) = ?
                         )
                         AND GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) > 0
                     ORDER BY fp.id DESC
                     LIMIT 25`,
                    [pumpId, targetDate]
                )
            ]);

            const salesData = salesAndLitersResult[0] && salesAndLitersResult[0][0] ? salesAndLitersResult[0][0] : {};
            const fuelTotal = parseFloat(salesData.total_sales) || 0;
            const mobileOilRow = mobileOilResult[0] && mobileOilResult[0][0] ? mobileOilResult[0][0] : {};
            const mobileOilSales = parseFloat(mobileOilRow.total_amount) || 0;
            const mobileOilLiters = parseFloat(mobileOilRow.liters_sold) || 0;
            const todayTotalSales = fuelTotal + mobileOilSales;
            const petrolLiters = parseFloat(salesData.petrol_liters) || 0;
            const dieselLiters = parseFloat(salesData.diesel_liters) || 0;
            const creditSales = (creditSalesResult[0] && creditSalesResult[0][0] && parseFloat(creditSalesResult[0][0].total)) || 0;
            const cashSales = todayTotalSales - creditSales;

            const nrMinimal = (await connection.execute(
                `SELECT
                    nr.nozzle_id,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.opening_mechanical_reading,
                    nr.closing_mechanical_reading
                 FROM nozzle_readings nr
                 INNER JOIN nozzles n ON n.id = nr.nozzle_id
                 INNER JOIN machines m ON m.id = n.machine_id
                 INNER JOIN (
                    SELECT
                        nr2.nozzle_id,
                        MAX(nr2.daily_entry_id) AS latest_daily_entry_id
                    FROM nozzle_readings nr2
                    INNER JOIN nozzles n2 ON n2.id = nr2.nozzle_id
                    INNER JOIN machines m2 ON m2.id = n2.machine_id
                    INNER JOIN daily_sales_entries dse2 ON dse2.id = nr2.daily_entry_id AND dse2.Active = 1
                    WHERE nr2.Active = 1
                      AND m2.pump_id = ?
                    GROUP BY nr2.nozzle_id
                 ) latest ON latest.nozzle_id = nr.nozzle_id
                        AND latest.latest_daily_entry_id = nr.daily_entry_id
                 WHERE nr.Active = 1
                   AND m.pump_id = ?`,
                [pumpId, pumpId]
            ))[0] || [];

            const unloadNotifications = (unloadNotificationsResult[0] || []).map((row) => ({
                title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
                detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
            }));

            const parseNum = (v) => (v != null ? parseFloat(v) : null);
            const nozzleReadingsMinimal = (nrMinimal || []).map(row => {
                const od = parseNum(row.opening_digital_reading);
                const cd = parseNum(row.closing_digital_reading);
                const om = parseNum(row.opening_mechanical_reading);
                const cm = parseNum(row.closing_mechanical_reading);
                return {
                    nozzle_id: row.nozzle_id,
                    opening_reading: od ?? om ?? 0,
                    closing_reading: cd ?? cm ?? 0,
                    opening_digital_reading: od,
                    closing_digital_reading: cd,
                    opening_mechanical_reading: om,
                    closing_mechanical_reading: cm
                };
            });

            return res.json({
                entryDateUsed,
                nozzleReadings: nozzleReadingsMinimal,
                todayTotalSales: Math.round(todayTotalSales * 100) / 100,
                petrolSales: 0,
                dieselSales: 0,
                petrolLiters: Math.round(petrolLiters * 100) / 100,
                dieselLiters: Math.round(dieselLiters * 100) / 100,
                mobileOilSales: Math.round(mobileOilSales * 100) / 100,
                mobileOilLiters: Math.round(mobileOilLiters * 100) / 100,
                cashSales: Math.round(cashSales * 100) / 100,
                creditSales: Math.round(creditSales * 100) / 100,
                bankTransfers: 0,
                cashOutflowNet: 0,
                cashOutflowOwner: 0,
                totalExpenses: 0,
                previousDayCash: 0,
                cashInHand: 0,
                outstandingDues: 0,
                staffSalary: 0,
                fuelStock: [],
                salesByFuelType: [],
                weeklyTrend: [],
                unloadNotifications
            });
        }

        // Full mode: use date range for period
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const sevenDaysAgoStr = getLocalDateStr(sevenDaysAgo);

        // =============================================
        // BATCH 1: Sales and Financial Queries
        // =============================================
        const [
            salesAndLitersResult,
            mobileOilResult,
            creditSalesResult,
            bankTransfersResult
        ] = await Promise.all([
            // 1. Combined sales and liters over date range
            connection.execute(
                `SELECT 
                    COALESCE(SUM(nr.sales_amount), 0) as total_sales,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.sales_amount ELSE 0 END), 0) as petrol_sales,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.sales_amount ELSE 0 END), 0) as diesel_sales,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.total_sold ELSE 0 END), 0) as petrol_liters,
                    COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.total_sold ELSE 0 END), 0) as diesel_liters
                FROM nozzle_readings nr
                JOIN nozzles n ON nr.nozzle_id = n.id
                JOIN machines m ON n.machine_id = m.id
                INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND nr.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ),
            // 2. Mobile oil sales over date range
            connection.execute(
                `SELECT
                    COALESCE(SUM(mo.total_amount), 0) as total_amount,
                    COALESCE(SUM(mo.liters_sold), 0) as liters_sold
                 FROM mobile_oil_cash_sales mo
                 INNER JOIN daily_sales_entries dse ON mo.daily_entry_id = dse.id AND dse.Active = 1
                 WHERE mo.Active = 1
                     AND dse.pump_id = ?
                     AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),
            // 3. Credit sales over date range
            connection.execute(
                `SELECT COALESCE(SUM(cs.total_amount), 0) as total FROM credit_sales cs
                INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND cs.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ),
            // 4. Bank transfers over date range
            connection.execute(
                `SELECT COALESCE(SUM(cob.amount), 0) as total FROM cash_outflow_bank cob
                INNER JOIN cash_management cm ON cob.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            )
        ]);

        // =============================================
        // BATCH 2: Cash Outflow and Expense Queries
        // =============================================
        const [
            cashOutflowNetResult,
            cashOutflowOwnerResult,
            expensesResult,
            staffSalaryResult
        ] = await Promise.all([
            // 5. Cash outflow Net over date range
            connection.execute(
                `SELECT COALESCE(SUM(con.amount), 0) as total FROM cash_outflow_net con
                INNER JOIN cash_management cm ON con.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),
            // 6. Cash outflow Owner over date range
            connection.execute(
                `SELECT COALESCE(SUM(coo.amount), 0) as total FROM cash_outflow_owner coo
                INNER JOIN cash_management cm ON coo.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
                [pumpId, dateFrom, dateTo]
            ),
            // 7. Expenses over date range
            connection.execute(
                `SELECT COALESCE(SUM(de.amount), 0) as total FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1`,
                [pumpId, dateFrom, dateTo]
            ),
            // 20. Staff advance credit over date range
            connection.execute(
                `SELECT COALESCE(SUM(sas.debit), 0) as total
                FROM staff_advance_salary sas
                INNER JOIN cash_management cm ON sas.cash_management_id = cm.id
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ?
                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                AND sas.Active = 1`,
                [pumpId, dateFrom, dateTo]
            )
        ]);

        // =============================================
        // BATCH 3: Cash and Dues Queries
        // =============================================
        const [
            cashInHandResult,
            outstandingDuesResult,
            outstandingDuesCountResult,
            outstandingDuesListResult,
            pumpadvance,
        ] = await Promise.all([
            // 8. Cash in hand and previous day cash
            connection.execute(
                `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day FROM cash_management cm
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                ORDER BY dse.entry_date DESC LIMIT 1`,
                [pumpId, dateFrom, dateTo]
            ),
            // 9. Outstanding dues total
            connection.execute(
                `
    WITH customer_list AS (
        SELECT DISTINCT 
            'local' AS customer_type,
            cs.fuel_station_customer_id AS customer_id
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.fuel_station_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
        
        UNION
        
        SELECT DISTINCT 
            'ws' AS customer_type,
            cs.ws_customer_id AS customer_id
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.ws_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
    ),

    credit_sales_totals AS (
        SELECT 
            'local' AS customer_type,
            cs.fuel_station_customer_id AS customer_id,
            SUM(cs.total_amount) AS total_sales
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.fuel_station_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
        GROUP BY cs.fuel_station_customer_id
        
        UNION ALL
        
        SELECT 
            'ws' AS customer_type,
            cs.ws_customer_id AS customer_id,
            SUM(cs.total_amount) AS total_sales
        FROM credit_sales cs
        JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id 
            AND dse.Active = 1
            AND dse.pump_id = ?
        WHERE cs.Active = 1 
            AND cs.ws_customer_id IS NOT NULL
            AND dse.entry_date BETWEEN ? AND ?
        GROUP BY cs.ws_customer_id
    ),

    local_ledger AS (
        SELECT 
            customer_id,
            SUM(debit) AS total_debit,
            SUM(credit) AS total_credit
        FROM customer_ledger
        WHERE Active = 1
        GROUP BY customer_id
    ),

    ws_previous_dues AS (
        SELECT 
            id AS customer_id,
            Previous_Dues AS previous_dues
        FROM customers
        WHERE active = 1
    ),

    ws_sales AS (
        SELECT 
            client_id AS customer_id,
            SUM(total_amount) AS total_sales
        FROM pol_sale
        WHERE Active = 1
        GROUP BY client_id
    ),

    ws_recoveries AS (
        SELECT 
            ws_customer_id AS customer_id,
            SUM(amount) AS total_recovered
        FROM fuel_station_customer_recoveries
        WHERE Active = 1 
            AND station_id = ?
            AND ws_customer_id IS NOT NULL
        GROUP BY ws_customer_id
    ),

    customer_dues AS (
        SELECT 
            cl.customer_type,
            cl.customer_id,
            
            CASE 
                WHEN cl.customer_type = 'local' THEN
                    COALESCE(cs.total_sales, 0) + COALESCE(ll.total_debit, 0) - COALESCE(ll.total_credit, 0)
                
                ELSE
                    COALESCE(wpd.previous_dues, 0)
                    + GREATEST(0, 
                        COALESCE(ws.total_sales, 0) - 
                        GREATEST(0, COALESCE(wr.total_recovered, 0) - COALESCE(wpd.previous_dues, 0))
                    )
                    + COALESCE(cs.total_sales, 0)
            END AS customer_due
            
        FROM customer_list cl
        
        LEFT JOIN credit_sales_totals cs 
            ON cl.customer_id = cs.customer_id 
            AND cl.customer_type = cs.customer_type
        
        LEFT JOIN local_ledger ll 
            ON cl.customer_id = ll.customer_id 
            AND cl.customer_type = 'local'
        
        LEFT JOIN ws_previous_dues wpd 
            ON cl.customer_id = wpd.customer_id 
            AND cl.customer_type = 'ws'
        
        LEFT JOIN ws_sales ws 
            ON cl.customer_id = ws.customer_id 
            AND cl.customer_type = 'ws'
        
        LEFT JOIN ws_recoveries wr 
            ON cl.customer_id = wr.customer_id 
            AND cl.customer_type = 'ws'
    )

    SELECT 
        COALESCE(SUM(GREATEST(customer_due, 0)), 0) AS total_due
    FROM customer_dues
    `,
                [
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId
                ]
            ),
            // 10. Outstanding dues count
            connection.execute(
                `SELECT COUNT(*) AS cnt
                FROM (
                    SELECT
                        base.customer_type,
                        base.customer_id,
                        GREATEST(
                            CASE
                                WHEN base.customer_type = 'local'
                                    THEN CASE
                                        WHEN COALESCE(cl.debit_total, 0) > 0
                                            THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0)
                                        ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0)
                                    END
                                ELSE (
                                    COALESCE(wc.previous_dues, 0) +
                                    GREATEST(
                                        0,
                                        COALESCE(ws_sales.total_sales_amount, 0) -
                                        GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(wc.previous_dues, 0))
                                    ) +
                                    COALESCE(cs.credit_sales_total, 0)
                                )
                            END,
                            0
                        ) AS customer_due
                    FROM (
                        SELECT DISTINCT 'local' AS customer_type, cs.fuel_station_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        
                        UNION
                        
                        SELECT DISTINCT 'ws' AS customer_type, cs.ws_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ) base
                    
                    LEFT JOIN (
                        SELECT
                            'local' AS customer_type,
                            cs.fuel_station_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.fuel_station_customer_id
                        
                        UNION ALL
                        
                        SELECT
                            'ws' AS customer_type,
                            cs.ws_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? 
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.ws_customer_id
                    ) cs ON base.customer_id = cs.customer_id AND base.customer_type = cs.customer_type
                    
                    LEFT JOIN (
                        SELECT
                            c.id AS customer_id,
                            COALESCE(c.Previous_Dues, 0) AS previous_dues
                        FROM customers c
                        WHERE c.active = 1
                    ) wc ON base.customer_id = wc.customer_id AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            ps.client_id AS customer_id,
                            COALESCE(SUM(ps.total_amount), 0) AS total_sales_amount
                        FROM pol_sale ps
                        WHERE ps.Active = 1
                        GROUP BY ps.client_id
                    ) ws_sales ON base.customer_id = ws_sales.customer_id AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            customer_id,
                            COALESCE(SUM(debit), 0) AS debit_total,
                            COALESCE(SUM(credit), 0) AS credit_total
                        FROM customer_ledger
                        WHERE Active = 1
                        GROUP BY customer_id
                    ) cl ON base.customer_id = cl.customer_id AND base.customer_type = 'local'
                    
                    LEFT JOIN (
                        SELECT
                            fscr.ws_customer_id AS customer_id,
                            COALESCE(SUM(fscr.amount), 0) AS total_recovery
                        FROM fuel_station_customer_recoveries fscr
                        WHERE fscr.Active = 1
                            AND fscr.station_id = ?
                            AND fscr.ws_customer_id IS NOT NULL
                        GROUP BY fscr.ws_customer_id
                    ) ws_recovery ON base.customer_id = ws_recovery.customer_id AND base.customer_type = 'ws'
                ) dues
                WHERE customer_due > 0`,
                [
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId
                ]
            ),
            // 11. Outstanding dues customer list
            connection.execute(
                ` SELECT 
                        base.customer_type,
                        base.customer_id,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN fsc.customer_name
                                WHEN base.customer_type = 'ws' THEN COALESCE(wc.name, pp.name, 'Unknown')
                                ELSE NULL
                            END, 
                            'Unknown'
                        ) AS customer_name,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN fsc.phone_number
                                WHEN base.customer_type = 'ws' THEN COALESCE(wc.phone, 'Not Available')
                                ELSE NULL
                            END, 
                            ''
                        ) AS customer_phone,
                        GREATEST(
                            CASE
                                WHEN base.customer_type = 'local'
                                    THEN CASE
                                        WHEN COALESCE(cl.debit_total, 0) > 0
                                            THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0)
                                        ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0)
                                    END
                                ELSE (
                                    COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0) +
                                    GREATEST(
                                        0,
                                        COALESCE(ws_sales.total_sales_amount, 0) -
                                        GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0))
                                    ) +
                                    COALESCE(cs.credit_sales_total, 0)
                                )
                            END,
                            0
                        ) AS remaining_amount,
                        cs.first_credit_date AS due_since,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN lp.last_payment_amount
                                ELSE ws_recovery.last_recovery_amount
                            END, 
                            0
                        ) AS last_payment,
                        CASE 
                            WHEN base.customer_type = 'local' THEN NULL
                            ELSE ws_recovery.last_recovery_date
                        END AS recovery_date,
                        COALESCE(
                            CASE 
                                WHEN base.customer_type = 'local' THEN lp.last_payment_amount
                                ELSE ws_recovery.last_recovery_amount
                            END, 
                            0
                        ) AS recovery_last_amount,
                        DATEDIFF(CURDATE(), cs.first_credit_date) AS due_since_days
                    FROM (
                        SELECT DISTINCT 'local' AS customer_type, cs.fuel_station_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        
                        UNION
                        
                        SELECT DISTINCT 'ws' AS customer_type, cs.ws_customer_id AS customer_id
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ) base
                    
                    LEFT JOIN fuel_station_customer fsc 
                        ON base.customer_id = fsc.customer_id 
                        AND fsc.Active = 1 
                        AND base.customer_type = 'local'
                    
                    LEFT JOIN customers wc 
                        ON base.customer_id = wc.id 
                        AND base.customer_type = 'ws'
                    
                    LEFT JOIN petrol_pumps pp 
                        ON base.customer_id = pp.id 
                        AND pp.Active = 1 
                        AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            'local' AS customer_type,
                            cs.fuel_station_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total,
                            MIN(DATE(dse.entry_date)) AS first_credit_date
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.fuel_station_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.fuel_station_customer_id
                        
                        UNION ALL
                        
                        SELECT
                            'ws' AS customer_type,
                            cs.ws_customer_id AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS credit_sales_total,
                            MIN(DATE(dse.entry_date)) AS first_credit_date
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ?
                            AND cs.Active = 1 
                            AND cs.ws_customer_id IS NOT NULL
                            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        GROUP BY cs.ws_customer_id
                    ) cs ON base.customer_id = cs.customer_id AND base.customer_type = cs.customer_type
                    
                    LEFT JOIN (
                        SELECT
                            ps.client_id AS customer_id,
                            COALESCE(SUM(ps.total_amount), 0) AS total_sales_amount
                        FROM pol_sale ps
                        WHERE ps.Active = 1
                        GROUP BY ps.client_id
                    ) ws_sales ON base.customer_id = ws_sales.customer_id AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            cl.customer_id,
                            COALESCE(SUM(cl.debit), 0) AS debit_total,
                            COALESCE(SUM(cl.credit), 0) AS credit_total
                        FROM customer_ledger cl
                        WHERE cl.Active = 1
                        GROUP BY cl.customer_id
                    ) cl ON base.customer_id = cl.customer_id AND base.customer_type = 'local'
                    
                    LEFT JOIN (
                        SELECT
                            fscr.ws_customer_id AS customer_id,
                            COALESCE(SUM(fscr.amount), 0) AS total_recovery,
                            MAX(fscr.amount) AS last_recovery_amount,
                            MAX(fscr.recovery_date) AS last_recovery_date
                        FROM fuel_station_customer_recoveries fscr
                        WHERE fscr.Active = 1
                            AND fscr.station_id = ?
                            AND fscr.ws_customer_id IS NOT NULL
                        GROUP BY fscr.ws_customer_id
                    ) ws_recovery ON base.customer_id = ws_recovery.customer_id AND base.customer_type = 'ws'
                    
                    LEFT JOIN (
                        SELECT
                            customer_id,
                            MAX(credit) AS last_payment_amount
                        FROM customer_ledger
                        WHERE Active = 1 AND credit > 0
                        GROUP BY customer_id
                    ) lp ON base.customer_id = lp.customer_id AND base.customer_type = 'local'
                    
                    WHERE GREATEST(
                        CASE
                            WHEN base.customer_type = 'local'
                                THEN CASE WHEN COALESCE(cl.debit_total, 0) > 0 THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0) ELSE COALESCE(cs.credit_sales_total, 0) - COALESCE(cl.credit_total, 0) END
                            ELSE (
                                COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0) +
                                GREATEST(
                                    0,
                                    COALESCE(ws_sales.total_sales_amount, 0) -
                                    GREATEST(0, COALESCE(ws_recovery.total_recovery, 0) - COALESCE(COALESCE(wc.Previous_Dues, pp.previous_dues, 0), 0))
                                ) +
                                COALESCE(cs.credit_sales_total, 0)
                            )
                        END,
                        0
                    ) > 0
                    ORDER BY remaining_amount DESC
                    `,
                [
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId, dateFrom, dateTo,
                    pumpId
                ]
            ),
            connection.execute(
                `SELECT 
            pa.id,
            pa.cash_management_id,
            pa.amount as pump_advance,
            pa.pump_id,
            pa.reference_name,
            pa.purpose,
            pa.CB,
            pa.MB,
            pa.CD,
            pa.MD,
            pa.Active,
            dse.entry_date,
            dse.id as daily_entry_id
        FROM pump_advance pa
        INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND cm.Active = 1
        INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
        WHERE pa.pump_id = ? 
            AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
            AND pa.Active = 1
        ORDER BY dse.entry_date DESC, pa.id DESC`,
                [pumpId, dateFrom, dateTo]
            )
        ]);

        // =============================================
        // BATCH 4: Customer and Stock Queries
        // =============================================
        const [
            customerRecoveriesListResult,
            fuelStockResult,
            tankSalesBreakdownResult
        ] = await Promise.all([
            // 12. Customer recoveries list
            connection.execute(
                `SELECT
                    agg.customer_type,
                    agg.customerId,
                    CASE
                        WHEN agg.customer_type = 'ws'
                            THEN COALESCE(wc.name, CONCAT('Customer #', agg.customerId))
                        ELSE COALESCE(fsc.customer_name, CONCAT('Customer #', agg.customerId))
                    END AS customer_name,
                    agg.remaining_amount,
                    NULL AS due_since,
                    0 AS last_payment,
                    agg.recovery_last_amount,
                    agg.recovery_date
                 FROM (
                     SELECT
                         CASE
                             WHEN fscr.ws_customer_id IS NOT NULL THEN 'ws'
                             ELSE 'local'
                         END AS customer_type,
                         COALESCE(fscr.ws_customer_id, fscr.customer_id) AS customerId,
                         COALESCE(SUM(fscr.amount), 0) AS remaining_amount,
                         MAX(fscr.amount) AS recovery_last_amount,
                         MAX(DATE(fscr.recovery_date)) AS recovery_date
                     FROM fuel_station_customer_recoveries fscr
                     WHERE fscr.Active = 1
                       AND fscr.station_id = ?
                       AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                       AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)
                     GROUP BY
                         CASE
                             WHEN fscr.ws_customer_id IS NOT NULL THEN 'ws'
                             ELSE 'local'
                         END,
                         COALESCE(fscr.ws_customer_id, fscr.customer_id)
                 ) agg
                 LEFT JOIN fuel_station_customer fsc
                        ON agg.customer_type = 'local'
                       AND agg.customerId = fsc.customer_id
                       AND fsc.Active = 1
                 LEFT JOIN customers wc
                        ON agg.customer_type = 'ws'
                       AND agg.customerId = wc.id
                       AND wc.active = 1
                 ORDER BY agg.remaining_amount DESC, agg.recovery_date DESC
                 LIMIT 15`,
                [pumpId, dateFrom, dateTo]
            ),
            // 15. Fuel stock
            connection.execute(
                `SELECT DISTINCT
                    ft.id AS tank_id,
                    ft.tank_number,
                    ft.fuel_type,
                    ft.current_level,
                    ft.capacity,
                    ft.low_alert_level,
                    COALESCE((
                        SELECT dti.opening_level
                        FROM daily_tank_inventory dti
                        INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id AND dse.Active = 1
                        WHERE dti.Active = 1
                          AND dti.tank_id = ft.id
                          AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        ORDER BY dse.entry_date DESC, dti.id DESC
                        LIMIT 1
                    ), 0) AS old_stock,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                        THEN COALESCE((
                                SELECT SUM(mop.liters_purchased)
                                FROM mobile_oil_purchase mop
                                WHERE (mop.active = 1 OR mop.active IS NULL)
                                    AND mop.pump_id = ft.pump_id
                                    AND DATE(mop.cd) BETWEEN ? AND ?
                        ), 0)
                        ELSE COALESCE((
                                SELECT SUM(fu.liters_unloaded)
                                FROM fuel_unload fu
                                WHERE fu.Active = 1
                                    AND fu.fuel_tank_id = ft.id
                                    AND DATE(fu.CD) BETWEEN ? AND ?
                        ), 0)
                    END AS supply_purchased,
                    COALESCE((
                            SELECT SUM(nr.total_sold)
                            FROM nozzle_readings nr
                            INNER JOIN nozzles n ON n.id = nr.nozzle_id
                            INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND dse.Active = 1
                            WHERE nr.Active = 1
                                AND n.tank_id = ft.id
                                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ), 0) AS sold_liters,
                    COALESCE((
                            SELECT SUM(tr.liters_returned)
                            FROM tank_returns tr
                            INNER JOIN daily_sales_entries dse ON dse.id = tr.daily_entry_id AND dse.Active = 1
                            WHERE tr.Active = 1
                                AND tr.fuel_tank_id = ft.id
                                AND dse.pump_id = ?
                                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                    ), 0) AS returned_liters,
                    COALESCE((
                        SELECT pdr.volume_liters
                        FROM physical_dip_readings pdr
                        WHERE pdr.Active = 1
                          AND pdr.tank_id = ft.id
                          AND DATE(COALESCE(pdr.reading_time, pdr.CD)) BETWEEN ? AND ?
                        ORDER BY COALESCE(pdr.reading_time, pdr.CD) DESC, pdr.id DESC
                        LIMIT 1
                    ), 0) AS dip_stock,
                    COALESCE((
                    SELECT fta.adjustment_value
                    FROM fuel_tank_adjustments fta
                    WHERE fta.tank_id = ft.id
                    AND fta.Active = 1
                    ORDER BY fta.CD DESC
                    LIMIT 1
                ), 0) AS last_adjustment
                FROM fuel_tanks ft
                LEFT JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                WHERE ft.pump_id = ? AND ft.Active = 1
                ORDER BY ft.fuel_type, ft.tank_number, ft.id`,
                [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, pumpId, dateFrom, dateTo, dateFrom, dateTo, pumpId]
            ),
            // 17. Tank-wise sold liters
            connection.execute(
                `
                SELECT
                    ft.id AS tank_id,
                    ft.fuel_type,
                    ft.tank_number,
                    COALESCE(SUM(nr.total_sold), 0) AS sold_liters
                FROM fuel_tanks ft
                INNER JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                INNER JOIN nozzle_readings nr ON nr.nozzle_id = n.id AND nr.Active = 1
                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id 
                    AND dse.Active = 1 
                    AND dse.pump_id = ?
                    AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                WHERE ft.pump_id = ?
                    AND ft.Active = 1
                    AND ft.fuel_type NOT IN ('Mobile Oil', 'mobile oil')
                GROUP BY ft.id, ft.fuel_type, ft.tank_number
                ORDER BY ft.fuel_type, ft.tank_number, ft.id
                `,
                [pumpId, dateFrom, dateTo, pumpId]
            )
        ]);

        // =============================================
        // BATCH 5: Sales and Trend Queries
        // =============================================
        const [
            dailyExpensesBreakdownResult,
            dailyExpensesDetailResult,
            salesByFuelTypeResult,
            weeklyTrendResult
        ] = await Promise.all([
            // 13. Daily expenses breakdown by category
            connection.execute(
                `SELECT COALESCE(ec.name, 'Other') as expense_category_name, SUM(de.amount) as amount
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1
                GROUP BY de.expense_category, ec.name
                ORDER BY amount DESC`,
                [pumpId, dateFrom, dateTo]
            ),
            // 14. Daily expenses detail
            connection.execute(
                `SELECT COALESCE(ec.name, 'Other') as expense_category_name, de.amount, de.description, DATE(dse.entry_date) as entry_date
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1
                ORDER BY dse.entry_date DESC, de.id DESC`,
                [pumpId, dateFrom, dateTo]
            ),
            // 16. Sales by fuel type
            connection.execute(
                `SELECT 
                    n.nozzle_type as fuel_type,
                    SUM(nr.sales_amount) as total_sales
                FROM nozzle_readings nr
                INNER JOIN nozzles n ON nr.nozzle_id = n.id
                INNER JOIN machines m ON n.machine_id = m.id
                INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                WHERE dse.pump_id = ? AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= ? 
                AND nr.Active = 1 AND dse.Active = 1
                GROUP BY n.nozzle_type`,
                [pumpId, sevenDaysAgoStr, today]
            ),
            // 18. Weekly trend
            connection.execute(
                `SELECT 
                    DATE(dse.entry_date) as entry_date,
                    COALESCE(SUM(nr.sales_amount), 0) as daily_sales
                FROM daily_sales_entries dse
                LEFT JOIN nozzle_readings nr ON dse.id = nr.daily_entry_id AND nr.Active = 1
                WHERE dse.pump_id = ? AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= ? 
                AND dse.Active = 1
                GROUP BY DATE(dse.entry_date)
                ORDER BY DATE(dse.entry_date) ASC`,
                [pumpId, sevenDaysAgoStr, today]
            )
        ]);

        // =============================================
        // BATCH 6: Nozzle and Unload Queries
        // =============================================
        const [
            nozzleReadingsResult,
            unloadNotificationsResult
        ] = await Promise.all([
            // 19. Latest nozzle readings
            connection.execute(
                `SELECT
                    nr.nozzle_id,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.opening_mechanical_reading,
                    nr.closing_mechanical_reading
                 FROM nozzle_readings nr
                 INNER JOIN nozzles n ON n.id = nr.nozzle_id
                 INNER JOIN machines m ON m.id = n.machine_id
                 INNER JOIN (
                    SELECT
                        nr2.nozzle_id,
                        MAX(nr2.daily_entry_id) AS latest_daily_entry_id
                    FROM nozzle_readings nr2
                    INNER JOIN nozzles n2 ON n2.id = nr2.nozzle_id
                    INNER JOIN machines m2 ON m2.id = n2.machine_id
                    INNER JOIN daily_sales_entries dse2 ON dse2.id = nr2.daily_entry_id AND dse2.Active = 1
                    WHERE nr2.Active = 1
                      AND m2.pump_id = ?
                    GROUP BY nr2.nozzle_id
                 ) latest ON latest.nozzle_id = nr.nozzle_id
                        AND latest.latest_daily_entry_id = nr.daily_entry_id
                 WHERE nr.Active = 1
                   AND m.pump_id = ?`,
                [pumpId, pumpId]
            ),
            // 21. Self-customer sales that should be unloaded
            connection.execute(
                `SELECT
                    fp.id,
                    COALESCE(fp.fuel_type, 'Fuel') as fuel_type,
                    fp.purchase_reference as trip_ref,
                    GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) as liters_remaining
                FROM fuel_purchased fp
                LEFT JOIN (
                    SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) as total_unloaded
                    FROM fuel_unload
                    WHERE Active = 1
                    GROUP BY fuel_purchase_id
                ) fu ON fu.fuel_purchase_id = fp.id
                WHERE fp.Active = 1
                    AND EXISTS (
                            SELECT 1
                            FROM trips t
                            INNER JOIN pol_sale ps ON ps.trip_id = t.id AND ps.Active = 1
                        WHERE CONCAT('Trip#', t.trip_no) COLLATE utf8mb4_unicode_ci = fp.purchase_reference COLLATE utf8mb4_unicode_ci
                                AND ps.client_id = ?
                                AND DATE(ps.date) BETWEEN ? AND ?
                    )
                    AND GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) > 0
                ORDER BY fp.id DESC
                LIMIT 50`,
                [pumpId, dateFrom, dateTo]
            )
        ]);

        // =============================================
        // Process all results
        // =============================================
        const salesData = salesAndLitersResult[0] && salesAndLitersResult[0][0] ? salesAndLitersResult[0][0] : {};
        const fuelTotal = parseFloat(salesData.total_sales) || 0;
        const mobileOilRow = mobileOilResult[0] && mobileOilResult[0][0] ? mobileOilResult[0][0] : {};
        const mobileOilSales = parseFloat(mobileOilRow.total_amount) || 0;
        const mobileOilLiters = parseFloat(mobileOilRow.liters_sold) || 0;
        const todayTotalSales = fuelTotal + mobileOilSales;
        const petrolSales = parseFloat(salesData.petrol_sales) || 0;
        const dieselSales = parseFloat(salesData.diesel_sales) || 0;
        const petrolLiters = parseFloat(salesData.petrol_liters) || 0;
        const dieselLiters = parseFloat(salesData.diesel_liters) || 0;

        const creditSales = (creditSalesResult[0] && creditSalesResult[0][0] && parseFloat(creditSalesResult[0][0].total)) || 0;
        const bankTransfers = (bankTransfersResult[0] && bankTransfersResult[0][0] && parseFloat(bankTransfersResult[0][0].total)) || 0;
        const cashOutflowNet = (cashOutflowNetResult[0] && cashOutflowNetResult[0][0] && parseFloat(cashOutflowNetResult[0][0].total)) || 0;
        const cashOutflowOwner = (cashOutflowOwnerResult[0] && cashOutflowOwnerResult[0][0] && parseFloat(cashOutflowOwnerResult[0][0].total)) || 0;
        const cashSales = todayTotalSales - creditSales;
        const totalExpenses = (expensesResult[0] && expensesResult[0][0] && parseFloat(expensesResult[0][0].total)) || 0;
        const staffSalary = (staffSalaryResult[0] && staffSalaryResult[0][0] && parseFloat(staffSalaryResult[0][0].total)) || 0;

        const cashInHandRow = cashInHandResult[0] && cashInHandResult[0][0] ? cashInHandResult[0][0] : {};
        const cashInHand = parseFloat(cashInHandRow.final_cash_in_hand) || 0;
        const previousDayCash = parseFloat(cashInHandRow.cash_from_previous_day) || 0;
        const pumpadvances = (pumpadvance[0] || []).reduce((sum, row) => sum + (parseFloat(row.pump_advance) || 0), 0);

        console.log('pumpadvances: ' + pumpadvances);

        const outstandingDues = (outstandingDuesResult[0] && outstandingDuesResult[0][0] && parseFloat(outstandingDuesResult[0][0].total_due)) || 0;
        const outstandingDuesCount = (outstandingDuesCountResult[0] && outstandingDuesCountResult[0][0] && parseInt(outstandingDuesCountResult[0][0].cnt, 10)) || 0;

        const outstandingDuesList = (outstandingDuesListResult[0] || []).map(row => ({
            customerId: row.customerId,
            customer_name: row.customer_name || 'Unknown',
            remaining_amount: parseFloat(row.remaining_amount) || 0,
            due_since: row.due_since,
            last_payment: parseFloat(row.last_payment) || 0,
            recovery_last_amount: parseFloat(row.recovery_last_amount) || 0,
            recovery_date: row.recovery_date
        }));

        const customerRecoveriesList = (customerRecoveriesListResult[0] || []).map(row => ({
            customerId: row.customerId,
            customer_name: row.customer_name || 'Unknown',
            remaining_amount: parseFloat(row.remaining_amount) || 0,
            due_since: row.due_since,
            last_payment: parseFloat(row.last_payment) || 0,
            recovery_last_amount: parseFloat(row.recovery_last_amount) || 0,
            recovery_date: row.recovery_date
        }));

        const customerRecoveries = customerRecoveriesList.reduce((sum, row) => sum + (Number(row.remaining_amount) || 0), 0);

        const dailyExpensesBreakdown = (dailyExpensesBreakdownResult[0] || []).map(row => ({
            expense_category: row.expense_category_name || 'Other',
            amount: parseFloat(row.amount) || 0
        }));

        const dailyExpensesDetail = (dailyExpensesDetailResult[0] || []).map(row => ({
            expense_category: row.expense_category_name != null ? String(row.expense_category_name) : 'Other',
            amount: parseFloat(row.amount) || 0,
            description: row.description != null && String(row.description).trim() !== '' ? String(row.description).trim() : null,
            entry_date: row.entry_date
        }));

        const unloadNotifications = (unloadNotificationsResult && unloadNotificationsResult[0])
            ? unloadNotificationsResult[0].map((row) => ({
                title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
                detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
            }))
            : [];

        const fuelStock = (fuelStockResult[0] || []).map(row => {
            const newStock = parseFloat(row.current_level) || 0;
            const dipStock = parseFloat(row.dip_stock) || 0;
            const lowAlertLevel = parseFloat(row.low_alert_level) || 0;
            return {
                tank_id: row.tank_id,
                tank_number: row.tank_number,
                fuel_type: row.fuel_type || 'N/A',
                old_stock: parseFloat(row.old_stock) || 0,
                supply_purchased: parseFloat(row.supply_purchased) || 0,
                sold_liters: parseFloat(row.sold_liters) || 0,
                returned_liters: parseFloat(row.returned_liters) || 0,
                new_stock: newStock,
                dip_stock: dipStock,
                variance: Math.round((dipStock - newStock) * 100) / 100,
                current_level: newStock,
                capacity: parseFloat(row.capacity) || 0,
                is_low_level: newStock <= lowAlertLevel,
                alert_status: newStock <= lowAlertLevel ? 'Low Level Alert' : 'Normal',
                last_adjustment: parseFloat(row.last_adjustment) || 0
            };
        });

        const salesByFuelType = (salesByFuelTypeResult[0] || []).map(row => ({
            fuel_type: row.fuel_type || 'N/A',
            total_sales: parseFloat(row.total_sales) || 0
        }));

        const tankSalesBreakdown = (tankSalesBreakdownResult[0] || []).map(row => {
            const tankNumber = row.tank_number != null ? row.tank_number : row.tank_id;
            return {
                tank_id: row.tank_id,
                tank_name: `${row.fuel_type || 'Fuel'} Tank ${tankNumber}`,
                fuel_type: row.fuel_type || 'N/A',
                sold_liters: Math.round((parseFloat(row.sold_liters) || 0) * 100) / 100
            };
        });

        const weeklyTrend = (weeklyTrendResult[0] || []).map(row => ({
            date: row.entry_date,
            sales: parseFloat(row.daily_sales) || 0
        }));

        const parseNr = (v) => (v != null ? parseFloat(v) : null);
        const nozzleReadings = (nozzleReadingsResult[0] || []).map(row => {
            const od = parseNr(row.opening_digital_reading);
            const cd = parseNr(row.closing_digital_reading);
            const om = parseNr(row.opening_mechanical_reading);
            const cm = parseNr(row.closing_mechanical_reading);
            return {
                nozzle_id: row.nozzle_id,
                opening_reading: od ?? om ?? 0,
                closing_reading: cd ?? cm ?? 0,
                opening_digital_reading: od,
                closing_digital_reading: cd,
                opening_mechanical_reading: om,
                closing_mechanical_reading: cm
            };
        });

        res.json({
            period: period,
            dateFrom,
            dateTo,
            entryDateUsed,
            nozzleReadings,
            todayTotalSales: Math.round(todayTotalSales * 100) / 100,
            petrolSales: Math.round(petrolSales * 100) / 100,
            dieselSales: Math.round(dieselSales * 100) / 100,
            petrolLiters: Math.round(petrolLiters * 100) / 100,
            dieselLiters: Math.round(dieselLiters * 100) / 100,
            mobileOilSales: Math.round(mobileOilSales * 100) / 100,
            mobileOilLiters: Math.round(mobileOilLiters * 100) / 100,
            cashSales: Math.round(cashSales * 100) / 100,
            creditSales: Math.round(creditSales * 100) / 100,
            bankTransfers: Math.round(bankTransfers * 100) / 100,
            cashOutflowNet: Math.round(cashOutflowNet * 100) / 100,
            cashOutflowOwner: Math.round(cashOutflowOwner * 100) / 100,
            totalExpenses: Math.round(totalExpenses * 100) / 100,
            previousDayCash: Math.round(previousDayCash * 100) / 100,
            cashInHand: Math.round(cashInHand * 100) / 100,
            pumpAdvance: Math.round(pumpadvances * 100) / 100,
            outstandingDues: Math.round(outstandingDues * 100) / 100,
            outstandingDuesCount,
            outstandingDuesList,
            customerRecoveries: Math.round(customerRecoveries * 100) / 100,
            customerRecoveriesList,
            dailyExpensesBreakdown,
            dailyExpensesDetail,
            staffSalary: Math.round(staffSalary * 100) / 100,
            fuelStock,
            salesByFuelType,
            tankSalesBreakdown,
            weeklyTrend,
            unloadNotifications
        });
    } catch (err) {
        console.error('Error getPumpDashboardData:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json({
                nozzleReadings: [],
                todayTotalSales: 0,
                petrolSales: 0,
                dieselSales: 0,
                petrolLiters: 0,
                dieselLiters: 0,
                mobileOilSales: 0,
                mobileOilLiters: 0,
                cashSales: 0,
                creditSales: 0,
                bankTransfers: 0,
                cashOutflowNet: 0,
                cashOutflowOwner: 0,
                totalExpenses: 0,
                previousDayCash: 0,
                cashInHand: 0,
                outstandingDues: 0,
                outstandingDuesCount: 0,
                outstandingDuesList: [],
                dailyExpensesBreakdown: [],
                dailyExpensesDetail: [],
                staffSalary: 0,
                fuelStock: [],
                salesByFuelType: [],
                weeklyTrend: [],
                unloadNotifications: []
            });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    } finally {
        if (connection && typeof connection.release === 'function') connection.release();
    }

};


const CASH_OUTFLOW_TABLES = Object.freeze({
    bank: 'cash_outflow_bank',
    net: 'cash_outflow_net',
    owner: 'cash_outflow_owner'
});

function round2(value) {
    return Math.round((Number(value) || 0) * 100) / 100 || 0;
}

/** Calculate adjusted fuel + mobile oil sales accounting for special credit sale rates without blending mobile oil into fuel averages. */
function calculateAdjustedSalesTotals(salesRow, mobileOilRow, creditSalesRow, tankReturnRow = null) {
    const fuelTotal = parseFloat(salesRow && salesRow.total_sales) || 0;
    const petrolSales = parseFloat(salesRow && salesRow.petrol_sales) || 0;
    const dieselSales = parseFloat(salesRow && salesRow.diesel_sales) || 0;
    const petrolLiters = parseFloat(salesRow && salesRow.petrol_liters) || 0;
    const dieselLiters = parseFloat(salesRow && salesRow.diesel_liters) || 0;
    const totalFuelLitersRaw = parseFloat(salesRow && salesRow.total_fuel_liters);
    const totalFuelLiters = Number.isFinite(totalFuelLitersRaw) ? totalFuelLitersRaw : (petrolLiters + dieselLiters);

    const petrolReturned = parseFloat(tankReturnRow && tankReturnRow.petrol_returned) || 0;
    const dieselReturned = parseFloat(tankReturnRow && tankReturnRow.diesel_returned) || 0;
    const totalReturned = parseFloat(tankReturnRow && tankReturnRow.total_returned) || 0;
    const netPetrolLitersForRate = petrolLiters > petrolReturned ? (petrolLiters - petrolReturned) : petrolLiters;
    const netDieselLitersForRate = dieselLiters > dieselReturned ? (dieselLiters - dieselReturned) : dieselLiters;
    const netTotalFuelLitersForRate = totalFuelLiters > totalReturned ? (totalFuelLiters - totalReturned) : totalFuelLiters;

    const mobileOilSales = parseFloat(mobileOilRow && mobileOilRow.total_amount) || 0;
    const mobileOilLiters = parseFloat(mobileOilRow && mobileOilRow.liters_sold) || 0;

    const creditSales = parseFloat(creditSalesRow && creditSalesRow.total) || 0;
    const totalCreditLiters = parseFloat(creditSalesRow && creditSalesRow.total_liters) || 0;

    const totalTodaySales = fuelTotal + mobileOilSales;

    const hasSpecificBreakdown = creditSalesRow && creditSalesRow.specific_credit_total !== undefined;
    let creditLitersValue;
    if (hasSpecificBreakdown) {
        const specificCreditTotal = parseFloat(creditSalesRow.specific_credit_total) || 0;
        const regularCreditTotal = Math.max(0, creditSales - specificCreditTotal);
        const specificPetrolLiters = parseFloat(creditSalesRow.specific_petrol_liters) || 0;
        const specificDieselLiters = parseFloat(creditSalesRow.specific_diesel_liters) || 0;
        const specificMobileOilLiters = parseFloat(creditSalesRow.specific_mobile_oil_liters) || 0;

        const fallbackFuelRate = netTotalFuelLitersForRate > 0 ? fuelTotal / netTotalFuelLitersForRate : 0;
        const petrolRegularRate = netPetrolLitersForRate > 0 ? petrolSales / netPetrolLitersForRate : fallbackFuelRate;
        const dieselRegularRate = netDieselLitersForRate > 0 ? dieselSales / netDieselLitersForRate : fallbackFuelRate;
        const mobileOilRegularRate = mobileOilLiters > 0 ? mobileOilSales / mobileOilLiters : 0;

        let specificRegularValue =
            (specificPetrolLiters * petrolRegularRate) +
            (specificDieselLiters * dieselRegularRate) +
            (specificMobileOilLiters * mobileOilRegularRate);

        if (specificCreditTotal > 0 && specificRegularValue <= 0) {
            specificRegularValue = specificCreditTotal;
        }
        creditLitersValue = regularCreditTotal + specificRegularValue;
    } else {
        const fuelOnlyRate = netTotalFuelLitersForRate > 0 ? fuelTotal / netTotalFuelLitersForRate : 0;
        creditLitersValue = totalCreditLiters * fuelOnlyRate;
    }

    const cashSales = Math.max(0, totalTodaySales - creditLitersValue);
    const todayTotalSales = cashSales + creditSales;

    return {
        fuelTotal,
        petrolSales,
        dieselSales,
        petrolLiters,
        dieselLiters,
        mobileOilSales,
        mobileOilLiters,
        creditSales,
        totalCreditLiters,
        cashSales,
        todayTotalSales
    };
}

/** Resolve single-date opening and closing cash across one or more cash_management entries without double-counting chained shifts. */
function resolveSingleDateCashSummary(cashRows) {
    const rows = Array.isArray(cashRows) ? cashRows : [];
    if (rows.length === 0) {
        return { previousDayCash: 0, cashInHand: 0 };
    }
    if (rows.length === 1) {
        return {
            previousDayCash: parseFloat(rows[0].cash_from_previous_day) || 0,
            cashInHand: parseFloat(rows[0].final_cash_in_hand) || 0
        };
    }

    // Rows are ordered newest-first; walk oldest-to-newest to collapse chained shift carry-overs.
    const oldest = rows[rows.length - 1];
    let previousDayCash = parseFloat(oldest.cash_from_previous_day) || 0;
    let cashInHand = 0;
    let currentFinal = parseFloat(oldest.final_cash_in_hand) || 0;

    for (let idx = rows.length - 2; idx >= 0; idx--) {
        const nextRow = rows[idx];
        const nextPrev = parseFloat(nextRow.cash_from_previous_day) || 0;
        const nextFinal = parseFloat(nextRow.final_cash_in_hand) || 0;
        if (Math.abs(nextPrev - currentFinal) < 0.01) {
            currentFinal = nextFinal;
        } else {
            cashInHand += currentFinal;
            previousDayCash += nextPrev;
            currentFinal = nextFinal;
        }
    }
    cashInHand += currentFinal;

    return { previousDayCash, cashInHand };
}

/** Build the Daily Cash (A - B) and Bank Deposit Reconciliation payload. */
function buildDailyReconciliation({
    sales = 0,
    recoveries = 0,
    otherIncome = 0,
    previousDayCash = 0,
    creditSales = 0,
    expenses = 0,
    nonCashPaymentModes = 0,
    bankDeposits = 0,
    cashOutflowNet = 0,
    cashOutflowOwner = 0,
    cashCreditPaidToCustomers = 0,
    cashOutflowSupplierPayments = 0,
    pumpAdvance = 0,
    pumpAdvanceReceived,
    pumpAdvanceOutflow = 0,
    staffAdvanceCredit = 0,
    staffAdvanceRecovery = 0,
    cashInHand = 0
} = {}) {
    const resolvedPumpAdvanceReceived = pumpAdvanceReceived !== undefined ? pumpAdvanceReceived : pumpAdvance;
    const resolvedPumpAdvanceOutflow = pumpAdvanceOutflow !== undefined ? pumpAdvanceOutflow : 0;

    const roundedSales = round2(sales);
    const roundedRecoveries = round2(recoveries);
    const roundedOtherIncome = round2(otherIncome);
    const roundedPreviousDayCash = round2(previousDayCash);
    const roundedStaffAdvanceRecovery = round2(staffAdvanceRecovery);
    const sideA = round2(roundedSales + roundedRecoveries + roundedOtherIncome + roundedStaffAdvanceRecovery);

    const roundedCreditSales = round2(creditSales);
    const roundedExpenses = round2(expenses);
    const roundedStaffAdvanceCredit = round2(staffAdvanceCredit);
    const roundedNonCashPaymentModes = round2(nonCashPaymentModes);
    const roundedCashCreditPaidToCustomers = round2(cashCreditPaidToCustomers);
    const sideB = round2(roundedCreditSales + roundedExpenses + roundedStaffAdvanceCredit + roundedNonCashPaymentModes + roundedCashCreditPaidToCustomers);

    const netCashAB = round2(sideA - sideB);
    const roundedBankDeposits = round2(bankDeposits);
    const roundedCashOutflowNet = round2(cashOutflowNet);
    const roundedCashOutflowOwner = round2(cashOutflowOwner);
    const roundedCashOutflowSupplierPayments = round2(cashOutflowSupplierPayments);
    const roundedPumpAdvanceReceived = round2(resolvedPumpAdvanceReceived);
    const roundedPumpAdvanceOutflow = round2(resolvedPumpAdvanceOutflow);
    const roundedPumpAdvance = roundedPumpAdvanceReceived;
    const roundedCashInHand = round2(cashInHand);

    // Compute expected cash from unrounded inputs before final round2 to prevent sub-rupee drift.
    const expectedCashAfterOutflows = round2(
        (Number(previousDayCash) || 0) +
        (Number(sales) || 0) +
        (Number(recoveries) || 0) +
        (Number(otherIncome) || 0) +
        (Number(staffAdvanceRecovery) || 0) +
        (Number(resolvedPumpAdvanceReceived) || 0) -
        (Number(creditSales) || 0) -
        (Number(expenses) || 0) -
        (Number(staffAdvanceCredit) || 0) -
        (Number(nonCashPaymentModes) || 0) -
        (Number(bankDeposits) || 0) -
        (Number(cashOutflowNet) || 0) -
        (Number(cashOutflowOwner) || 0) -
        (Number(resolvedPumpAdvanceOutflow) || 0) -
        (Number(cashOutflowSupplierPayments) || 0)
    );
    const variance = round2(roundedCashInHand - expectedCashAfterOutflows);

    return {
        sales: roundedSales,
        recoveries: roundedRecoveries,
        otherIncome: roundedOtherIncome,
        previousDayCash: roundedPreviousDayCash,
        sideA,
        creditSales: roundedCreditSales,
        expenses: roundedExpenses,
        staffAdvance: roundedStaffAdvanceCredit,
        sideB,
        netCashAB,
        nonCashPaymentModes: roundedNonCashPaymentModes,
        nonCashPaymentModesGross: roundedNonCashPaymentModes,
        bankDeposits: roundedBankDeposits,
        cashOutflowNet: roundedCashOutflowNet,
        cashOutflowOwner: roundedCashOutflowOwner,
        cashCreditPaidToCustomers: round2(cashCreditPaidToCustomers),
        cashOutflowSupplierPayments: roundedCashOutflowSupplierPayments,
        pumpAdvance: roundedPumpAdvance,
        pumpAdvanceReceived: roundedPumpAdvanceReceived,
        pumpAdvanceOutflow: roundedPumpAdvanceOutflow,
        staffAdvanceCredit: roundedStaffAdvanceCredit,
        staffAdvanceRecovery: roundedStaffAdvanceRecovery,
        cashInHand: roundedCashInHand,
        recordedCashInHand: roundedCashInHand,
        expectedCashAfterOutflows,
        variance
    };
}

function fetchFuelSalesSummary(connection, pumpId, fromDate, toDate) {
    return connection.execute(
        `SELECT 
            COALESCE(SUM(nr.sales_amount), 0) as total_sales,
            COALESCE(SUM(nr.total_sold), 0) as total_fuel_liters,
            COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' OR LOWER(TRIM(n.nozzle_type)) IN ('pmg', 'ms', 'super') THEN nr.sales_amount ELSE 0 END), 0) as petrol_sales,
            COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' OR LOWER(TRIM(n.nozzle_type)) = 'hsd' THEN nr.sales_amount ELSE 0 END), 0) as diesel_sales,
            COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' OR LOWER(TRIM(n.nozzle_type)) IN ('pmg', 'ms', 'super') THEN nr.total_sold ELSE 0 END), 0) as petrol_liters,
            COALESCE(SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' OR LOWER(TRIM(n.nozzle_type)) = 'hsd' THEN nr.total_sold ELSE 0 END), 0) as diesel_liters
        FROM nozzle_readings nr
        JOIN nozzles n ON nr.nozzle_id = n.id
        JOIN machines m ON n.machine_id = m.id
        INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
        WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND (nr.Active = 1 OR nr.Active IS NULL)`,
        [pumpId, fromDate, toDate]
    );
}

async function fetchTankReturnsLitersByFuelType(connection, pumpId, fromDate, toDate) {
    try {
        const [rows] = await connection.execute(
            `SELECT
                COALESCE(SUM(tr.liters_returned), 0) AS total_returned,
                COALESCE(SUM(CASE WHEN LOWER(COALESCE(n.nozzle_type, '')) LIKE '%petrol%' OR LOWER(TRIM(COALESCE(n.nozzle_type, ''))) IN ('pmg', 'ms', 'super') THEN tr.liters_returned ELSE 0 END), 0) AS petrol_returned,
                COALESCE(SUM(CASE WHEN LOWER(COALESCE(n.nozzle_type, '')) LIKE '%diesel%' OR LOWER(TRIM(COALESCE(n.nozzle_type, ''))) = 'hsd' THEN tr.liters_returned ELSE 0 END), 0) AS diesel_returned
             FROM tank_returns tr
             INNER JOIN daily_sales_entries dse ON tr.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
             LEFT JOIN nozzles n ON tr.nozzle_id = n.id
             WHERE dse.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND (tr.Active = 1 OR tr.Active IS NULL)`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0]) || { total_returned: 0, petrol_returned: 0, diesel_returned: 0 };
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
            return { total_returned: 0, petrol_returned: 0, diesel_returned: 0 };
        }
        throw err;
    }
}

function fetchMobileOilSummary(connection, pumpId, fromDate, toDate) {
    return connection.execute(
        `SELECT
            COALESCE(SUM(mo.total_amount), 0) as total_amount,
            COALESCE(SUM(mo.liters_sold), 0) as liters_sold
         FROM mobile_oil_cash_sales mo
         INNER JOIN daily_sales_entries dse ON mo.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
         WHERE (mo.Active = 1 OR mo.Active IS NULL)
             AND dse.pump_id = ?
             AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)`,
        [pumpId, fromDate, toDate]
    );
}

function fetchCreditSalesSummary(connection, pumpId, fromDate, toDate) {
    return connection.execute(
        `SELECT
            COALESCE(SUM(cs.total_amount), 0) as total,
            COALESCE(SUM(cs.quantity_liters), 0) as total_liters,
            COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' THEN cs.total_amount ELSE 0 END), 0) as specific_credit_total,
            COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' AND (LOWER(COALESCE(cs.fuel_type, '')) LIKE '%diesel%' OR LOWER(COALESCE(cs.fuel_type, '')) = 'hsd') THEN cs.quantity_liters ELSE 0 END), 0) as specific_diesel_liters,
            COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' AND (LOWER(COALESCE(cs.fuel_type, '')) LIKE '%mobile%' OR LOWER(COALESCE(cs.fuel_type, '')) LIKE '%oil%' OR LOWER(COALESCE(cs.fuel_type, '')) LIKE '%lube%') THEN cs.quantity_liters ELSE 0 END), 0) as specific_mobile_oil_liters,
            COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%diesel%' AND LOWER(COALESCE(cs.fuel_type, '')) != 'hsd' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%mobile%' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%oil%' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%lube%' THEN cs.quantity_liters ELSE 0 END), 0) as specific_petrol_liters
        FROM credit_sales cs
        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
        WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND (cs.Active = 1 OR cs.Active IS NULL)`,
        [pumpId, fromDate, toDate]
    );
}

function fetchCashOutflowTotal(connection, outflowType, pumpId, fromDate, toDate) {
    const tableName = CASH_OUTFLOW_TABLES[outflowType];
    if (!tableName) {
        throw new Error(`Unsupported cash outflow type: ${outflowType}`);
    }
    return connection.execute(
        `SELECT COALESCE(SUM(co.amount), 0) as total FROM ${tableName} co
        INNER JOIN cash_management cm ON co.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
        INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
        WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
          AND (co.Active = 1 OR co.Active IS NULL)`,
        [pumpId, fromDate, toDate]
    );
}

function fetchDailyExpensesTotal(connection, pumpId, fromDate, toDate) {
    return connection.execute(
        `SELECT COALESCE(SUM(de.amount), 0) as total FROM daily_expenses de
        INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
        INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
        WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND (de.Active = 1 OR de.Active IS NULL)`,
        [pumpId, fromDate, toDate]
    );
}

async function fetchCashManagementRows(connection, pumpId, fromDate, toDate, limitOne = false) {
    const limitClause = limitOne ? ' LIMIT 1' : '';
    const baseTail = `FROM cash_management cm
            INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
            WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
              AND (cm.Active = 1 OR cm.Active IS NULL)
            ORDER BY dse.entry_date DESC, cm.id DESC${limitClause}`;
    try {
        return await connection.execute(
            `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day, COALESCE(cm.other_income, 0) AS other_income, COALESCE(cm.cash_from_recovery, 0) AS cash_from_recovery ${baseTail}`,
            [pumpId, fromDate, toDate]
        );
    } catch (err) {
        if (err.code !== 'ER_BAD_FIELD_ERROR') {
            throw err;
        }
        try {
            return await connection.execute(
                `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day, COALESCE(cm.other_income, 0) AS other_income, 0 AS cash_from_recovery ${baseTail}`,
                [pumpId, fromDate, toDate]
            );
        } catch (innerErr) {
            if (innerErr.code !== 'ER_BAD_FIELD_ERROR') {
                throw innerErr;
            }
            return connection.execute(
                `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day, 0 AS other_income, 0 AS cash_from_recovery ${baseTail}`,
                [pumpId, fromDate, toDate]
            );
        }
    }
}

const CASH_MGMT_SUM_COLUMNS = new Set(['other_income', 'cash_from_recovery']);

async function fetchCashManagementColumnTotal(connection, columnName, pumpId, fromDate, toDate) {
    if (!CASH_MGMT_SUM_COLUMNS.has(columnName)) {
        throw new Error(`Unsupported cash_management sum column: ${columnName}`);
    }
    try {
        const [rows] = await connection.execute(
            `SELECT COALESCE(SUM(COALESCE(cm.${columnName}, 0)), 0) AS total
             FROM cash_management cm
             INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
             WHERE dse.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND (cm.Active = 1 OR cm.Active IS NULL)`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0] && parseFloat(rows[0].total)) || 0;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
            return 0;
        }
        throw err;
    }
}

async function fetchOtherIncomeTotal(connection, pumpId, fromDate, toDate) {
    return fetchCashManagementColumnTotal(connection, 'other_income', pumpId, fromDate, toDate);
}

async function fetchCashFromRecoveryTotal(connection, pumpId, fromDate, toDate) {
    return fetchCashManagementColumnTotal(connection, 'cash_from_recovery', pumpId, fromDate, toDate);
}

/** Build a constant SQL predicate matching cash recovery modes while excluding bank/depo/non-cash modes. */
function sqlCashModePredicate(colExpr = "COALESCE(fscr.payment_mode, 'cash')") {
    const modeExpr = `LOWER(TRIM(${colExpr}))`;
    const normalizedExpr = `REPLACE(REPLACE(${modeExpr}, '_', ' '), '-', ' ')`;
    return `(
        ${normalizedExpr} IN ('cash', 'cash in hand', 'daily sales cash', '')
        OR (
            ${normalizedExpr} LIKE '%cash%'
            AND ${normalizedExpr} NOT LIKE '%bank%'
            AND ${normalizedExpr} NOT LIKE '%account%'
            AND ${normalizedExpr} NOT LIKE '%depo%'
            AND ${normalizedExpr} NOT LIKE '%cheque%'
            AND ${normalizedExpr} NOT LIKE '%online%'
            AND ${normalizedExpr} NOT LIKE '%card%'
            AND ${normalizedExpr} NOT LIKE '%ibft%'
            AND ${normalizedExpr} NOT LIKE '%qr%'
            AND ${normalizedExpr} NOT LIKE '%credit%'
        )
    )`;
}

/** Build a constant SQL predicate matching cash recovery payment modes while excluding bank/depo/non-cash modes. */
function sqlFscrCashPredicate(alias = 'fscr') {
    return sqlCashModePredicate(`COALESCE(${alias}.payment_mode, 'cash')`);
}

/**
 * Resolve the effective accounting date for a fuel_station_customer_recoveries row:
 * - Daily-entry local recoveries linked via customer_ledger (`| Entry #<id>`) resolve to dse.entry_date
 * - Daily-entry supplier recoveries (`ws_customer_id`) resolve to dse.entry_date when submitted together
 * - Standalone rows keep DATE(COALESCE(fscr.recovery_date, fscr.CD))
 */
function sqlFscrEffectiveDateExpr(alias = 'fscr') {
    return `COALESCE(
        CASE
            WHEN ${alias}.transactionID IS NULL AND ${alias}.customer_id IS NOT NULL THEN (
                SELECT DATE(dse_link.entry_date)
                FROM customer_ledger cl_link
                INNER JOIN daily_sales_entries dse_link
                  ON dse_link.pump_id = ${alias}.station_id
                 AND (dse_link.Active = 1 OR dse_link.Active IS NULL)
                 AND TRIM(COALESCE(cl_link.purpose, '')) LIKE CONCAT('%| Entry #', dse_link.id)
                WHERE (cl_link.Active = 1 OR cl_link.Active IS NULL)
                  AND cl_link.customer_id = ${alias}.customer_id
                  AND UPPER(TRIM(COALESCE(cl_link.ref_type, ''))) = 'RECOVERY'
                  AND ABS(COALESCE(cl_link.credit, 0) - COALESCE(${alias}.amount, 0)) < 0.01
                  AND (
                      ${alias}.CD IS NULL
                      OR cl_link.CD IS NULL
                      OR ABS(TIMESTAMPDIFF(SECOND, ${alias}.CD, cl_link.CD)) <= 300
                      OR DATE(${alias}.CD) = DATE(cl_link.CD)
                  )
                ORDER BY
                  CASE
                    WHEN TRIM(COALESCE(${alias}.reference, '')) <> ''
                     AND cl_link.purpose LIKE CONCAT('Recovery | ', TRIM(${alias}.reference), ' | Entry #%')
                    THEN 0 ELSE 1
                  END ASC,
                  ABS(TIMESTAMPDIFF(SECOND, COALESCE(${alias}.CD, dse_link.entry_date), COALESCE(cl_link.CD, dse_link.entry_date))) ASC,
                  dse_link.id DESC
                LIMIT 1
            )
            WHEN ${alias}.transactionID IS NULL AND ${alias}.ws_customer_id IS NOT NULL THEN (
                SELECT DATE(dse_ws.entry_date)
                FROM daily_sales_entries dse_ws
                INNER JOIN cash_management cm_ws
                  ON cm_ws.daily_entry_id = dse_ws.id
                 AND (cm_ws.Active = 1 OR cm_ws.Active IS NULL)
                WHERE dse_ws.pump_id = ${alias}.station_id
                  AND (dse_ws.Active = 1 OR dse_ws.Active IS NULL)
                  AND COALESCE(cm_ws.cash_from_recovery, 0) > 0
                  AND (
                      (${alias}.CD IS NOT NULL AND dse_ws.submitted_at IS NOT NULL AND ABS(TIMESTAMPDIFF(SECOND, ${alias}.CD, dse_ws.submitted_at)) <= 300)
                      OR (${alias}.CD IS NOT NULL AND dse_ws.cd IS NOT NULL AND ABS(TIMESTAMPDIFF(SECOND, ${alias}.CD, dse_ws.cd)) <= 300)
                  )
                ORDER BY dse_ws.id DESC
                LIMIT 1
            )
            ELSE NULL
        END,
        DATE(COALESCE(${alias}.recovery_date, ${alias}.CD))
    )`;
}

/**
 * Build a unified parameterized subquery for pump customer recoveries in [fromDate, toDate],
 * combining fscr (re-anchored to dse.entry_date when daily-entry linked) with any unmatched
 * customer_ledger daily-entry recovery rows without double-counting.
 */
function buildUnifiedCustomerRecoveriesSubquery(pumpId, fromDate, toDate) {
    const effectiveDateExpr = sqlFscrEffectiveDateExpr('fscr');
    const sql = `(
        SELECT
            fscr_dated.customer_id,
            fscr_dated.ws_customer_id,
            fscr_dated.amount,
            fscr_dated.payment_mode,
            fscr_dated.effective_date
        FROM (
            SELECT
                fscr.customer_id,
                fscr.ws_customer_id,
                fscr.amount,
                fscr.payment_mode,
                ${effectiveDateExpr} AS effective_date
            FROM fuel_station_customer_recoveries fscr
            WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
              AND fscr.station_id = ?
              AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)
        ) fscr_dated
        WHERE fscr_dated.effective_date BETWEEN ? AND ?

        UNION ALL

        SELECT
            cl.customer_id,
            NULL AS ws_customer_id,
            cl.credit AS amount,
            cl.received_in AS payment_mode,
            DATE(dse.entry_date) AS effective_date
        FROM customer_ledger cl
        INNER JOIN daily_sales_entries dse
          ON dse.pump_id = ?
         AND dse.entry_date >= CONCAT(?, ' 00:00:00')
         AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
         AND (dse.Active = 1 OR dse.Active IS NULL)
         AND TRIM(COALESCE(cl.purpose, '')) LIKE CONCAT('%| Entry #', dse.id)
        WHERE (cl.Active = 1 OR cl.Active IS NULL)
          AND UPPER(TRIM(COALESCE(cl.ref_type, ''))) = 'RECOVERY'
          AND COALESCE(cl.credit, 0) > 0
          AND cl.customer_id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1
              FROM fuel_station_customer_recoveries fscr2
              WHERE (fscr2.Active = 1 OR fscr2.Active IS NULL)
                AND fscr2.station_id = dse.pump_id
                AND fscr2.customer_id = cl.customer_id
                AND fscr2.transactionID IS NULL
                AND ABS(COALESCE(fscr2.amount, 0) - COALESCE(cl.credit, 0)) < 0.01
                AND (
                    fscr2.CD IS NULL
                    OR cl.CD IS NULL
                    OR ABS(TIMESTAMPDIFF(SECOND, fscr2.CD, cl.CD)) <= 300
                    OR DATE(fscr2.CD) = DATE(cl.CD)
                )
          )
    )`;
    return {
        sql,
        params: [pumpId, fromDate, toDate, pumpId, fromDate, toDate]
    };
}

async function fetchCustomerRecoveriesTotal(connection, pumpId, fromDate, toDate, cashOnly = false) {
    const recCashPred = sqlCashModePredicate("COALESCE(rec.payment_mode, 'cash')");
    const cashPred = sqlFscrCashPredicate('fscr');
    const unified = buildUnifiedCustomerRecoveriesSubquery(pumpId, fromDate, toDate);
    const attempts = cashOnly
        ? [
            {
                sql: `SELECT
                        COALESCE(SUM(CASE WHEN ${recCashPred} THEN rec.amount ELSE 0 END), 0) AS total,
                        COALESCE(SUM(CASE WHEN NOT (${recCashPred}) THEN 1 ELSE 0 END), 0) AS non_cash_count
                      FROM ${unified.sql} rec`,
                params: unified.params
            },
            {
                sql: `SELECT
                        COALESCE(SUM(CASE WHEN ${cashPred} THEN fscr.amount ELSE 0 END), 0) AS total,
                        COALESCE(SUM(CASE WHEN NOT (${cashPred}) THEN 1 ELSE 0 END), 0) AS non_cash_count
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(COALESCE(fscr.recovery_date, fscr.CD)) BETWEEN ? AND ?
                        AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)`,
                params: [pumpId, fromDate, toDate]
            },
            {
                sql: `SELECT
                        COALESCE(SUM(CASE WHEN ${cashPred} THEN fscr.amount ELSE 0 END), 0) AS total,
                        COALESCE(SUM(CASE WHEN NOT (${cashPred}) THEN 1 ELSE 0 END), 0) AS non_cash_count
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                        AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)`,
                params: [pumpId, fromDate, toDate]
            },
            {
                sql: `SELECT COALESCE(SUM(fscr.amount), 0) AS total, 0 AS non_cash_count
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                        AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)`,
                params: [pumpId, fromDate, toDate]
            }
        ]
        : [
            {
                sql: `SELECT COALESCE(SUM(rec.amount), 0) AS total, 0 AS non_cash_count
                      FROM ${unified.sql} rec`,
                params: unified.params
            },
            {
                sql: `SELECT COALESCE(SUM(fscr.amount), 0) AS total, 0 AS non_cash_count
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(COALESCE(fscr.recovery_date, fscr.CD)) BETWEEN ? AND ?
                        AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)`,
                params: [pumpId, fromDate, toDate]
            },
            {
                sql: `SELECT COALESCE(SUM(fscr.amount), 0) AS total, 0 AS non_cash_count
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                        AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)`,
                params: [pumpId, fromDate, toDate]
            }
        ];

    for (let idx = 0; idx < attempts.length; idx++) {
        try {
            return await connection.execute(attempts[idx].sql, attempts[idx].params);
        } catch (err) {
            if ((err.code !== 'ER_BAD_FIELD_ERROR' && err.code !== 'ER_NO_SUCH_TABLE') || idx === attempts.length - 1) {
                throw err;
            }
        }
    }
    return [[{ total: 0, non_cash_count: 0 }]];
}

/** Fetch customer recoveries list for a pump date range (cash-only when cashOnly=true). */
async function fetchCustomerRecoveriesList(connection, pumpId, fromDate, toDate, cashOnly = true) {
    const recCashFilter = cashOnly ? `AND ${sqlCashModePredicate("COALESCE(rec.payment_mode, 'cash')")}` : '';
    const cashFilter = cashOnly ? `AND ${sqlFscrCashPredicate('fscr')}` : '';
    const unified = buildUnifiedCustomerRecoveriesSubquery(pumpId, fromDate, toDate);
    const buildUnifiedSql = (withCashFilter) => `SELECT
            agg.customer_type,
            agg.customerId,
            CASE
                WHEN agg.customer_type = 'ws'
                    THEN COALESCE(wc.name, CONCAT('Customer #', agg.customerId))
                ELSE COALESCE(fsc.customer_name, CONCAT('Customer #', agg.customerId))
            END AS customer_name,
            agg.remaining_amount,
            NULL AS due_since,
            0 AS last_payment,
            agg.recovery_last_amount,
            agg.recovery_date
         FROM (
             SELECT
                 CASE
                     WHEN rec.ws_customer_id IS NOT NULL THEN 'ws'
                     ELSE 'local'
                 END AS customer_type,
                 COALESCE(rec.ws_customer_id, rec.customer_id) AS customerId,
                 COALESCE(SUM(rec.amount), 0) AS remaining_amount,
                 MAX(rec.amount) AS recovery_last_amount,
                 MAX(rec.effective_date) AS recovery_date
             FROM ${unified.sql} rec
             WHERE 1 = 1
               ${withCashFilter}
             GROUP BY
                 CASE
                     WHEN rec.ws_customer_id IS NOT NULL THEN 'ws'
                     ELSE 'local'
                 END,
                 COALESCE(rec.ws_customer_id, rec.customer_id)
         ) agg
         LEFT JOIN fuel_station_customer fsc
                ON agg.customer_type = 'local'
               AND agg.customerId = fsc.customer_id
               AND (fsc.Active = 1 OR fsc.Active IS NULL)
         LEFT JOIN customers wc
                ON agg.customer_type = 'ws'
               AND agg.customerId = wc.id
               AND (wc.active = 1 OR wc.active IS NULL)
         ORDER BY agg.remaining_amount DESC, agg.recovery_date DESC
         LIMIT 15`;

    const buildSql = (dateExpr, withCashFilter) => `SELECT
            agg.customer_type,
            agg.customerId,
            CASE
                WHEN agg.customer_type = 'ws'
                    THEN COALESCE(wc.name, CONCAT('Customer #', agg.customerId))
                ELSE COALESCE(fsc.customer_name, CONCAT('Customer #', agg.customerId))
            END AS customer_name,
            agg.remaining_amount,
            NULL AS due_since,
            0 AS last_payment,
            agg.recovery_last_amount,
            agg.recovery_date
         FROM (
             SELECT
                 CASE
                     WHEN fscr.ws_customer_id IS NOT NULL THEN 'ws'
                     ELSE 'local'
                 END AS customer_type,
                 COALESCE(fscr.ws_customer_id, fscr.customer_id) AS customerId,
                 COALESCE(SUM(fscr.amount), 0) AS remaining_amount,
                 MAX(fscr.amount) AS recovery_last_amount,
                 MAX(DATE(${dateExpr})) AS recovery_date
             FROM fuel_station_customer_recoveries fscr
             WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
               AND fscr.station_id = ?
               AND DATE(${dateExpr}) BETWEEN ? AND ?
               AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)
               ${withCashFilter}
             GROUP BY
                 CASE
                     WHEN fscr.ws_customer_id IS NOT NULL THEN 'ws'
                     ELSE 'local'
                 END,
                 COALESCE(fscr.ws_customer_id, fscr.customer_id)
         ) agg
         LEFT JOIN fuel_station_customer fsc
                ON agg.customer_type = 'local'
               AND agg.customerId = fsc.customer_id
               AND (fsc.Active = 1 OR fsc.Active IS NULL)
         LEFT JOIN customers wc
                ON agg.customer_type = 'ws'
               AND agg.customerId = wc.id
               AND (wc.active = 1 OR wc.active IS NULL)
         ORDER BY agg.remaining_amount DESC, agg.recovery_date DESC
         LIMIT 15`;

    const attempts = [
        { sql: buildUnifiedSql(recCashFilter), params: unified.params },
        { sql: buildSql('COALESCE(fscr.recovery_date, fscr.CD)', cashFilter), params: [pumpId, fromDate, toDate] },
        { sql: buildSql('fscr.recovery_date', cashFilter), params: [pumpId, fromDate, toDate] },
        ...(cashOnly ? [{ sql: buildSql('fscr.recovery_date', ''), params: [pumpId, fromDate, toDate] }] : [])
    ];
    for (let idx = 0; idx < attempts.length; idx++) {
        try {
            return await connection.execute(attempts[idx].sql, attempts[idx].params);
        } catch (err) {
            if ((err.code !== 'ER_BAD_FIELD_ERROR' && err.code !== 'ER_NO_SUCH_TABLE') || idx === attempts.length - 1) {
                throw err;
            }
        }
    }
    return [[]];
}

/** Resolve cash recoveries without double-counting fscr and cash_management.cash_from_recovery or leaking non-cash recoveries. */
function resolveCustomerCashRecoveries(recoveriesResult, cashFromRecovery = 0) {
    const row = (recoveriesResult && recoveriesResult[0] && recoveriesResult[0][0]) || {};
    const fscrCashTotal = parseFloat(row.total) || 0;
    const nonCashCount = parseInt(row.non_cash_count, 10) || 0;
    if (fscrCashTotal > 0) {
        return fscrCashTotal;
    }
    if (nonCashCount > 0) {
        return 0;
    }
    return Math.max(0, parseFloat(cashFromRecovery) || 0);
}

/** Fetch staff advance totals (debit paid out / credit recovered) for a pump date range. */
function fetchStaffAdvanceSummary(connection, pumpId, fromDate, toDate) {
    return connection.execute(
        `SELECT
            COALESCE(SUM(sas.debit), 0) as total,
            COALESCE(SUM(sas.debit), 0) as debit_total,
            COALESCE(SUM(sas.credit), 0) as credit_total
         FROM staff_advance_salary sas
         INNER JOIN cash_management cm ON sas.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
         INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
         WHERE dse.pump_id = ?
           AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
           AND (sas.Active = 1 OR sas.Active IS NULL)`,
        [pumpId, fromDate, toDate]
    );
}

/** Fetch non-cash payment mode totals (BANK_CARD, SHELL_CARD, QR_PAY) for a pump date range. */
async function fetchNonCashPaymentModesTotal(connection, pumpId, fromDate, toDate) {
    try {
        const [rows] = await connection.execute(
            `SELECT COALESCE(SUM(dspm.amount), 0) AS total
             FROM daily_sales_payment_modes dspm
             INNER JOIN daily_sales_entries dse ON dspm.daily_sale_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
             WHERE dse.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND UPPER(TRIM(dspm.payment_mode)) IN ('BANK_CARD', 'SHELL_CARD', 'QR_PAY', 'GOVT_SUBSIDY')
               AND (dspm.active = 1 OR dspm.active IS NULL)`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0] && parseFloat(rows[0].total)) || 0;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') {
            return 0;
        }
        if (err.code === 'ER_BAD_FIELD_ERROR') {
            try {
                const [altLinkRows] = await connection.execute(
                    `SELECT COALESCE(SUM(dspm.amount), 0) AS total
                     FROM daily_sales_payment_modes dspm
                     INNER JOIN daily_sales_entries dse ON dspm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
                     WHERE dse.pump_id = ?
                       AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                       AND UPPER(TRIM(dspm.payment_mode)) IN ('BANK_CARD', 'SHELL_CARD', 'QR_PAY', 'GOVT_SUBSIDY')
                       AND (dspm.active = 1 OR dspm.active IS NULL)`,
                    [pumpId, fromDate, toDate]
                );
                return (altLinkRows && altLinkRows[0] && parseFloat(altLinkRows[0].total)) || 0;
            } catch (altLinkErr) {
                if (altLinkErr.code !== 'ER_BAD_FIELD_ERROR') {
                    if (altLinkErr.code === 'ER_NO_SUCH_TABLE') return 0;
                    throw altLinkErr;
                }
            }
            try {
                const [fallbackRows] = await connection.execute(
                    `SELECT COALESCE(SUM(dspm.amount), 0) AS total
                     FROM daily_sales_payment_modes dspm
                     WHERE dspm.pump_id = ?
                       AND DATE(dspm.entry_date) BETWEEN ? AND ?
                       AND UPPER(TRIM(dspm.payment_mode)) IN ('BANK_CARD', 'SHELL_CARD', 'QR_PAY', 'GOVT_SUBSIDY')
                       AND (dspm.active = 1 OR dspm.active IS NULL)`,
                    [pumpId, fromDate, toDate]
                );
                return (fallbackRows && fallbackRows[0] && parseFloat(fallbackRows[0].total)) || 0;
            } catch (fallbackErr) {
                if (fallbackErr.code === 'ER_NO_SUCH_TABLE' || fallbackErr.code === 'ER_BAD_FIELD_ERROR') {
                    return 0;
                }
                throw fallbackErr;
            }
        }
        throw err;
    }
}

/** Fetch Cash Credit paid out to customers (Local / Wholesale) from cash_outflow_owner. */
async function fetchCashCreditPaidToCustomersTotal(connection, pumpId, fromDate, toDate) {
    try {
        const [rows] = await connection.execute(
            `SELECT COALESCE(SUM(coo.amount), 0) AS total
             FROM cash_outflow_owner coo
             INNER JOIN cash_management cm ON coo.cash_management_id = cm.id
             INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
             WHERE dse.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND (coo.Active = 1 OR coo.Active IS NULL)
               AND UPPER(TRIM(COALESCE(coo.person_type, ''))) IN ('LOCAL', 'WHOLESALE', 'CREDIT CUSTOMER')`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0] && parseFloat(rows[0].total)) || 0;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
            return 0;
        }
        throw err;
    }
}

/** Fetch Daily Sales Cash fuel supplier payments for a pump date range. */
async function fetchCashSupplierPaymentsTotal(connection, pumpId, fromDate, toDate) {
    try {
        const [rows] = await connection.execute(
            `SELECT COALESCE(SUM(COALESCE(fsl.debit_amount, 0) + GREATEST(COALESCE(fsl.advance_amount, 0), 0)), 0) AS total
             FROM fuel_supplier_ledger fsl
             INNER JOIN daily_sales_entries dse
               ON (fsl.reference_type = 'DAILY_SALES_ENTRY' AND fsl.reference_id = dse.id)
             WHERE dse.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND (dse.Active = 1 OR dse.Active IS NULL)
               AND fsl.transaction_type = 'PAYMENT'
               AND (fsl.active = 1 OR fsl.active IS NULL)
               AND LOWER(TRIM(COALESCE(fsl.payment_mode, ''))) = 'daily sales cash'`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0] && parseFloat(rows[0].total)) || 0;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') {
            return 0;
        }
        if (err.code === 'ER_BAD_FIELD_ERROR') {
            try {
                const [fallbackRows] = await connection.execute(
                    `SELECT COALESCE(SUM(COALESCE(fsl.debit_amount, 0) + GREATEST(COALESCE(fsl.advance_amount, 0), 0)), 0) AS total
                     FROM fuel_supplier_ledger fsl
                     INNER JOIN daily_sales_entries dse
                       ON (fsl.reference_type = 'DAILY_SALES_ENTRY' AND fsl.reference_id = dse.id)
                     WHERE dse.pump_id = ?
                       AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                       AND (dse.Active = 1 OR dse.Active IS NULL)
                       AND fsl.transaction_type = 'PAYMENT'
                       AND (fsl.active = 1 OR fsl.active IS NULL)
                       AND LOWER(TRIM(COALESCE(fsl.payment_mode, ''))) = 'daily sales cash'`,
                    [pumpId, fromDate, toDate]
                );
                return (fallbackRows && fallbackRows[0] && parseFloat(fallbackRows[0].total)) || 0;
            } catch (fallbackErr) {
                if (fallbackErr.code === 'ER_NO_SUCH_TABLE' || fallbackErr.code === 'ER_BAD_FIELD_ERROR') {
                    return 0;
                }
                throw fallbackErr;
            }
        }
        throw err;
    }
}

/** Fetch adjusted pump advances received by this pump (added to final_cash_in_hand in submitDailyEntry). */
async function fetchPumpAdvanceReceivedTotal(connection, pumpId, fromDate, toDate) {
    try {
        const [rows] = await connection.execute(
            `SELECT COALESCE(SUM(pa.amount), 0) AS total
             FROM pump_advance pa
             INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
             INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
             WHERE pa.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND (pa.pump_advance_adjusted = 1 OR pa.pump_advance_adjusted = '1')
               AND (pa.Active = 1 OR pa.Active IS NULL)`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0] && parseFloat(rows[0].total)) || 0;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
            return 0;
        }
        throw err;
    }
}

/** Fetch pump advances paid out by this pump's daily entries (subtracted in total_cash_outflow). */
async function fetchPumpAdvanceOutflowTotal(connection, pumpId, fromDate, toDate) {
    try {
        const [rows] = await connection.execute(
            `SELECT COALESCE(SUM(pa.amount), 0) AS total
             FROM pump_advance pa
             INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
             INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
             WHERE dse.pump_id = ?
               AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND (pa.Active = 1 OR pa.Active IS NULL)`,
            [pumpId, fromDate, toDate]
        );
        return (rows && rows[0] && parseFloat(rows[0].total)) || 0;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE') {
            return 0;
        }
        throw err;
    }
}

/** Fetch total active adjusted pump advances received for a pump date range. */
async function fetchPumpAdvanceTotal(connection, pumpId, fromDate, toDate) {
    return fetchPumpAdvanceReceivedTotal(connection, pumpId, fromDate, toDate);
}


const STANDARD_FUEL_STOCK_KEYS = new Set(['petrol', 'diesel', 'vpower', 'hioctane', 'kerosene']);
const NON_MOBILE_FUEL_SQL_LIST = `'petrol', 'pmg', 'ms', 'super', 'diesel', 'hsd', 'v-power', 'vpower', 'hi-octane', 'hioctane', 'kerosene'`;

/** Build a parameterized-free SQL fuel-type equivalence condition between two columns. */
function sqlFuelTypeMatch(colA, colB) {
    return `(
        LOWER(TRIM(COALESCE(${colA}, ''))) = LOWER(TRIM(COALESCE(${colB}, '')))
        OR REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${colA}, ''))), '-', ''), '_', ''), ' ', '') = REPLACE(REPLACE(REPLACE(LOWER(TRIM(COALESCE(${colB}, ''))), '-', ''), '_', ''), ' ', '')
        OR (LOWER(TRIM(COALESCE(${colA}, ''))) IN ('diesel', 'hsd') AND LOWER(TRIM(COALESCE(${colB}, ''))) IN ('diesel', 'hsd'))
        OR (LOWER(TRIM(COALESCE(${colA}, ''))) IN ('petrol', 'pmg', 'ms', 'super') AND LOWER(TRIM(COALESCE(${colB}, ''))) IN ('petrol', 'pmg', 'ms', 'super'))
    )`;
}

/** Build a SQL predicate matching Mobile Oil / Lube inventory_batches rows (excluding standard/non-mobile fuels). */
function sqlInventoryBatchIsMobileOil(ibAlias = 'ib', withFuelTypesExclusion = true, fuelTypesAlias = 'fty') {
    const fuelTypesCheck = withFuelTypesExclusion
        ? `AND NOT EXISTS (
            SELECT 1
            FROM fuel_types ${fuelTypesAlias}
            WHERE LOWER(TRIM(COALESCE(${fuelTypesAlias}.name, ''))) = LOWER(TRIM(COALESCE(${ibAlias}.fuel_type, '')))
              AND LOWER(TRIM(COALESCE(${fuelTypesAlias}.name, ''))) NOT LIKE '%mobile%'
              AND LOWER(TRIM(COALESCE(${fuelTypesAlias}.name, ''))) NOT LIKE '%oil%'
              AND LOWER(TRIM(COALESCE(${fuelTypesAlias}.name, ''))) NOT LIKE '%lube%'
        )`
        : '';

    return `(
        LOWER(TRIM(COALESCE(${ibAlias}.fuel_type, ''))) LIKE '%mobile%'
        OR LOWER(TRIM(COALESCE(${ibAlias}.fuel_type, ''))) LIKE '%oil%'
        OR LOWER(TRIM(COALESCE(${ibAlias}.fuel_type, ''))) LIKE '%lube%'
        OR (
            TRIM(COALESCE(${ibAlias}.fuel_type, '')) <> ''
            AND LOWER(TRIM(COALESCE(${ibAlias}.fuel_type, ''))) NOT IN (${NON_MOBILE_FUEL_SQL_LIST})
            ${fuelTypesCheck}
        )
    )`;
}

/**
 * Build a SQL date-range predicate for mobile_oil_purchase that checks BOTH:
 * 1) Linked active PURCHASE inventory_batches (`DATE(ib.entry_date)` OR `DATE(mop.cd)` in range), and
 * 2) Direct active mobile_oil_purchase rows (`DATE(mop.cd)` in range) without an active PURCHASE batch
 *    and excluding OPENING_STOCK batches.
 */
function sqlMobileOilPurchaseDateMatch(mopAlias = 'mop', withInventoryBatches = true, withFuelTypesExclusion = true) {
    if (!withInventoryBatches) {
        return `DATE(${mopAlias}.cd) BETWEEN ? AND ?`;
    }
    return `(
        EXISTS (
            SELECT 1
            FROM inventory_batches ib
            WHERE ib.pump_id = ${mopAlias}.pump_id
              AND ib.reference_id = ${mopAlias}.id
              AND (ib.Active = 1 OR ib.Active IS NULL)
              AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) = 'PURCHASE'
              AND ${sqlInventoryBatchIsMobileOil('ib', withFuelTypesExclusion, 'fty')}
              AND DATE(COALESCE(ib.entry_date, ${mopAlias}.cd)) BETWEEN ? AND ?
        )
        OR (
            DATE(${mopAlias}.cd) BETWEEN ? AND ?
            AND NOT EXISTS (
                SELECT 1
                FROM inventory_batches ib_pur
                WHERE ib_pur.pump_id = ${mopAlias}.pump_id
                  AND ib_pur.reference_id = ${mopAlias}.id
                  AND (ib_pur.Active = 1 OR ib_pur.Active IS NULL)
                  AND UPPER(TRIM(COALESCE(ib_pur.reference_type, ''))) = 'PURCHASE'
                  AND ${sqlInventoryBatchIsMobileOil('ib_pur', withFuelTypesExclusion, 'fty2')}
            )
            AND NOT EXISTS (
                SELECT 1
                FROM inventory_batches ib_open
                WHERE ib_open.pump_id = ${mopAlias}.pump_id
                  AND (ib_open.Active = 1 OR ib_open.Active IS NULL)
                  AND UPPER(TRIM(COALESCE(ib_open.reference_type, ''))) = 'OPENING_STOCK'
                  AND (
                      LOWER(TRIM(COALESCE(ib_open.fuel_type, ''))) LIKE '%mobile%'
                      OR LOWER(TRIM(COALESCE(ib_open.fuel_type, ''))) LIKE '%oil%'
                      OR LOWER(TRIM(COALESCE(ib_open.fuel_type, ''))) LIKE '%lube%'
                  )
                  AND (
                      (
                          ib_open.reference_id = ${mopAlias}.id
                          AND ABS(COALESCE(ib_open.original_qty, 0) - COALESCE(${mopAlias}.liters_purchased, 0)) < 0.0001
                          AND DATE(ib_open.entry_date) = DATE(${mopAlias}.cd)
                      )
                      OR (
                          ib_open.reference_id = ${mopAlias}.pump_id
                          AND ABS(COALESCE(ib_open.original_qty, 0) - COALESCE(${mopAlias}.liters_purchased, 0)) < 0.0001
                          AND DATE(ib_open.entry_date) = DATE(${mopAlias}.cd)
                      )
                  )
            )
        )
    )`;
}

/**
 * Build a SQL predicate matching mobile_oil_purchase rows strictly AFTER a target date
 * (used to back-adjust live tank current_level when viewing earlier dates).
 */
function sqlMobileOilPurchaseAfterDate(mopAlias = 'mop', withInventoryBatches = true, withFuelTypesExclusion = true) {
    if (!withInventoryBatches) {
        return `DATE(${mopAlias}.cd) > ?`;
    }
    return `(
        EXISTS (
            SELECT 1
            FROM inventory_batches ib
            WHERE ib.pump_id = ${mopAlias}.pump_id
              AND ib.reference_id = ${mopAlias}.id
              AND (ib.Active = 1 OR ib.Active IS NULL)
              AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) = 'PURCHASE'
              AND ${sqlInventoryBatchIsMobileOil('ib', withFuelTypesExclusion, 'fty')}
              AND DATE(COALESCE(ib.entry_date, ${mopAlias}.cd)) > ?
        )
        OR (
            DATE(${mopAlias}.cd) > ?
            AND NOT EXISTS (
                SELECT 1
                FROM inventory_batches ib_pur
                WHERE ib_pur.pump_id = ${mopAlias}.pump_id
                  AND ib_pur.reference_id = ${mopAlias}.id
                  AND (ib_pur.Active = 1 OR ib_pur.Active IS NULL)
                  AND UPPER(TRIM(COALESCE(ib_pur.reference_type, ''))) = 'PURCHASE'
                  AND ${sqlInventoryBatchIsMobileOil('ib_pur', withFuelTypesExclusion, 'fty2')}
            )
            AND NOT EXISTS (
                SELECT 1
                FROM inventory_batches ib_open
                WHERE ib_open.pump_id = ${mopAlias}.pump_id
                  AND (ib_open.Active = 1 OR ib_open.Active IS NULL)
                  AND UPPER(TRIM(COALESCE(ib_open.reference_type, ''))) = 'OPENING_STOCK'
                  AND (
                      LOWER(TRIM(COALESCE(ib_open.fuel_type, ''))) LIKE '%mobile%'
                      OR LOWER(TRIM(COALESCE(ib_open.fuel_type, ''))) LIKE '%oil%'
                      OR LOWER(TRIM(COALESCE(ib_open.fuel_type, ''))) LIKE '%lube%'
                  )
                  AND (
                      (
                          ib_open.reference_id = ${mopAlias}.id
                          AND ABS(COALESCE(ib_open.original_qty, 0) - COALESCE(${mopAlias}.liters_purchased, 0)) < 0.0001
                          AND DATE(ib_open.entry_date) = DATE(${mopAlias}.cd)
                      )
                      OR (
                          ib_open.reference_id = ${mopAlias}.pump_id
                          AND ABS(COALESCE(ib_open.original_qty, 0) - COALESCE(${mopAlias}.liters_purchased, 0)) < 0.0001
                          AND DATE(ib_open.entry_date) = DATE(${mopAlias}.cd)
                      )
                  )
            )
        )
    )`;
}

/** Normalize fuel type labels for tank reconciliation and inventory batch matching. */
function normalizeFuelStockTypeKey(fuelType) {
    const clean = String(fuelType || '').trim().toLowerCase();
    if (!clean) return '';
    if (clean.includes('mobile') || clean.includes('lube') || clean.includes('oil')) {
        return 'mobile_oil';
    }
    if (clean === 'diesel' || clean === 'hsd') {
        return 'diesel';
    }
    if (clean === 'petrol' || clean === 'pmg' || clean === 'ms' || clean === 'super') {
        return 'petrol';
    }
    return clean.replace(/[\s_-]+/g, '');
}

/**
 * Fetch total Mobile Oil liters purchased for a pump and date range using a clean,
 * schema-safe query isolated from retail_fuel_purchases and lube_products.
 * Checks both linked PURCHASE inventory_batches (ib.entry_date or mop.cd) and direct
 * mobile_oil_purchase rows by mop.cd while excluding OPENING_STOCK batches.
 */
async function fetchMobileOilPurchasesForDateRange(connection, pumpId, fromDate, toDate) {
    const fromDateStr = formatQueryDateStr(fromDate);
    const toDateStr = formatQueryDateStr(toDate);
    if (!pumpId || !fromDateStr || !toDateStr) {
        return 0;
    }

    const attempts = [
        {
            sql: `SELECT COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                  FROM mobile_oil_purchase mop
                  WHERE mop.pump_id = ?
                    AND (mop.active = 1 OR mop.active IS NULL)
                    AND ${sqlMobileOilPurchaseDateMatch('mop', true, true)}`,
            params: [pumpId, fromDateStr, toDateStr, fromDateStr, toDateStr]
        },
        {
            sql: `SELECT COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                  FROM mobile_oil_purchase mop
                  WHERE mop.pump_id = ?
                    AND (mop.active = 1 OR mop.active IS NULL)
                    AND ${sqlMobileOilPurchaseDateMatch('mop', true, false)}`,
            params: [pumpId, fromDateStr, toDateStr, fromDateStr, toDateStr]
        },
        {
            sql: `SELECT COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                  FROM mobile_oil_purchase mop
                  WHERE mop.pump_id = ?
                    AND (mop.active = 1 OR mop.active IS NULL)
                    AND DATE(mop.cd) BETWEEN ? AND ?`,
            params: [pumpId, fromDateStr, toDateStr]
        },
        {
            sql: `SELECT COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                  FROM mobile_oil_purchase mop
                  WHERE mop.pump_id = ?
                    AND DATE(mop.cd) BETWEEN ? AND ?`,
            params: [pumpId, fromDateStr, toDateStr]
        }
    ];

    for (const attempt of attempts) {
        try {
            const [rows] = await connection.execute(attempt.sql, attempt.params);
            return (rows && rows[0] && parseFloat(rows[0].total_purchased)) || 0;
        } catch (err) {
            if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') {
                throw err;
            }
        }
    }
    return 0;
}

/**
 * Fetch optional lube_products / fuel_types / mobile_oil_purchase / retail_fuel_purchases
 * metadata for batch classification without risking ER_BAD_FIELD_ERROR across tables.
 */
async function fetchBatchClassificationMetadata(connection, pumpId, referenceIds, nonMobileRefIds) {
    const lubeBrands = new Set();
    try {
        const [lpRows] = await connection.execute(`SELECT brand_name FROM lube_products`);
        for (const lp of (lpRows || [])) {
            const brand = String(lp.brand_name || '').trim().toLowerCase();
            if (brand) lubeBrands.add(brand);
        }
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }

    const nonMobileFuelTypes = new Set();
    try {
        const [ftyRows] = await connection.execute(`SELECT name FROM fuel_types`);
        for (const fty of (ftyRows || [])) {
            const name = String(fty.name || '').trim().toLowerCase();
            if (name && !name.includes('mobile') && !name.includes('oil') && !name.includes('lube')) {
                nonMobileFuelTypes.add(name);
            }
        }
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') throw err;
    }

    const mopStatusById = new Map();
    if (referenceIds.length > 0) {
        const placeholders = referenceIds.map(() => '?').join(', ');
        try {
            const [mopRows] = await connection.execute(
                `SELECT id, active FROM mobile_oil_purchase WHERE pump_id = ? AND id IN (${placeholders})`,
                [pumpId, ...referenceIds]
            );
            for (const m of (mopRows || [])) {
                mopStatusById.set(Number(m.id), { active: m.active });
            }
        } catch (err) {
            if (err.code === 'ER_BAD_FIELD_ERROR') {
                try {
                    const [mopRowsMin] = await connection.execute(
                        `SELECT id FROM mobile_oil_purchase WHERE pump_id = ? AND id IN (${placeholders})`,
                        [pumpId, ...referenceIds]
                    );
                    for (const m of (mopRowsMin || [])) {
                        mopStatusById.set(Number(m.id), { active: 1 });
                    }
                } catch (innerErr) {
                    if (innerErr.code !== 'ER_NO_SUCH_TABLE' && innerErr.code !== 'ER_BAD_FIELD_ERROR') throw innerErr;
                }
            } else if (err.code !== 'ER_NO_SUCH_TABLE') {
                throw err;
            }
        }
    }

    let rfpMetadataAvailable = false;
    const rfpById = new Map();
    if (nonMobileRefIds.length > 0) {
        const rfpPlaceholders = nonMobileRefIds.map(() => '?').join(', ');
        const rfpQueries = [
            `SELECT rfp.id AS rfp_id, rfp.Active AS rfp_active, DATE_FORMAT(rfp.entry_date, '%Y-%m-%d') AS rfp_entry_date, fty.name AS rfp_fuel_type
             FROM retail_fuel_purchases rfp
             LEFT JOIN fuel_types fty ON fty.id = rfp.fuel_type_id
             WHERE rfp.id IN (${rfpPlaceholders})`,
            `SELECT rfp.id AS rfp_id, rfp.Active AS rfp_active, DATE_FORMAT(rfp.purchase_date, '%Y-%m-%d') AS rfp_entry_date, fty.name AS rfp_fuel_type
             FROM retail_fuel_purchases rfp
             LEFT JOIN fuel_types fty ON fty.id = rfp.fuel_type_id
             WHERE rfp.id IN (${rfpPlaceholders})`,
            `SELECT rfp.id AS rfp_id, DATE_FORMAT(rfp.entry_date, '%Y-%m-%d') AS rfp_entry_date
             FROM retail_fuel_purchases rfp
             WHERE rfp.id IN (${rfpPlaceholders})`,
            `SELECT rfp.id AS rfp_id
             FROM retail_fuel_purchases rfp
             WHERE rfp.id IN (${rfpPlaceholders})`
        ];
        for (const rfpSql of rfpQueries) {
            try {
                const [rfpRows] = await connection.execute(rfpSql, nonMobileRefIds);
                rfpMetadataAvailable = true;
                for (const r of (rfpRows || [])) {
                    rfpById.set(Number(r.rfp_id), r);
                }
                break;
            } catch (err) {
                if (err.code === 'ER_NO_SUCH_TABLE') {
                    break;
                }
                if (err.code !== 'ER_BAD_FIELD_ERROR') {
                    throw err;
                }
            }
        }
    }

    return { lubeBrands, nonMobileFuelTypes, mopStatusById, rfpMetadataAvailable, rfpById };
}

/**
 * Fetch total purchased quantities from active PURCHASE inventory_batches
 * grouped by normalized fuel type key for a pump and date range.
 * - Isolates Mobile Oil purchases via fetchMobileOilPurchasesForDateRange so missing
 *   columns on retail_fuel_purchases / lube_products / mobile_oil_purchase never hide supply.
 * - Maps legacy lube brand names (e.g. 'AD Ax3 1' linked to mobile_oil_purchase / lube_products)
 *   to 'mobile_oil'.
 * - Excludes OPENING / orphan / soft-deleted / out-of-range fuel batches when retail_fuel_purchases
 *   metadata is available.
 */
async function fetchInventoryBatchPurchasesByFuelType(connection, pumpId, fromDate, toDate) {
    const totalsByFuelKey = new Map();
    const fromDateStr = formatQueryDateStr(fromDate);
    const toDateStr = formatQueryDateStr(toDate);
    if (!pumpId || !fromDateStr || !toDateStr) {
        return totalsByFuelKey;
    }

    const addTotal = (fuelKey, qty) => {
        if (!fuelKey || !(qty > 0)) return;
        totalsByFuelKey.set(fuelKey, (totalsByFuelKey.get(fuelKey) || 0) + qty);
    };

    const mobileOilDirectTotal = await fetchMobileOilPurchasesForDateRange(
        connection,
        pumpId,
        fromDateStr,
        toDateStr
    );

    let batchRows = [];
    const batchQueries = [
        `SELECT
            ib.id AS batch_id,
            LOWER(TRIM(COALESCE(ib.fuel_type, ''))) AS fuel_type_key,
            ib.original_qty,
            ib.reference_id,
            DATE_FORMAT(ib.entry_date, '%Y-%m-%d') AS ib_entry_date
         FROM inventory_batches ib
         WHERE ib.pump_id = ?
           AND (ib.Active = 1 OR ib.Active IS NULL)
           AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) = 'PURCHASE'
           AND DATE(ib.entry_date) BETWEEN ? AND ?`,
        `SELECT
            ib.id AS batch_id,
            LOWER(TRIM(COALESCE(ib.fuel_type, ''))) AS fuel_type_key,
            ib.original_qty,
            ib.reference_id
         FROM inventory_batches ib
         WHERE ib.pump_id = ?
           AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) = 'PURCHASE'
           AND DATE(ib.entry_date) BETWEEN ? AND ?`
    ];

    let batchQuerySucceeded = false;
    for (const sql of batchQueries) {
        try {
            const [rows] = await connection.execute(sql, [pumpId, fromDateStr, toDateStr]);
            batchRows = rows || [];
            batchQuerySucceeded = true;
            break;
        } catch (err) {
            if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') {
                throw err;
            }
        }
    }

    if (!batchQuerySucceeded || batchRows.length === 0) {
        if (mobileOilDirectTotal > 0) {
            addTotal('mobile_oil', mobileOilDirectTotal);
        }
        return totalsByFuelKey;
    }

    // Support legacy grouped mock rows ({ fuel_type_key, total_purchased })
    const hasGroupedMockRows = batchRows.some(
        (r) => r.total_purchased !== undefined && r.original_qty === undefined
    );
    if (hasGroupedMockRows) {
        for (const row of batchRows) {
            if (row.total_purchased !== undefined && row.original_qty === undefined) {
                const legacyKey = Number(row.is_mobile_oil_batch) === 1
                    ? 'mobile_oil'
                    : normalizeFuelStockTypeKey(row.fuel_type_key);
                addTotal(legacyKey, parseFloat(row.total_purchased) || 0);
            }
        }
        if (mobileOilDirectTotal > 0) {
            totalsByFuelKey.set(
                'mobile_oil',
                Math.max(totalsByFuelKey.get('mobile_oil') || 0, mobileOilDirectTotal)
            );
        }
        return totalsByFuelKey;
    }

    const referenceIds = Array.from(
        new Set(
            batchRows
                .map((r) => Number(r.reference_id))
                .filter((id) => Number.isFinite(id) && id > 0)
        )
    );
    const nonMobileRefIds = Array.from(
        new Set(
            batchRows
                .filter((r) => normalizeFuelStockTypeKey(r.fuel_type_key) !== 'mobile_oil')
                .map((r) => Number(r.reference_id))
                .filter((id) => Number.isFinite(id) && id > 0)
        )
    );

    const hasInlineMeta = batchRows.some((r) => 'rfp_id' in r || 'mop_id' in r || 'matches_lube_product' in r);
    const {
        lubeBrands,
        nonMobileFuelTypes,
        mopStatusById,
        rfpMetadataAvailable,
        rfpById
    } = hasInlineMeta
        ? {
            lubeBrands: new Set(),
            nonMobileFuelTypes: new Set(),
            mopStatusById: new Map(),
            rfpMetadataAvailable: false,
            rfpById: new Map()
        }
        : await fetchBatchClassificationMetadata(connection, pumpId, referenceIds, nonMobileRefIds);

    let batchMobileOilTotal = 0;
    let orphanBatchMobileOilTotal = 0;

    for (const row of batchRows) {
        const qty = parseFloat(row.original_qty) || 0;
        if (qty <= 0) continue;

        const rawKey = normalizeFuelStockTypeKey(row.fuel_type_key);
        if (!rawKey) continue;

        const lowerFuelName = String(row.fuel_type_key || '').trim().toLowerCase();
        const refId = Number(row.reference_id);
        const hasValidRefId = Number.isFinite(refId) && refId > 0;

        const isStandardFuel = STANDARD_FUEL_STOCK_KEYS.has(rawKey)
            || nonMobileFuelTypes.has(lowerFuelName)
            || Number(row.matches_non_mobile_fuel_type) === 1;

        const mopInfo = hasValidRefId ? mopStatusById.get(refId) : null;
        const hasMopRow = Boolean(mopInfo) || row.mop_id != null;
        const mopActiveVal = mopInfo ? mopInfo.active : row.mop_active;
        const isMopInactive = hasMopRow && mopActiveVal != null && Number(mopActiveVal) === 0;
        const isActiveMop = hasMopRow && !isMopInactive;
        const isLubeMatch = lubeBrands.has(lowerFuelName) || Number(row.matches_lube_product) === 1;

        if (rawKey === 'mobile_oil' || (!isStandardFuel && (isActiveMop || isLubeMatch))) {
            if (isMopInactive) continue;
            batchMobileOilTotal += qty;
            if (!hasMopRow) {
                orphanBatchMobileOilTotal += qty;
            }
            continue;
        }

        // Underground fuel batch: when retail_fuel_purchases metadata is available, reject
        // opening/orphan/soft-deleted/wrong-date/mismatched-fuel rows.
        if ('rfp_id' in row) {
            if (row.rfp_id == null) continue;
            if (row.rfp_active != null && Number(row.rfp_active) !== 1) continue;
            if (row.rfp_entry_date && (row.rfp_entry_date < fromDateStr || row.rfp_entry_date > toDateStr)) continue;
            if (row.rfp_fuel_type) {
                const rfpKey = normalizeFuelStockTypeKey(row.rfp_fuel_type);
                if (rfpKey && rfpKey !== rawKey) continue;
            }
        } else if (rfpMetadataAvailable) {
            const rfpMeta = hasValidRefId ? rfpById.get(refId) : null;
            if (!rfpMeta) continue;
            if (rfpMeta.rfp_active != null && Number(rfpMeta.rfp_active) !== 1) continue;
            if (rfpMeta.rfp_entry_date && (rfpMeta.rfp_entry_date < fromDateStr || rfpMeta.rfp_entry_date > toDateStr)) continue;
            if (rfpMeta.rfp_fuel_type) {
                const rfpKey = normalizeFuelStockTypeKey(rfpMeta.rfp_fuel_type);
                if (rfpKey && rfpKey !== rawKey) continue;
            }
        }

        addTotal(rawKey, qty);
    }

    const resolvedMobileOil = mobileOilDirectTotal > 0
        ? mobileOilDirectTotal + orphanBatchMobileOilTotal
        : batchMobileOilTotal;
    addTotal('mobile_oil', resolvedMobileOil);

    return totalsByFuelKey;
}

/**
 * Fetch retail fuel purchase quantities directly from retail_fuel_purchases for a pump
 * and date range (scoped via fuel_unload or matching PURCHASE inventory_batches).
 */
async function fetchRetailFuelPurchasesByFuelType(connection, pumpId, fromDate, toDate) {
    const totalsByFuelKey = new Map();
    const fromDateStr = formatQueryDateStr(fromDate);
    const toDateStr = formatQueryDateStr(toDate);
    try {
        const [rows] = await connection.execute(
            `SELECT
                LOWER(TRIM(COALESCE(fty.name, ''))) AS fuel_type_key,
                COALESCE(SUM(rfp.quantity_liters), 0) AS total_purchased
             FROM retail_fuel_purchases rfp
             LEFT JOIN fuel_types fty ON fty.id = rfp.fuel_type_id
             WHERE (rfp.Active = 1 OR rfp.Active IS NULL)
               AND DATE(rfp.entry_date) BETWEEN ? AND ?
               AND (
                   EXISTS (
                       SELECT 1
                       FROM fuel_unload fu
                       INNER JOIN fuel_tanks ft_u ON ft_u.id = fu.fuel_tank_id AND ft_u.Active = 1
                       WHERE fu.fuel_purchase_id = rfp.id
                         AND fu.Active = 1
                         AND ft_u.pump_id = ?
                         AND (fty.name IS NULL OR ${sqlFuelTypeMatch('ft_u.fuel_type', 'fty.name')})
                   )
                   OR (
                       NOT EXISTS (
                           SELECT 1
                           FROM fuel_unload fu_other
                           INNER JOIN fuel_tanks ft_other ON ft_other.id = fu_other.fuel_tank_id AND ft_other.Active = 1
                           WHERE fu_other.fuel_purchase_id = rfp.id
                             AND fu_other.Active = 1
                             AND ft_other.pump_id <> ?
                             AND (fty.name IS NULL OR ${sqlFuelTypeMatch('ft_other.fuel_type', 'fty.name')})
                       )
                       AND EXISTS (
                           SELECT 1
                           FROM inventory_batches ib
                           WHERE UPPER(TRIM(COALESCE(ib.reference_type, ''))) = 'PURCHASE'
                             AND ib.reference_id = rfp.id
                             AND ib.Active = 1
                             AND ib.pump_id = ?
                             AND (fty.name IS NULL OR ${sqlFuelTypeMatch('ib.fuel_type', 'fty.name')})
                       )
                   )
               )
             GROUP BY LOWER(TRIM(COALESCE(fty.name, '')))`,
            [fromDateStr, toDateStr, pumpId, pumpId, pumpId]
        );
        for (const row of (rows || [])) {
            const fuelKey = normalizeFuelStockTypeKey(row.fuel_type_key);
            if (!fuelKey || fuelKey === 'mobile_oil') continue;
            const qty = parseFloat(row.total_purchased) || 0;
            if (qty > 0) {
                totalsByFuelKey.set(fuelKey, (totalsByFuelKey.get(fuelKey) || 0) + qty);
            }
        }
        return totalsByFuelKey;
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
            return totalsByFuelKey;
        }
        throw err;
    }
}

/**
 * Compute Mobile Oil net stock (liters) for a pump from active mobile_oil_purchase
 * minus active mobile_oil_cash_sales, optionally bounded up to asOfDate (YYYY-MM-DD) so
 * post-date purchases/sales never leak into earlier dates. Returns null when no active
 * purchase rows exist on or before asOfDate so callers can fall back to fuel_tanks.current_level.
 */
async function fetchLiveMobileOilStockForPump(connection, pumpId, asOfDate = null) {
    const toDateStr = formatQueryDateStr(asOfDate);
    const hasToDate = /^\d{4}-\d{2}-\d{2}$/.test(toDateStr);
    try {
        let purchaseRows = [];
        if (hasToDate) {
            const buildBatchAwarePurchaseSql = (withFuelTypesExclusion) => `SELECT
                            mop.pump_id,
                            COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                          FROM mobile_oil_purchase mop
                          WHERE mop.pump_id = ?
                            AND (mop.active = 1 OR mop.active IS NULL)
                            AND (
                                EXISTS (
                                    SELECT 1
                                    FROM inventory_batches ib
                                    WHERE ib.pump_id = mop.pump_id
                                      AND ib.reference_id = mop.id
                                      AND (ib.Active = 1 OR ib.Active IS NULL)
                                      AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) = 'PURCHASE'
                                      AND ${sqlInventoryBatchIsMobileOil('ib', withFuelTypesExclusion, 'fty')}
                                      AND DATE(COALESCE(ib.entry_date, mop.cd)) <= ?
                                )
                                OR (
                                    DATE(mop.cd) <= ?
                                    AND NOT EXISTS (
                                        SELECT 1
                                        FROM inventory_batches ib_pur
                                        WHERE ib_pur.pump_id = mop.pump_id
                                          AND ib_pur.reference_id = mop.id
                                          AND (ib_pur.Active = 1 OR ib_pur.Active IS NULL)
                                          AND UPPER(TRIM(COALESCE(ib_pur.reference_type, ''))) = 'PURCHASE'
                                          AND ${sqlInventoryBatchIsMobileOil('ib_pur', withFuelTypesExclusion, 'fty2')}
                                    )
                                )
                            )
                          GROUP BY mop.pump_id`;

            const purchaseAttempts = [
                { sql: buildBatchAwarePurchaseSql(true), params: [pumpId, toDateStr, toDateStr] },
                { sql: buildBatchAwarePurchaseSql(false), params: [pumpId, toDateStr, toDateStr] },
                {
                    sql: `SELECT
                            mop.pump_id,
                            COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                          FROM mobile_oil_purchase mop
                          WHERE mop.pump_id = ?
                            AND (mop.active = 1 OR mop.active IS NULL)
                            AND DATE(mop.cd) <= ?
                          GROUP BY mop.pump_id`,
                    params: [pumpId, toDateStr]
                },
                {
                    sql: `SELECT
                            mop.pump_id,
                            COALESCE(SUM(mop.liters_purchased), 0) AS total_purchased
                          FROM mobile_oil_purchase mop
                          WHERE mop.pump_id = ?
                            AND DATE(mop.cd) <= ?
                          GROUP BY mop.pump_id`,
                    params: [pumpId, toDateStr]
                }
            ];
            for (const attempt of purchaseAttempts) {
                try {
                    const [rows] = await connection.execute(attempt.sql, attempt.params);
                    purchaseRows = rows || [];
                    break;
                } catch (attemptErr) {
                    if (attemptErr.code !== 'ER_NO_SUCH_TABLE' && attemptErr.code !== 'ER_BAD_FIELD_ERROR') {
                        throw attemptErr;
                    }
                }
            }
        } else {
            const [rows] = await connection.execute(
                `SELECT
                    pump_id,
                    COALESCE(SUM(liters_purchased), 0) AS total_purchased
                 FROM mobile_oil_purchase
                 WHERE pump_id = ?
                   AND (active = 1 OR active IS NULL)
                 GROUP BY pump_id`,
                [pumpId]
            );
            purchaseRows = rows || [];
        }

        if (!purchaseRows || purchaseRows.length === 0) {
            return null;
        }
        const totalPurchased = parseFloat(purchaseRows[0].total_purchased) || 0;

        let totalSold = 0;
        try {
            if (hasToDate) {
                const saleAttempts = [
                    {
                        sql: `SELECT
                                COALESCE(SUM(mo.liters_sold), 0) AS total_sold
                              FROM mobile_oil_cash_sales mo
                              INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND dse.Active = 1
                              WHERE dse.pump_id = ?
                                AND (mo.Active = 1 OR mo.Active IS NULL)
                                AND DATE(dse.entry_date) <= ?`,
                        params: [pumpId, toDateStr]
                    },
                    {
                        sql: `SELECT
                                COALESCE(SUM(mo.liters_sold), 0) AS total_sold
                              FROM mobile_oil_cash_sales mo
                              INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND dse.Active = 1
                              WHERE dse.pump_id = ?
                                AND DATE(dse.entry_date) <= ?`,
                        params: [pumpId, toDateStr]
                    },
                    {
                        sql: `SELECT
                                COALESCE(SUM(liters_sold), 0) AS total_sold
                              FROM mobile_oil_cash_sales
                              WHERE pump_id = ?
                                AND (Active = 1 OR Active IS NULL)
                                AND DATE(cd) <= ?`,
                        params: [pumpId, toDateStr]
                    },
                    {
                        sql: `SELECT
                                COALESCE(SUM(liters_sold), 0) AS total_sold
                              FROM mobile_oil_cash_sales
                              WHERE pump_id = ?
                                AND DATE(cd) <= ?`,
                        params: [pumpId, toDateStr]
                    }
                ];
                for (const attempt of saleAttempts) {
                    try {
                        const [saleRows] = await connection.execute(attempt.sql, attempt.params);
                        totalSold = (saleRows && saleRows[0] && parseFloat(saleRows[0].total_sold)) || 0;
                        break;
                    } catch (saleErr) {
                        if (saleErr.code !== 'ER_NO_SUCH_TABLE' && saleErr.code !== 'ER_BAD_FIELD_ERROR') {
                            throw saleErr;
                        }
                    }
                }
            } else {
                const [saleRows] = await connection.execute(
                    `SELECT
                        COALESCE(SUM(liters_sold), 0) AS total_sold
                     FROM mobile_oil_cash_sales
                     WHERE pump_id = ?
                       AND (Active = 1 OR Active IS NULL)`,
                    [pumpId]
                );
                totalSold = (saleRows && saleRows[0] && parseFloat(saleRows[0].total_sold)) || 0;
            }
        } catch (saleErr) {
            if (saleErr.code !== 'ER_NO_SUCH_TABLE' && saleErr.code !== 'ER_BAD_FIELD_ERROR') {
                throw saleErr;
            }
        }

        return Math.max(0, Number((totalPurchased - totalSold).toFixed(4)));
    } catch (err) {
        if (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR') {
            return null;
        }
        throw err;
    }
}

/**
 * Fetch active Mobile Oil / Lube OPENING_STOCK and PURCHASE totals from inventory_batches
 * for a pump so reconcileFuelStockRows can attribute an active PURCHASE batch already
 * included in all-time liveMobileOilStock when date-scoped supply returned 0.
 */
async function fetchMobileOilInventoryBatchSummary(connection, pumpId, fromDate = null, toDate = null) {
    const empty = {
        openingStockTotal: 0,
        purchaseTotal: 0,
        scopedPurchaseTotal: null
    };
    if (!pumpId) {
        return empty;
    }

    const fromDateStr = formatQueryDateStr(fromDate);
    const toDateStr = formatQueryDateStr(toDate);
    const queries = [
        {
            sql: `SELECT
                    ib.id AS batch_id,
                    LOWER(TRIM(COALESCE(ib.fuel_type, ''))) AS fuel_type_key,
                    UPPER(TRIM(COALESCE(ib.reference_type, ''))) AS reference_type,
                    ib.reference_id,
                    ib.original_qty,
                    DATE_FORMAT(ib.entry_date, '%Y-%m-%d') AS ib_entry_date
                  FROM inventory_batches ib
                  WHERE ib.pump_id = ?
                    AND (ib.Active = 1 OR ib.Active IS NULL)
                    AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) IN ('OPENING_STOCK', 'PURCHASE')
                    AND ${sqlInventoryBatchIsMobileOil('ib', true, 'fty')}`,
            params: [pumpId]
        },
        {
            sql: `SELECT
                    ib.id AS batch_id,
                    LOWER(TRIM(COALESCE(ib.fuel_type, ''))) AS fuel_type_key,
                    UPPER(TRIM(COALESCE(ib.reference_type, ''))) AS reference_type,
                    ib.reference_id,
                    ib.original_qty,
                    DATE_FORMAT(ib.entry_date, '%Y-%m-%d') AS ib_entry_date
                  FROM inventory_batches ib
                  WHERE ib.pump_id = ?
                    AND (ib.Active = 1 OR ib.Active IS NULL)
                    AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) IN ('OPENING_STOCK', 'PURCHASE')
                    AND ${sqlInventoryBatchIsMobileOil('ib', false, 'fty')}`,
            params: [pumpId]
        },
        {
            sql: `SELECT
                    ib.id AS batch_id,
                    LOWER(TRIM(COALESCE(ib.fuel_type, ''))) AS fuel_type_key,
                    UPPER(TRIM(COALESCE(ib.reference_type, ''))) AS reference_type,
                    ib.reference_id,
                    ib.original_qty
                  FROM inventory_batches ib
                  WHERE ib.pump_id = ?
                    AND UPPER(TRIM(COALESCE(ib.reference_type, ''))) IN ('OPENING_STOCK', 'PURCHASE')
                    AND ${sqlInventoryBatchIsMobileOil('ib', false, 'fty')}`,
            params: [pumpId]
        }
    ];

    let rows = [];
    let succeeded = false;
    for (const q of queries) {
        try {
            const [resRows] = await connection.execute(q.sql, q.params);
            rows = resRows || [];
            succeeded = true;
            break;
        } catch (err) {
            if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') {
                throw err;
            }
        }
    }

    if (!succeeded || rows.length === 0) {
        return empty;
    }

    const aggRow = rows.find(
        (r) => r.opening_stock_total !== undefined || r.purchase_total !== undefined
    );
    if (aggRow) {
        return {
            openingStockTotal: parseFloat(aggRow.opening_stock_total) || 0,
            purchaseTotal: parseFloat(aggRow.purchase_total) || 0,
            scopedPurchaseTotal: aggRow.scoped_purchase_total !== undefined && aggRow.scoped_purchase_total !== null
                ? (parseFloat(aggRow.scoped_purchase_total) || 0)
                : null
        };
    }

    const purchaseRefIds = Array.from(
        new Set(
            rows
                .filter((r) => String(r.reference_type || '').trim().toUpperCase() === 'PURCHASE')
                .map((r) => Number(r.reference_id))
                .filter((id) => Number.isFinite(id) && id > 0)
        )
    );
    const mopActiveById = new Map();
    if (purchaseRefIds.length > 0) {
        const placeholders = purchaseRefIds.map(() => '?').join(', ');
        try {
            const [mopRows] = await connection.execute(
                `SELECT id, active FROM mobile_oil_purchase WHERE pump_id = ? AND id IN (${placeholders})`,
                [pumpId, ...purchaseRefIds]
            );
            for (const m of (mopRows || [])) {
                mopActiveById.set(Number(m.id), m.active);
            }
        } catch (err) {
            if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') {
                throw err;
            }
        }
    }

    let openingStockTotal = 0;
    let purchaseTotal = 0;
    let scopedPurchaseSum = 0;
    let hasAllPurchaseDates = Boolean(fromDateStr);

    for (const row of rows) {
        if ((row.Active != null && Number(row.Active) === 0) || (row.active != null && Number(row.active) === 0)) {
            continue;
        }
        const rawKey = normalizeFuelStockTypeKey(row.fuel_type_key !== undefined ? row.fuel_type_key : row.fuel_type);
        if (!rawKey || STANDARD_FUEL_STOCK_KEYS.has(rawKey)) {
            continue;
        }
        const qty = parseFloat(row.original_qty) || 0;
        if (qty <= 0) {
            continue;
        }

        const refType = String(row.reference_type || '').trim().toUpperCase();
        if (refType === 'OPENING_STOCK') {
            openingStockTotal += qty;
        } else if (refType === 'PURCHASE') {
            const refId = Number(row.reference_id);
            if (Number.isFinite(refId) && refId > 0 && mopActiveById.has(refId)) {
                const mopActive = mopActiveById.get(refId);
                if (mopActive != null && Number(mopActive) === 0) {
                    continue;
                }
            }
            purchaseTotal += qty;
            const rawDate = row.ib_entry_date !== undefined ? row.ib_entry_date : row.entry_date;
            const entryDateStr = rawDate instanceof Date && !Number.isNaN(rawDate.getTime())
                ? getLocalDateStr(rawDate)
                : (rawDate ? String(rawDate).slice(0, 10) : '');
            if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDateStr)) {
                hasAllPurchaseDates = false;
            } else if (fromDateStr && entryDateStr >= fromDateStr && (!toDateStr || entryDateStr <= toDateStr)) {
                scopedPurchaseSum += qty;
            }
        }
    }

    return {
        openingStockTotal: Math.round(openingStockTotal * 10000) / 10000,
        purchaseTotal: Math.round(purchaseTotal * 10000) / 10000,
        scopedPurchaseTotal: hasAllPurchaseDates ? Math.round(scopedPurchaseSum * 10000) / 10000 : null
    };
}

/**
 * Fetch tank stock rows for a pump and date range, keeping sold_liters and supply_purchased
 * populated even when optional tables (inventory_batches, retail_fuel_purchases, fuel_types)
 * are missing in legacy schemas.
 */
async function fetchFuelStockRows(connection, pumpId, dateFrom, dateTo) {
    const primarySql = `SELECT DISTINCT
                    ft.id AS tank_id,
                    ft.tank_number,
                    ft.fuel_type,
                    ft.current_level,
                    ft.capacity,
                    ft.low_alert_level,
                    COALESCE((SELECT dti.opening_level
                        FROM daily_tank_inventory dti
                        INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id AND dse.Active = 1
                        WHERE dti.Active = 1 AND dti.tank_id = ft.id
                        AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        ORDER BY dse.entry_date ASC, dti.id ASC LIMIT 1), 0) AS old_stock,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mop.liters_purchased)
                                FROM mobile_oil_purchase mop
                                WHERE (mop.active = 1 OR mop.active IS NULL)
                                AND mop.pump_id = ft.pump_id
                                AND ${sqlMobileOilPurchaseDateMatch('mop', true, true)}), 0)
                        ELSE COALESCE((SELECT SUM(fu.liters_unloaded)
                                FROM fuel_unload fu
                                LEFT JOIN retail_fuel_purchases rfp
                                    ON rfp.id = fu.fuel_purchase_id
                                LEFT JOIN fuel_types fty
                                    ON fty.id = rfp.fuel_type_id
                                LEFT JOIN fuel_purchased fp
                                    ON fp.id = fu.fuel_purchase_id
                                   AND fp.Active = 1
                                   AND ${sqlFuelTypeMatch('fp.fuel_type', 'ft.fuel_type')}
                                WHERE fu.Active = 1
                                AND fu.fuel_tank_id = ft.id
                                AND (
                                    (
                                        rfp.id IS NOT NULL
                                        AND (rfp.Active = 1 OR rfp.Active IS NULL)
                                        AND ${sqlFuelTypeMatch('fty.name', 'ft.fuel_type')}
                                        AND DATE(rfp.entry_date) BETWEEN ? AND ?
                                    )
                                    OR (
                                        fp.id IS NOT NULL
                                        AND DATE(fu.CD) BETWEEN ? AND ?
                                        AND NOT (
                                            rfp.id IS NOT NULL
                                            AND (rfp.Active = 1 OR rfp.Active IS NULL)
                                            AND ${sqlFuelTypeMatch('fty.name', 'ft.fuel_type')}
                                        )
                                    )
                                )), 0)
                    END AS supply_purchased,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN 0
                        ELSE COALESCE((SELECT SUM(fu.liters_unloaded)
                                FROM fuel_unload fu
                                INNER JOIN fuel_purchased fp
                                    ON fp.id = fu.fuel_purchase_id
                                   AND fp.Active = 1
                                   AND ${sqlFuelTypeMatch('fp.fuel_type', 'ft.fuel_type')}
                                LEFT JOIN retail_fuel_purchases rfp
                                    ON rfp.id = fu.fuel_purchase_id
                                LEFT JOIN fuel_types fty
                                    ON fty.id = rfp.fuel_type_id
                                WHERE fu.Active = 1
                                AND fu.fuel_tank_id = ft.id
                                AND DATE(fu.CD) BETWEEN ? AND ?
                                AND NOT (
                                    rfp.id IS NOT NULL
                                    AND (rfp.Active = 1 OR rfp.Active IS NULL)
                                    AND ${sqlFuelTypeMatch('fty.name', 'ft.fuel_type')}
                                )), 0)
                    END AS trip_supply_purchased,
                    COALESCE((SELECT SUM(dti.received_quantity)
                        FROM daily_tank_inventory dti
                        INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id AND dse.Active = 1
                        WHERE dti.Active = 1 AND dti.tank_id = ft.id
                        AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0) AS dti_received,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mo.liters_sold)
                                FROM mobile_oil_cash_sales mo
                                INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND dse.Active = 1
                                WHERE (mo.Active = 1 OR mo.Active IS NULL)
                                AND dse.pump_id = ft.pump_id
                                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0)
                        ELSE COALESCE((SELECT SUM(nr.total_sold)
                                FROM nozzle_readings nr
                                INNER JOIN nozzles n ON n.id = nr.nozzle_id
                                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND dse.Active = 1
                                WHERE nr.Active = 1 AND n.tank_id = ft.id
                                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0)
                    END AS sold_liters,
                    COALESCE((SELECT SUM(tr.liters_returned)
                        FROM tank_returns tr
                        INNER JOIN daily_sales_entries dse ON dse.id = tr.daily_entry_id AND dse.Active = 1
                        WHERE tr.Active = 1 AND tr.fuel_tank_id = ft.id
                        AND dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0) AS returned_liters,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mop.liters_purchased)
                                FROM mobile_oil_purchase mop
                                WHERE (mop.active = 1 OR mop.active IS NULL)
                                AND mop.pump_id = ft.pump_id
                                AND ${sqlMobileOilPurchaseAfterDate('mop', true, true)}), 0)
                        ELSE COALESCE((SELECT SUM(fu.liters_unloaded)
                                FROM fuel_unload fu
                                LEFT JOIN retail_fuel_purchases rfp
                                    ON rfp.id = fu.fuel_purchase_id
                                LEFT JOIN fuel_types fty
                                    ON fty.id = rfp.fuel_type_id
                                LEFT JOIN fuel_purchased fp
                                    ON fp.id = fu.fuel_purchase_id
                                   AND fp.Active = 1
                                   AND ${sqlFuelTypeMatch('fp.fuel_type', 'ft.fuel_type')}
                                WHERE fu.Active = 1
                                AND fu.fuel_tank_id = ft.id
                                AND (
                                    (
                                        rfp.id IS NOT NULL
                                        AND (rfp.Active = 1 OR rfp.Active IS NULL)
                                        AND ${sqlFuelTypeMatch('fty.name', 'ft.fuel_type')}
                                        AND DATE(rfp.entry_date) > ?
                                    )
                                    OR (
                                        fp.id IS NOT NULL
                                        AND DATE(fu.CD) > ?
                                        AND NOT (
                                            rfp.id IS NOT NULL
                                            AND (rfp.Active = 1 OR rfp.Active IS NULL)
                                            AND ${sqlFuelTypeMatch('fty.name', 'ft.fuel_type')}
                                        )
                                    )
                                )), 0)
                    END AS post_supply_purchased,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mo.liters_sold)
                                FROM mobile_oil_cash_sales mo
                                INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND dse.Active = 1
                                WHERE (mo.Active = 1 OR mo.Active IS NULL)
                                AND dse.pump_id = ft.pump_id
                                AND dse.entry_date >= DATE_ADD(?, INTERVAL 1 DAY)), 0)
                        ELSE COALESCE((SELECT SUM(nr.total_sold)
                                FROM nozzle_readings nr
                                INNER JOIN nozzles n ON n.id = nr.nozzle_id
                                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND dse.Active = 1
                                WHERE nr.Active = 1 AND n.tank_id = ft.id
                                AND dse.entry_date >= DATE_ADD(?, INTERVAL 1 DAY)), 0)
                    END AS post_sold_liters,
                    COALESCE((SELECT SUM(tr.liters_returned)
                        FROM tank_returns tr
                        INNER JOIN daily_sales_entries dse ON dse.id = tr.daily_entry_id AND dse.Active = 1
                        WHERE tr.Active = 1 AND tr.fuel_tank_id = ft.id
                        AND dse.pump_id = ? AND dse.entry_date >= DATE_ADD(?, INTERVAL 1 DAY)), 0) AS post_returned_liters,
                    COALESCE((SELECT pdr.volume_liters
                        FROM physical_dip_readings pdr
                        WHERE pdr.Active = 1 AND pdr.tank_id = ft.id
                        AND DATE(COALESCE(pdr.reading_time, pdr.CD)) BETWEEN ? AND ?
                        ORDER BY COALESCE(pdr.reading_time, pdr.CD) DESC, pdr.id DESC LIMIT 1), 0) AS dip_stock,
                    COALESCE((SELECT fta.adjustment_value
                        FROM fuel_tank_adjustments fta
                        WHERE fta.tank_id = ft.id AND fta.Active = 1
                        ORDER BY fta.CD DESC LIMIT 1), 0) AS last_adjustment
                FROM fuel_tanks ft
                LEFT JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                WHERE ft.pump_id = ? AND ft.Active = 1
                ORDER BY ft.fuel_type, ft.tank_number, ft.id`;

    const primaryParams = [
        dateFrom, dateTo,
        dateFrom, dateTo, dateFrom, dateTo,
        dateFrom, dateTo, dateFrom, dateTo,
        dateFrom, dateTo,
        dateFrom, dateTo,
        dateFrom, dateTo, dateFrom, dateTo,
        pumpId, dateFrom, dateTo,
        dateTo, dateTo, dateTo, dateTo,
        dateTo, dateTo,
        pumpId, dateTo,
        dateFrom, dateTo,
        pumpId
    ];

    try {
        return await connection.execute(primarySql, primaryParams);
    } catch (err) {
        if (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR') {
            throw err;
        }
        const fallbackSql = `SELECT DISTINCT
                    ft.id AS tank_id,
                    ft.tank_number,
                    ft.fuel_type,
                    ft.current_level,
                    ft.capacity,
                    ft.low_alert_level,
                    COALESCE((SELECT dti.opening_level
                        FROM daily_tank_inventory dti
                        INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id AND dse.Active = 1
                        WHERE dti.Active = 1 AND dti.tank_id = ft.id
                        AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                        ORDER BY dse.entry_date ASC, dti.id ASC LIMIT 1), 0) AS old_stock,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mop.liters_purchased)
                                FROM mobile_oil_purchase mop
                                WHERE (mop.active = 1 OR mop.active IS NULL)
                                AND mop.pump_id = ft.pump_id
                                AND DATE(mop.cd) BETWEEN ? AND ?), 0)
                        ELSE COALESCE((SELECT SUM(fu.liters_unloaded)
                                FROM fuel_unload fu
                                WHERE fu.Active = 1
                                AND fu.fuel_tank_id = ft.id
                                AND DATE(fu.CD) BETWEEN ? AND ?), 0)
                    END AS supply_purchased,
                    0 AS trip_supply_purchased,
                    COALESCE((SELECT SUM(dti.received_quantity)
                        FROM daily_tank_inventory dti
                        INNER JOIN daily_sales_entries dse ON dse.id = dti.daily_entry_id AND dse.Active = 1
                        WHERE dti.Active = 1 AND dti.tank_id = ft.id
                        AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0) AS dti_received,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mo.liters_sold)
                                FROM mobile_oil_cash_sales mo
                                INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND dse.Active = 1
                                WHERE (mo.Active = 1 OR mo.Active IS NULL)
                                AND dse.pump_id = ft.pump_id
                                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0)
                        ELSE COALESCE((SELECT SUM(nr.total_sold)
                                FROM nozzle_readings nr
                                INNER JOIN nozzles n ON n.id = nr.nozzle_id
                                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND dse.Active = 1
                                WHERE nr.Active = 1 AND n.tank_id = ft.id
                                AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0)
                    END AS sold_liters,
                    COALESCE((SELECT SUM(tr.liters_returned)
                        FROM tank_returns tr
                        INNER JOIN daily_sales_entries dse ON dse.id = tr.daily_entry_id AND dse.Active = 1
                        WHERE tr.Active = 1 AND tr.fuel_tank_id = ft.id
                        AND dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)), 0) AS returned_liters,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mop.liters_purchased)
                                FROM mobile_oil_purchase mop
                                WHERE (mop.active = 1 OR mop.active IS NULL)
                                AND mop.pump_id = ft.pump_id
                                AND DATE(mop.cd) > ?), 0)
                        ELSE COALESCE((SELECT SUM(fu.liters_unloaded)
                                FROM fuel_unload fu
                                WHERE fu.Active = 1
                                AND fu.fuel_tank_id = ft.id
                                AND DATE(fu.CD) > ?), 0)
                    END AS post_supply_purchased,
                    CASE
                        WHEN LOWER(COALESCE(ft.fuel_type, '')) LIKE '%mobile%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%oil%'
                            OR LOWER(COALESCE(ft.fuel_type, '')) LIKE '%lube%'
                        THEN COALESCE((SELECT SUM(mo.liters_sold)
                                FROM mobile_oil_cash_sales mo
                                INNER JOIN daily_sales_entries dse ON dse.id = mo.daily_entry_id AND dse.Active = 1
                                WHERE (mo.Active = 1 OR mo.Active IS NULL)
                                AND dse.pump_id = ft.pump_id
                                AND dse.entry_date >= DATE_ADD(?, INTERVAL 1 DAY)), 0)
                        ELSE COALESCE((SELECT SUM(nr.total_sold)
                                FROM nozzle_readings nr
                                INNER JOIN nozzles n ON n.id = nr.nozzle_id
                                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id AND dse.Active = 1
                                WHERE nr.Active = 1 AND n.tank_id = ft.id
                                AND dse.entry_date >= DATE_ADD(?, INTERVAL 1 DAY)), 0)
                    END AS post_sold_liters,
                    COALESCE((SELECT SUM(tr.liters_returned)
                        FROM tank_returns tr
                        INNER JOIN daily_sales_entries dse ON dse.id = tr.daily_entry_id AND dse.Active = 1
                        WHERE tr.Active = 1 AND tr.fuel_tank_id = ft.id
                        AND dse.pump_id = ? AND dse.entry_date >= DATE_ADD(?, INTERVAL 1 DAY)), 0) AS post_returned_liters,
                    COALESCE((SELECT pdr.volume_liters
                        FROM physical_dip_readings pdr
                        WHERE pdr.Active = 1 AND pdr.tank_id = ft.id
                        AND DATE(COALESCE(pdr.reading_time, pdr.CD)) BETWEEN ? AND ?
                        ORDER BY COALESCE(pdr.reading_time, pdr.CD) DESC, pdr.id DESC LIMIT 1), 0) AS dip_stock,
                    COALESCE((SELECT fta.adjustment_value
                        FROM fuel_tank_adjustments fta
                        WHERE fta.tank_id = ft.id AND fta.Active = 1
                        ORDER BY fta.CD DESC LIMIT 1), 0) AS last_adjustment
                FROM fuel_tanks ft
                LEFT JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                WHERE ft.pump_id = ? AND ft.Active = 1
                ORDER BY ft.fuel_type, ft.tank_number, ft.id`;

        const fallbackParams = [
            dateFrom, dateTo,
            dateFrom, dateTo, dateFrom, dateTo,
            dateFrom, dateTo,
            dateFrom, dateTo, dateFrom, dateTo,
            pumpId, dateFrom, dateTo,
            dateTo, dateTo,
            dateTo, dateTo,
            pumpId, dateTo,
            dateFrom, dateTo,
            pumpId
        ];
        return await connection.execute(fallbackSql, fallbackParams);
    }
}

/**
 * Reconcile tank stock rows using live Mobile Oil net stock, retail_fuel_purchases,
 * inventory_batches PURCHASE fallbacks (when fuel_unload or mobile_oil_purchase by cd
 * is absent/timestamp-shifted), daily_tank_inventory.received_quantity fallback,
 * and consistent old_stock derivation (old + supply - sold + returned = current).
 */
function reconcileFuelStockRows(
    rawRows,
    inventoryBatchPurchasesByFuelKey = new Map(),
    liveMobileOilStock = null,
    retailFuelPurchasesByFuelKey = new Map(),
    mobileOilPurchasesSupply = null,
    mobileOilBatchSummary = null
) {
    const rows = Array.isArray(rawRows) ? rawRows : [];
    const batchMap = inventoryBatchPurchasesByFuelKey instanceof Map ? inventoryBatchPurchasesByFuelKey : new Map();
    const retailMap = retailFuelPurchasesByFuelKey instanceof Map ? retailFuelPurchasesByFuelKey : new Map();

    // Precompute per-fuel-type fuel_unload totals and preferred target tank index so
    // retail/batch fallbacks are never double-counted across multiple tanks.
    const fuelUnloadTotalByKey = new Map();
    const tripSupplyTotalByKey = new Map();
    const firstFuelTankIdxByKey = new Map();
    const activeFuelTankIdxByKey = new Map();

    rows.forEach((row, idx) => {
        const fuelKey = normalizeFuelStockTypeKey(row.fuel_type);
        if (!fuelKey || fuelKey === 'mobile_oil') return;

        const fuSupply = parseFloat(row.supply_purchased) || 0;
        const tripSupply = parseFloat(row.trip_supply_purchased) || 0;
        fuelUnloadTotalByKey.set(fuelKey, (fuelUnloadTotalByKey.get(fuelKey) || 0) + fuSupply);
        tripSupplyTotalByKey.set(fuelKey, (tripSupplyTotalByKey.get(fuelKey) || 0) + tripSupply);

        if (!firstFuelTankIdxByKey.has(fuelKey)) {
            firstFuelTankIdxByKey.set(fuelKey, idx);
        }
        const hasActivity = (parseFloat(row.sold_liters) || 0) > 0 || (parseFloat(row.current_level) || 0) > 0;
        if (hasActivity && !activeFuelTankIdxByKey.has(fuelKey)) {
            activeFuelTankIdxByKey.set(fuelKey, idx);
        }
    });

    return rows.map((row, idx) => {
        const fuelKey = normalizeFuelStockTypeKey(row.fuel_type);
        const isMobileOil = fuelKey === 'mobile_oil';

        const baseCurrentLevel = parseFloat(row.current_level) || 0;
        const postSupply = parseFloat(row.post_supply_purchased) || 0;
        const postSold = parseFloat(row.post_sold_liters) || 0;
        const postReturned = parseFloat(row.post_returned_liters) || 0;
        const dateScopedTankCurrent = Math.max(
            0,
            Math.round((baseCurrentLevel - postSupply + postSold - postReturned) * 10000) / 10000
        );
        const hasLiveMobileOilStock = isMobileOil && liveMobileOilStock !== null && Number.isFinite(liveMobileOilStock);
        const newStock = hasLiveMobileOilStock
            ? liveMobileOilStock
            : dateScopedTankCurrent;

        const soldLiters = parseFloat(row.sold_liters) || 0;
        const returnedLiters = parseFloat(row.returned_liters) || 0;
        const dtiReceived = parseFloat(row.dti_received) || 0;
        let supplyPurchased = parseFloat(row.supply_purchased) || 0;
        if (isMobileOil) {
            const mopSupply = mobileOilPurchasesSupply !== null && Number.isFinite(mobileOilPurchasesSupply)
                ? mobileOilPurchasesSupply
                : 0;
            const ibSupply = batchMap.get('mobile_oil') || 0;
            const authoritativeMobileOilSupply = Math.max(mopSupply, ibSupply);
            if (authoritativeMobileOilSupply > 0) {
                supplyPurchased = authoritativeMobileOilSupply;
            } else if (supplyPurchased === 0 && dtiReceived > 0) {
                supplyPurchased = dtiReceived;
            }

            if (
                supplyPurchased === 0 &&
                hasLiveMobileOilStock &&
                mobileOilBatchSummary &&
                Number.isFinite(mobileOilBatchSummary.scopedPurchaseTotal)
            ) {
                const openingStockTotal = parseFloat(mobileOilBatchSummary.openingStockTotal) || 0;
                const activePurchasePool = mobileOilBatchSummary.scopedPurchaseTotal;
                const impliedAvailableBeforeSupply = newStock + soldLiters - returnedLiters;
                const excessOverOpening = Math.round((impliedAvailableBeforeSupply - openingStockTotal) * 10000) / 10000;

                if (activePurchasePool > 0 && excessOverOpening > 0.0001) {
                    supplyPurchased = Math.round(Math.min(excessOverOpening, activePurchasePool) * 10000) / 10000;
                }
            }
        } else if (fuelKey) {
            const fuTotal = fuelUnloadTotalByKey.get(fuelKey) || 0;
            const tripTotal = tripSupplyTotalByKey.get(fuelKey) || 0;
            const rowTripSupply = parseFloat(row.trip_supply_purchased) || 0;
            const rfpSupply = retailMap.get(fuelKey) || 0;
            const ibSupply = batchMap.get(fuelKey) || 0;
            const targetIdx = activeFuelTankIdxByKey.has(fuelKey)
                ? activeFuelTankIdxByKey.get(fuelKey)
                : firstFuelTankIdxByKey.get(fuelKey);

            if (rfpSupply > 0 && fuTotal === 0) {
                if (idx === targetIdx) {
                    supplyPurchased = rfpSupply;
                }
            } else if (rfpSupply > 0 && fuTotal > rfpSupply + tripTotal + 0.01) {
                supplyPurchased = idx === targetIdx ? (rfpSupply + rowTripSupply) : rowTripSupply;
            } else if (supplyPurchased === 0 && fuTotal === 0 && ibSupply > 0) {
                if (idx === targetIdx) {
                    supplyPurchased = ibSupply;
                }
            }

            if (supplyPurchased === 0 && dtiReceived > 0) {
                supplyPurchased = dtiReceived;
            }
        }

        let oldStock = parseFloat(row.old_stock) || 0;
        const expectedCurrent = oldStock + supplyPurchased - soldLiters + returnedLiters;
        if (oldStock === 0 || Math.abs(expectedCurrent - newStock) > 0.01) {
            oldStock = Math.max(
                0,
                Math.round((newStock - supplyPurchased + soldLiters - returnedLiters) * 10000) / 10000
            );
        }

        const dipStock = parseFloat(row.dip_stock) || 0;
        const lowAlertLevel = parseFloat(row.low_alert_level) || 0;
        return {
            tank_id: row.tank_id,
            tank_number: row.tank_number,
            fuel_type: row.fuel_type || 'N/A',
            old_stock: oldStock,
            supply_purchased: supplyPurchased,
            sold_liters: soldLiters,
            returned_liters: returnedLiters,
            new_stock: newStock,
            dip_stock: dipStock,
            variance: Math.round((dipStock - newStock) * 100) / 100,
            current_level: newStock,
            capacity: parseFloat(row.capacity) || 0,
            is_low_level: newStock <= lowAlertLevel,
            alert_status: newStock <= lowAlertLevel ? 'Low Level Alert' : 'Normal',
            last_adjustment: parseFloat(row.last_adjustment) || 0
        };
    });
}


exports.getPumpDashboardData = async (req, res) => {
    const connection = db;
    try {
        const pumpId = req.query.pump_id;
        const minimal = req.query.minimal === '1' || req.query.minimal === 'true';
        const period = (req.query.period || 'daily').toLowerCase();
        const requestedEntryDate = String(req.query.entry_date || '').trim();
        const hasExplicitDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedEntryDate);

        if (!pumpId) {
            return res.status(400).json({ message: 'pump_id is required' });
        }

        const today = getLocalDateStr();
        const targetDate = hasExplicitDate ? requestedEntryDate : today;
        const { dateFrom, dateTo } = getDateRangeForPeriod(period, targetDate);

        // Get selected date entry first (sargable index-friendly range) and latest active entry date
        const [[todayEntry], [latestEntryRows]] = await Promise.all([
            connection.execute(
                `SELECT id, entry_date FROM daily_sales_entries
                 WHERE pump_id = ? AND entry_date >= CONCAT(?, ' 00:00:00') AND entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND Active = 1
                 LIMIT 1`,
                [pumpId, targetDate, targetDate]
            ),
            connection.execute(
                `SELECT DATE_FORMAT(MAX(DATE(entry_date)), '%Y-%m-%d') AS latest_entry_date
                 FROM daily_sales_entries
                 WHERE pump_id = ? AND (Active = 1 OR Active IS NULL)`,
                [pumpId]
            )
        ]);

        let todayEntryId = todayEntry && todayEntry[0] ? todayEntry[0].id : null;
        let entryDateUsed = targetDate;
        const latestEntryDate = latestEntryRows && latestEntryRows[0] && latestEntryRows[0].latest_entry_date
            ? latestEntryRows[0].latest_entry_date
            : null;

        // Minimal mode: only Today's Sales + Cash Sales (2 cards) - 3 queries in parallel
        if (minimal) {
            const [salesAndLitersResult, creditSalesResult, mobileOilResult, unloadNotificationsResult] = await Promise.all([
                todayEntryId ? connection.execute(
                    `SELECT 
                        SUM(nr.sales_amount) as total_sales,
                        SUM(nr.total_sold) as total_fuel_liters,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.sales_amount ELSE 0 END) as petrol_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.sales_amount ELSE 0 END) as diesel_sales,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%petrol%' THEN nr.total_sold ELSE 0 END) as petrol_liters,
                        SUM(CASE WHEN LOWER(n.nozzle_type) LIKE '%diesel%' THEN nr.total_sold ELSE 0 END) as diesel_liters
                    FROM nozzle_readings nr
                    JOIN nozzles n ON nr.nozzle_id = n.id
                    JOIN machines m ON n.machine_id = m.id
                    WHERE nr.daily_entry_id = ? AND nr.Active = 1`,
                    [todayEntryId]
                ) : Promise.resolve([[]]),
                todayEntryId ? connection.execute(
                    `SELECT
                        COALESCE(SUM(total_amount), 0) as total,
                        COALESCE(SUM(quantity_liters), 0) as total_liters,
                        COALESCE(SUM(CASE WHEN LOWER(COALESCE(price_type, 'Regular')) = 'specific' THEN total_amount ELSE 0 END), 0) as specific_credit_total,
                        COALESCE(SUM(CASE WHEN LOWER(COALESCE(price_type, 'Regular')) = 'specific' AND (LOWER(COALESCE(fuel_type, '')) LIKE '%diesel%' OR LOWER(COALESCE(fuel_type, '')) = 'hsd') THEN quantity_liters ELSE 0 END), 0) as specific_diesel_liters,
                        COALESCE(SUM(CASE WHEN LOWER(COALESCE(price_type, 'Regular')) = 'specific' AND (LOWER(COALESCE(fuel_type, '')) LIKE '%mobile%' OR LOWER(COALESCE(fuel_type, '')) LIKE '%oil%' OR LOWER(COALESCE(fuel_type, '')) LIKE '%lube%') THEN quantity_liters ELSE 0 END), 0) as specific_mobile_oil_liters,
                        COALESCE(SUM(CASE WHEN LOWER(COALESCE(price_type, 'Regular')) = 'specific' AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%diesel%' AND LOWER(COALESCE(fuel_type, '')) != 'hsd' AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%mobile%' AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%oil%' AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%lube%' THEN quantity_liters ELSE 0 END), 0) as specific_petrol_liters
                    FROM credit_sales 
                    WHERE daily_entry_id = ? AND Active = 1`,
                    [todayEntryId]
                ) : Promise.resolve([[{ total: 0, total_liters: 0, specific_credit_total: 0, specific_diesel_liters: 0, specific_mobile_oil_liters: 0, specific_petrol_liters: 0 }]]),
                connection.execute(
                    `SELECT
                        COALESCE(SUM(mo.total_amount), 0) as total_amount,
                        COALESCE(SUM(mo.liters_sold), 0) as liters_sold
                     FROM mobile_oil_cash_sales mo
                     WHERE mo.Active = 1
                       AND mo.daily_entry_id IN (
                            SELECT dse.id
                            FROM daily_sales_entries dse
                            WHERE dse.pump_id = ?
                              AND DATE(dse.entry_date) = ?
                              AND dse.Active = 1
                       )`,
                    [pumpId, targetDate]
                ),
                connection.execute(
                    `SELECT
                        fp.id,
                        COALESCE(fp.fuel_type, 'Fuel') as fuel_type,
                        fp.purchase_reference as trip_ref,
                        GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) as liters_remaining
                     FROM fuel_purchased fp
                     LEFT JOIN (
                        SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) as total_unloaded
                        FROM fuel_unload
                        WHERE Active = 1
                        GROUP BY fuel_purchase_id
                     ) fu ON fu.fuel_purchase_id = fp.id
                     WHERE fp.Active = 1
                         AND EXISTS (
                            SELECT 1
                            FROM trips t
                            INNER JOIN pol_sale ps ON ps.trip_id = t.id AND ps.Active = 1
                            WHERE CONCAT('Trip#', t.trip_no) COLLATE utf8mb4_unicode_ci = fp.purchase_reference COLLATE utf8mb4_unicode_ci
                                AND ps.client_id = ?
                                AND DATE(ps.date) = ?
                         )
                         AND GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) > 0
                     ORDER BY fp.id DESC
                     LIMIT 25`,
                    [pumpId, targetDate]
                )
            ]);

            const salesData = salesAndLitersResult[0] && salesAndLitersResult[0][0] ? salesAndLitersResult[0][0] : {};
            const mobileOilRow = mobileOilResult[0] && mobileOilResult[0][0] ? mobileOilResult[0][0] : {};
            const creditSalesRow = creditSalesResult[0] && creditSalesResult[0][0] ? creditSalesResult[0][0] : {};
            const {
                petrolLiters,
                dieselLiters,
                mobileOilSales,
                mobileOilLiters,
                creditSales,
                cashSales,
                todayTotalSales: adjustedTotalSales
            } = calculateAdjustedSalesTotals(salesData, mobileOilRow, creditSalesRow);

            const nrMinimal = (await connection.execute(
                `SELECT
                    nr.nozzle_id,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.opening_mechanical_reading,
                    nr.closing_mechanical_reading
                 FROM nozzle_readings nr
                 INNER JOIN nozzles n ON n.id = nr.nozzle_id
                 INNER JOIN machines m ON m.id = n.machine_id
                 INNER JOIN (
                    SELECT
                        nr2.nozzle_id,
                        MAX(nr2.daily_entry_id) AS latest_daily_entry_id
                    FROM nozzle_readings nr2
                    INNER JOIN nozzles n2 ON n2.id = nr2.nozzle_id
                    INNER JOIN machines m2 ON m2.id = n2.machine_id
                    INNER JOIN daily_sales_entries dse2 ON dse2.id = nr2.daily_entry_id AND dse2.Active = 1
                    WHERE nr2.Active = 1
                      AND m2.pump_id = ?
                    GROUP BY nr2.nozzle_id
                 ) latest ON latest.nozzle_id = nr.nozzle_id
                        AND latest.latest_daily_entry_id = nr.daily_entry_id
                 WHERE nr.Active = 1
                   AND m.pump_id = ?`,
                [pumpId, pumpId]
            ))[0] || [];

            const unloadNotifications = (unloadNotificationsResult[0] || []).map((row) => ({
                title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
                detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
            }));

            const parseNum = (v) => (v != null ? parseFloat(v) : null);
            const nozzleReadingsMinimal = (nrMinimal || []).map(row => {
                const od = parseNum(row.opening_digital_reading);
                const cd = parseNum(row.closing_digital_reading);
                const om = parseNum(row.opening_mechanical_reading);
                const cm = parseNum(row.closing_mechanical_reading);
                return {
                    nozzle_id: row.nozzle_id,
                    opening_reading: od ?? om ?? 0,
                    closing_reading: cd ?? cm ?? 0,
                    opening_digital_reading: od,
                    closing_digital_reading: cd,
                    opening_mechanical_reading: om,
                    closing_mechanical_reading: cm
                };
            });

            const minimalRecon = buildDailyReconciliation({
                sales: adjustedTotalSales,
                creditSales
            });

            return res.json({
                entryDateUsed,
                latestEntryDate: latestEntryDate || null,
                nozzleReadings: nozzleReadingsMinimal,
                todayTotalSales: Math.round(adjustedTotalSales * 100) / 100,
                petrolSales: 0,
                dieselSales: 0,
                petrolLiters: Math.round(petrolLiters * 100) / 100,
                dieselLiters: Math.round(dieselLiters * 100) / 100,
                mobileOilSales: Math.round(mobileOilSales * 100) / 100,
                mobileOilLiters: Math.round(mobileOilLiters * 100) / 100,
                cashSales: Math.round(cashSales * 100) / 100,
                creditSales: Math.round(creditSales * 100) / 100,
                bankTransfers: 0,
                cashOutflowNet: 0,
                cashOutflowOwner: 0,
                cashOutflowSupplierPayments: 0,
                otherIncome: 0,
                cashFromRecovery: 0,
                totalExpenses: 0,
                previousDayCash: 0,
                cashInHand: 0,
                recordedCashInHand: 0,
                pumpAdvance: 0,
                pumpAdvanceReceived: 0,
                pumpAdvanceOutflow: 0,
                nonCashPaymentModes: 0,
                nonCashPaymentModesGross: 0,
                outstandingDues: 0,
                staffSalary: 0,
                staffAdvanceCredit: 0,
                staffAdvanceRecovery: 0,
                expectedCashAfterOutflows: minimalRecon.expectedCashAfterOutflows,
                variance: minimalRecon.variance,
                fuelStock: [],
                salesByFuelType: [],
                weeklyTrend: [],
                unloadNotifications,
                dailyReconciliation: minimalRecon
            });
        }

        const isSingleTargetDate = dateFrom === targetDate && dateTo === targetDate;

        // Full mode: use date range for period
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        const sevenDaysAgoStr = getLocalDateStr(sevenDaysAgo);

        // =============================================
        // BATCH 1: Sales and Financial Queries
        // =============================================
        const [
            salesAndLitersResult,
            mobileOilResult,
            creditSalesResult,
            bankTransfersResult,
            tankReturnsSummary
        ] = await Promise.all([
            // 1. Combined sales and liters over date range
            fetchFuelSalesSummary(connection, pumpId, dateFrom, dateTo),
            // 2. Mobile oil sales over date range
            fetchMobileOilSummary(connection, pumpId, dateFrom, dateTo),
            // 3. Credit sales over date range (with total liters!)
            fetchCreditSalesSummary(connection, pumpId, dateFrom, dateTo),
            // 4. Bank transfers over date range
            fetchCashOutflowTotal(connection, 'bank', pumpId, dateFrom, dateTo),
            // 4b. Tank returns liters over date range (for un-diluted specific credit rate math)
            fetchTankReturnsLitersByFuelType(connection, pumpId, dateFrom, dateTo)
        ]);

        // =============================================
        // BATCH 2: Cash Outflow and Expense Queries
        // =============================================
        const [
            cashOutflowNetResult,
            cashOutflowOwnerResult,
            expensesResult,
            staffSalaryResult,
            nonCashPaymentModesTotal,
            cashOutflowSupplierPayments
        ] = await Promise.all([
            // 5. Cash outflow Net over date range
            fetchCashOutflowTotal(connection, 'net', pumpId, dateFrom, dateTo),
            // 6. Cash outflow Owner over date range
            fetchCashOutflowTotal(connection, 'owner', pumpId, dateFrom, dateTo),
            // 7. Expenses over date range
            fetchDailyExpensesTotal(connection, pumpId, dateFrom, dateTo),
            // 20. Staff advance credit over date range
            fetchStaffAdvanceSummary(connection, pumpId, dateFrom, dateTo),
            // 22. Non-cash payment modes over date range
            fetchNonCashPaymentModesTotal(connection, pumpId, dateFrom, dateTo),
            // 23. Daily sales cash supplier payments over date range
            fetchCashSupplierPaymentsTotal(connection, pumpId, dateFrom, dateTo)
        ]);

        // =============================================
        // BATCH 3: Cash and Dues Queries
        // =============================================
        const [
            cashInHandResult,
            outstandingDuesResult,
            outstandingDuesCountResult,
            outstandingDuesListResult,
            pumpAdvanceReceived,
            pumpAdvanceOutflow,
            cashRecoveriesTotalResult,
            periodOtherIncomeTotal,
            periodCashFromRecoveryTotal
        ] = await Promise.all([
            // 8. Cash in hand and previous day cash
            fetchCashManagementRows(connection, pumpId, dateFrom, dateTo, !isSingleTargetDate),
            // 9. Outstanding dues total
            connection.execute(
                `SELECT COALESCE(SUM(total_due), 0) AS total_due FROM (
                    SELECT 
                        customer_id,
                        GREATEST(0,
                            CASE
                                WHEN fuel_station_customer_id IS NOT NULL THEN
                                    CASE
                                        WHEN cl_debit > 0 THEN cl_debit - cl_credit
                                        ELSE total_sales - cl_credit
                                    END
                                ELSE (total_sales + previous_dues - recovered)
                            END
                        ) AS total_due
                    FROM (
                        SELECT 
                            cs.fuel_station_customer_id,
                            cs.ws_customer_id,
                            COALESCE(cs.fuel_station_customer_id, cs.ws_customer_id) AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS total_sales,
                            COALESCE((SELECT SUM(debit) FROM customer_ledger WHERE customer_id = cs.fuel_station_customer_id AND Active = 1), 0) AS cl_debit,
                            COALESCE((SELECT SUM(credit) FROM customer_ledger WHERE customer_id = cs.fuel_station_customer_id AND Active = 1), 0) AS cl_credit,
                            COALESCE((SELECT Previous_Dues FROM customers WHERE id = cs.ws_customer_id), 0) AS previous_dues,
                            COALESCE((SELECT SUM(amount) FROM fuel_station_customer_recoveries WHERE ws_customer_id = cs.ws_customer_id AND Active = 1), 0) AS recovered
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND cs.Active = 1
                        GROUP BY cs.fuel_station_customer_id, cs.ws_customer_id
                    ) AS dues
                ) AS final_dues`,
                [pumpId, dateFrom, dateTo]
            ),
            // 10. Outstanding dues count
            connection.execute(
                `SELECT COUNT(*) AS cnt FROM (
                    SELECT 
                        customer_id,
                        GREATEST(0,
                            CASE
                                WHEN fuel_station_customer_id IS NOT NULL THEN
                                    CASE
                                        WHEN cl_debit > 0 THEN cl_debit - cl_credit
                                        ELSE total_sales - cl_credit
                                    END
                                ELSE (total_sales + previous_dues - recovered)
                            END
                        ) AS total_due
                    FROM (
                        SELECT 
                            cs.fuel_station_customer_id,
                            cs.ws_customer_id,
                            COALESCE(cs.fuel_station_customer_id, cs.ws_customer_id) AS customer_id,
                            COALESCE(SUM(cs.total_amount), 0) AS total_sales,
                            COALESCE((SELECT SUM(debit) FROM customer_ledger WHERE customer_id = cs.fuel_station_customer_id AND Active = 1), 0) AS cl_debit,
                            COALESCE((SELECT SUM(credit) FROM customer_ledger WHERE customer_id = cs.fuel_station_customer_id AND Active = 1), 0) AS cl_credit,
                            COALESCE((SELECT Previous_Dues FROM customers WHERE id = cs.ws_customer_id), 0) AS previous_dues,
                            COALESCE((SELECT SUM(amount) FROM fuel_station_customer_recoveries WHERE ws_customer_id = cs.ws_customer_id AND Active = 1), 0) AS recovered
                        FROM credit_sales cs
                        INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                        WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND cs.Active = 1
                        GROUP BY cs.fuel_station_customer_id, cs.ws_customer_id
                    ) AS dues
                ) AS final_dues
                WHERE total_due > 0`,
                [pumpId, dateFrom, dateTo]
            ),
            // 11. Outstanding dues customer list
            connection.execute(
                `SELECT * FROM (
                    SELECT 
                        'local' AS customer_type,
                        cs.fuel_station_customer_id AS customer_id,
                        COALESCE(fsc.customer_name, 'Unknown') AS customer_name,
                        COALESCE(fsc.phone_number, '') AS customer_phone,
                        GREATEST(
                            0,
                            CASE
                                WHEN COALESCE(cl.debit_total, 0) > 0
                                    THEN COALESCE(cl.debit_total, 0) - COALESCE(cl.credit_total, 0)
                                ELSE COALESCE(SUM(cs.total_amount), 0) - COALESCE(cl.credit_total, 0)
                            END
                        ) AS remaining_amount,
                        MIN(DATE(dse.entry_date)) AS due_since,
                        COALESCE(cl.max_credit, 0) AS last_payment,
                        NULL AS recovery_date,
                        COALESCE(cl.max_credit, 0) AS recovery_last_amount,
                        DATEDIFF(CURDATE(), MIN(DATE(dse.entry_date))) AS due_since_days
                    FROM credit_sales cs
                    INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                    LEFT JOIN fuel_station_customer fsc ON cs.fuel_station_customer_id = fsc.customer_id AND fsc.Active = 1
                    LEFT JOIN (
                        SELECT
                            customer_id,
                            COALESCE(SUM(debit), 0) AS debit_total,
                            COALESCE(SUM(credit), 0) AS credit_total,
                            COALESCE(MAX(credit), 0) AS max_credit
                        FROM customer_ledger
                        WHERE Active = 1
                        GROUP BY customer_id
                    ) cl ON cs.fuel_station_customer_id = cl.customer_id
                    WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND cs.Active = 1 AND cs.fuel_station_customer_id IS NOT NULL
                    GROUP BY cs.fuel_station_customer_id, fsc.customer_name, fsc.phone_number, cl.debit_total, cl.credit_total, cl.max_credit
                    
                    UNION ALL
                    
                    SELECT 
                        'ws' AS customer_type,
                        cs.ws_customer_id AS customer_id,
                        COALESCE(wc.name, 'Unknown') AS customer_name,
                        COALESCE(wc.phone, '') AS customer_phone,
                        GREATEST(0, COALESCE(SUM(cs.total_amount), 0) + COALESCE(wc.Previous_Dues, 0) - COALESCE(wsr.amount, 0)) AS remaining_amount,
                        MIN(DATE(dse.entry_date)) AS due_since,
                        COALESCE(wsr.amount, 0) AS last_payment,
                        MAX(DATE(wsr.recovery_date)) AS recovery_date,
                        COALESCE(wsr.amount, 0) AS recovery_last_amount,
                        DATEDIFF(CURDATE(), MIN(DATE(dse.entry_date))) AS due_since_days
                    FROM credit_sales cs
                    INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND dse.Active = 1
                    LEFT JOIN customers wc ON cs.ws_customer_id = wc.id AND wc.active = 1
                    LEFT JOIN (
                        SELECT ws_customer_id, SUM(amount) AS amount, MAX(amount) AS last_recovery_amount, MAX(recovery_date) AS recovery_date
                        FROM fuel_station_customer_recoveries WHERE Active = 1 GROUP BY ws_customer_id
                    ) wsr ON cs.ws_customer_id = wsr.ws_customer_id
                    WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND cs.Active = 1 AND cs.ws_customer_id IS NOT NULL
                    GROUP BY cs.ws_customer_id, wc.name, wc.phone, wc.Previous_Dues, wsr.amount, wsr.recovery_date
                ) AS combined
                WHERE remaining_amount > 0
                ORDER BY remaining_amount DESC`,
                [pumpId, dateFrom, dateTo, pumpId, dateFrom, dateTo]
            ),
            fetchPumpAdvanceReceivedTotal(connection, pumpId, dateFrom, dateTo),
            fetchPumpAdvanceOutflowTotal(connection, pumpId, dateFrom, dateTo),
            fetchCustomerRecoveriesTotal(connection, pumpId, dateFrom, dateTo, true),
            isSingleTargetDate ? Promise.resolve(null) : fetchOtherIncomeTotal(connection, pumpId, dateFrom, dateTo),
            isSingleTargetDate ? Promise.resolve(null) : fetchCashFromRecoveryTotal(connection, pumpId, dateFrom, dateTo)
        ]);

        // =============================================
        // BATCH 4: Customer and Stock Queries
        // =============================================
        const [
            customerRecoveriesListResult,
            fuelStockResult,
            tankSalesBreakdownResult,
            inventoryBatchPurchasesByFuelKey,
            retailFuelPurchasesByFuelKey,
            mobileOilPurchasesSupply,
            liveMobileOilStock,
            mobileOilBatchSummary
        ] = await Promise.all([
            // 12. Customer recoveries list (cash-only)
            fetchCustomerRecoveriesList(connection, pumpId, dateFrom, dateTo, true),
            // 15. Fuel stock
            fetchFuelStockRows(connection, pumpId, dateFrom, dateTo),
            // 17. Tank-wise sold liters
            connection.execute(
                `SELECT
                    ft.id AS tank_id,
                    ft.fuel_type,
                    ft.tank_number,
                    COALESCE(SUM(nr.total_sold), 0) AS sold_liters,
                    COALESCE(SUM(nr.sales_amount), 0) AS sale_amount
                FROM fuel_tanks ft
                INNER JOIN nozzles n ON n.tank_id = ft.id AND n.Active = 1
                INNER JOIN nozzle_readings nr ON nr.nozzle_id = n.id AND nr.Active = 1
                INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id 
                    AND dse.Active = 1 
                    AND dse.pump_id = ?
                    AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
                WHERE ft.pump_id = ?
                    AND ft.Active = 1
                    AND ft.fuel_type NOT IN ('Mobile Oil', 'mobile oil')
                GROUP BY ft.id, ft.fuel_type, ft.tank_number
                ORDER BY ft.fuel_type, ft.tank_number, ft.id`,
                [pumpId, dateFrom, dateTo, pumpId]
            ),
            // 15b. Retail / purchase batches by fuel type
            fetchInventoryBatchPurchasesByFuelType(connection, pumpId, dateFrom, dateTo),
            // 15c. Retail fuel purchases by fuel type (preferred over opening-polluted batches)
            fetchRetailFuelPurchasesByFuelType(connection, pumpId, dateFrom, dateTo),
            // 15d. Isolated Mobile Oil purchases for date range (schema-safe)
            fetchMobileOilPurchasesForDateRange(connection, pumpId, dateFrom, dateTo),
            // 15e. Net Mobile Oil stock as of end of dateTo (purchases - sales <= dateTo)
            fetchLiveMobileOilStockForPump(connection, pumpId, dateTo),
            // 15f. Mobile Oil OPENING_STOCK and PURCHASE inventory_batches summary
            fetchMobileOilInventoryBatchSummary(connection, pumpId, dateFrom, dateTo)
        ]);

        // =============================================
        // BATCH 5: Sales and Trend Queries
        // =============================================
        const [
            dailyExpensesBreakdownResult,
            dailyExpensesDetailResult,
            salesByFuelTypeResult,
            weeklyTrendResult
        ] = await Promise.all([
            // 13. Daily expenses breakdown
            connection.execute(
                `SELECT COALESCE(ec.name, 'Other') as expense_category_name, SUM(de.amount) as amount
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1
                GROUP BY de.expense_category, ec.name
                ORDER BY amount DESC`,
                [pumpId, dateFrom, dateTo]
            ),
            // 14. Daily expenses detail
            connection.execute(
                `SELECT COALESCE(ec.name, 'Other') as expense_category_name, de.amount, de.description, DATE(dse.entry_date) as entry_date
                FROM daily_expenses de
                INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND cm.Active = 1
                INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND dse.Active = 1
                LEFT JOIN expense_categories ec ON de.expense_category = ec.id
                WHERE dse.pump_id = ? AND dse.entry_date >= CONCAT(?, ' 00:00:00') AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY) AND de.Active = 1
                ORDER BY dse.entry_date DESC, de.id DESC`,
                [pumpId, dateFrom, dateTo]
            ),
            // 16. Sales by fuel type
            connection.execute(
                `SELECT 
                    n.nozzle_type as fuel_type,
                    SUM(nr.sales_amount) as total_sales
                FROM nozzle_readings nr
                INNER JOIN nozzles n ON nr.nozzle_id = n.id
                INNER JOIN machines m ON n.machine_id = m.id
                INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                WHERE dse.pump_id = ? AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= ? 
                AND nr.Active = 1 AND dse.Active = 1
                GROUP BY n.nozzle_type`,
                [pumpId, sevenDaysAgoStr, today]
            ),
            // 18. Weekly trend
            connection.execute(
                `SELECT 
                    DATE(dse.entry_date) as entry_date,
                    COALESCE(SUM(nr.sales_amount), 0) as daily_sales
                FROM daily_sales_entries dse
                LEFT JOIN nozzle_readings nr ON dse.id = nr.daily_entry_id AND nr.Active = 1
                WHERE dse.pump_id = ? AND DATE(dse.entry_date) >= ? AND DATE(dse.entry_date) <= ? 
                AND dse.Active = 1
                GROUP BY DATE(dse.entry_date)
                ORDER BY DATE(dse.entry_date) ASC`,
                [pumpId, sevenDaysAgoStr, today]
            )
        ]);

        // =============================================
        // BATCH 6: Nozzle and Unload Queries
        // =============================================
        const [
            nozzleReadingsResult,
            unloadNotificationsResult
        ] = await Promise.all([
            // 19. Latest nozzle readings
            connection.execute(
                `SELECT
                    nr.nozzle_id,
                    nr.opening_digital_reading,
                    nr.closing_digital_reading,
                    nr.opening_mechanical_reading,
                    nr.closing_mechanical_reading
                 FROM nozzle_readings nr
                 INNER JOIN nozzles n ON n.id = nr.nozzle_id
                 INNER JOIN machines m ON m.id = n.machine_id
                 INNER JOIN (
                    SELECT
                        nr2.nozzle_id,
                        MAX(nr2.daily_entry_id) AS latest_daily_entry_id
                    FROM nozzle_readings nr2
                    INNER JOIN nozzles n2 ON n2.id = nr2.nozzle_id
                    INNER JOIN machines m2 ON m2.id = n2.machine_id
                    INNER JOIN daily_sales_entries dse2 ON dse2.id = nr2.daily_entry_id AND dse2.Active = 1
                    WHERE nr2.Active = 1
                      AND m2.pump_id = ?
                    GROUP BY nr2.nozzle_id
                 ) latest ON latest.nozzle_id = nr.nozzle_id
                        AND latest.latest_daily_entry_id = nr.daily_entry_id
                 WHERE nr.Active = 1
                   AND m.pump_id = ?`,
                [pumpId, pumpId]
            ),
            // 21. Self-customer sales that should be unloaded
            connection.execute(
                `SELECT
                    fp.id,
                    COALESCE(fp.fuel_type, 'Fuel') as fuel_type,
                    fp.purchase_reference as trip_ref,
                    GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) as liters_remaining
                FROM fuel_purchased fp
                LEFT JOIN (
                    SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) as total_unloaded
                    FROM fuel_unload
                    WHERE Active = 1
                    GROUP BY fuel_purchase_id
                ) fu ON fu.fuel_purchase_id = fp.id
                WHERE fp.Active = 1
                    AND EXISTS (
                            SELECT 1
                            FROM trips t
                            INNER JOIN pol_sale ps ON ps.trip_id = t.id AND ps.Active = 1
                        WHERE CONCAT('Trip#', t.trip_no) COLLATE utf8mb4_unicode_ci = fp.purchase_reference COLLATE utf8mb4_unicode_ci
                                AND ps.client_id = ?
                                AND DATE(ps.date) BETWEEN ? AND ?
                    )
                    AND GREATEST(COALESCE(fp.liters_purchased, 0) - COALESCE(fu.total_unloaded, 0), 0) > 0
                ORDER BY fp.id DESC
                LIMIT 50`,
                [pumpId, dateFrom, dateTo]
            )
        ]);

        // =============================================
        // Process all results
        // =============================================
        const salesData = salesAndLitersResult[0] && salesAndLitersResult[0][0] ? salesAndLitersResult[0][0] : {};
        const mobileOilRow = mobileOilResult[0] && mobileOilResult[0][0] ? mobileOilResult[0][0] : {};
        const creditSalesRow = creditSalesResult[0] && creditSalesResult[0][0] ? creditSalesResult[0][0] : {};
        const {
            petrolSales,
            dieselSales,
            petrolLiters,
            dieselLiters,
            mobileOilSales,
            mobileOilLiters,
            creditSales,
            cashSales,
            todayTotalSales
        } = calculateAdjustedSalesTotals(salesData, mobileOilRow, creditSalesRow, tankReturnsSummary);

        const bankTransfers = (bankTransfersResult[0] && bankTransfersResult[0][0] && parseFloat(bankTransfersResult[0][0].total)) || 0;
        const cashOutflowNet = (cashOutflowNetResult[0] && cashOutflowNetResult[0][0] && parseFloat(cashOutflowNetResult[0][0].total)) || 0;
        const cashOutflowOwner = (cashOutflowOwnerResult[0] && cashOutflowOwnerResult[0][0] && parseFloat(cashOutflowOwnerResult[0][0].total)) || 0;
        const totalExpenses = (expensesResult[0] && expensesResult[0][0] && parseFloat(expensesResult[0][0].total)) || 0;
        const staffAdvRow = (staffSalaryResult[0] && staffSalaryResult[0][0]) || {};
        const staffSalary = parseFloat(staffAdvRow.debit_total ?? staffAdvRow.total) || 0;
        const staffAdvanceRecovery = parseFloat(staffAdvRow.credit_total) || 0;

        const cashInHandRows = cashInHandResult[0] || [];
        const cashInHandRow = cashInHandRows[0] || {};
        const cashInHand = parseFloat(cashInHandRow.final_cash_in_hand) || 0;
        const previousDayCash = parseFloat(cashInHandRow.cash_from_previous_day) || 0;
        const otherIncome = isSingleTargetDate
            ? cashInHandRows.reduce((sum, row) => sum + (parseFloat(row?.other_income) || 0), 0)
            : (parseFloat(periodOtherIncomeTotal) || 0);
        const cashFromRecovery = isSingleTargetDate
            ? cashInHandRows.reduce((sum, row) => sum + (parseFloat(row?.cash_from_recovery) || 0), 0)
            : (parseFloat(periodCashFromRecoveryTotal) || 0);
        const pumpadvances = parseFloat(pumpAdvanceReceived) || 0;
        const cashRecoveriesTotal = resolveCustomerCashRecoveries(cashRecoveriesTotalResult, cashFromRecovery);

        const outstandingDues = (outstandingDuesResult[0] && outstandingDuesResult[0][0] && parseFloat(outstandingDuesResult[0][0].total_due)) || 0;
        const outstandingDuesCount = (outstandingDuesCountResult[0] && outstandingDuesCountResult[0][0] && parseInt(outstandingDuesCountResult[0][0].cnt, 10)) || 0;

        const outstandingDuesList = (outstandingDuesListResult[0] || []).map(row => ({
            customerId: row.customerId,
            customer_name: row.customer_name || 'Unknown',
            remaining_amount: parseFloat(row.remaining_amount) || 0,
            due_since: row.due_since,
            last_payment: parseFloat(row.last_payment) || 0,
            recovery_last_amount: parseFloat(row.recovery_last_amount) || 0,
            recovery_date: row.recovery_date
        }));

        const customerRecoveriesList = (customerRecoveriesListResult[0] || []).map(row => ({
            customerId: row.customerId,
            customer_name: row.customer_name || 'Unknown',
            remaining_amount: parseFloat(row.remaining_amount) || 0,
            due_since: row.due_since,
            last_payment: parseFloat(row.last_payment) || 0,
            recovery_last_amount: parseFloat(row.recovery_last_amount) || 0,
            recovery_date: row.recovery_date
        }));

        const customerRecoveries = cashRecoveriesTotal;

        let dailyReconciliation;
        if (isSingleTargetDate) {
            const { previousDayCash: reconPreviousDayCash, cashInHand: reconCashInHand } = resolveSingleDateCashSummary(cashInHandRows);
            const cashCreditPaidToCustomers = await fetchCashCreditPaidToCustomersTotal(connection, pumpId, targetDate, targetDate);
            dailyReconciliation = buildDailyReconciliation({
                sales: todayTotalSales,
                recoveries: cashRecoveriesTotal,
                otherIncome,
                previousDayCash: reconPreviousDayCash,
                creditSales,
                expenses: totalExpenses,
                nonCashPaymentModes: nonCashPaymentModesTotal,
                bankDeposits: bankTransfers,
                cashOutflowNet,
                cashOutflowOwner,
                cashCreditPaidToCustomers,
                cashOutflowSupplierPayments,
                pumpAdvance: pumpadvances,
                pumpAdvanceReceived: pumpadvances,
                pumpAdvanceOutflow,
                staffAdvanceCredit: staffSalary,
                staffAdvanceRecovery,
                cashInHand: reconCashInHand
            });
        } else if (!todayEntryId) {
            const [recTotalResult, dayPumpAdvReceived, dayPumpAdvOutflow, dayCashSupPayments] = await Promise.all([
                fetchCustomerRecoveriesTotal(connection, pumpId, targetDate, targetDate, true),
                fetchPumpAdvanceReceivedTotal(connection, pumpId, targetDate, targetDate),
                fetchPumpAdvanceOutflowTotal(connection, pumpId, targetDate, targetDate),
                fetchCashSupplierPaymentsTotal(connection, pumpId, targetDate, targetDate)
            ]);
            const reconRecoveries = resolveCustomerCashRecoveries(recTotalResult, 0);
            dailyReconciliation = buildDailyReconciliation({
                recoveries: reconRecoveries,
                pumpAdvance: dayPumpAdvReceived,
                pumpAdvanceReceived: dayPumpAdvReceived,
                pumpAdvanceOutflow: dayPumpAdvOutflow,
                cashOutflowSupplierPayments: dayCashSupPayments
            });
        } else {
            const [
                dayFuelRes,
                dayMobileOilRes,
                dayCreditRes,
                dayBankRes,
                dayNetRes,
                dayOwnerRes,
                dayExpensesRes,
                dayCashRowsRes,
                dayRecoveriesRes,
                dayStaffAdvRes,
                dayNonCashPaymentModes,
                dayPumpAdvanceReceived,
                dayPumpAdvanceOutflow,
                dayCashSupplierPayments,
                dayTankReturnsSummary
            ] = await Promise.all([
                fetchFuelSalesSummary(connection, pumpId, targetDate, targetDate),
                fetchMobileOilSummary(connection, pumpId, targetDate, targetDate),
                fetchCreditSalesSummary(connection, pumpId, targetDate, targetDate),
                fetchCashOutflowTotal(connection, 'bank', pumpId, targetDate, targetDate),
                fetchCashOutflowTotal(connection, 'net', pumpId, targetDate, targetDate),
                fetchCashOutflowTotal(connection, 'owner', pumpId, targetDate, targetDate),
                fetchDailyExpensesTotal(connection, pumpId, targetDate, targetDate),
                fetchCashManagementRows(connection, pumpId, targetDate, targetDate, false),
                fetchCustomerRecoveriesTotal(connection, pumpId, targetDate, targetDate, true),
                fetchStaffAdvanceSummary(connection, pumpId, targetDate, targetDate),
                fetchNonCashPaymentModesTotal(connection, pumpId, targetDate, targetDate),
                fetchPumpAdvanceReceivedTotal(connection, pumpId, targetDate, targetDate),
                fetchPumpAdvanceOutflowTotal(connection, pumpId, targetDate, targetDate),
                fetchCashSupplierPaymentsTotal(connection, pumpId, targetDate, targetDate),
                fetchTankReturnsLitersByFuelType(connection, pumpId, targetDate, targetDate)
            ]);

            const daySalesBreakdown = calculateAdjustedSalesTotals(
                dayFuelRes[0] && dayFuelRes[0][0],
                dayMobileOilRes[0] && dayMobileOilRes[0][0],
                dayCreditRes[0] && dayCreditRes[0][0],
                dayTankReturnsSummary
            );
            const dayCashRows = dayCashRowsRes[0] || [];
            const dayCashSummary = resolveSingleDateCashSummary(dayCashRows);
            const dayOtherIncome = dayCashRows.reduce((sum, row) => sum + (parseFloat(row?.other_income) || 0), 0);
            const dayCashFromRecovery = dayCashRows.reduce((sum, row) => sum + (parseFloat(row?.cash_from_recovery) || 0), 0);
            const dayCashRecoveries = resolveCustomerCashRecoveries(dayRecoveriesRes, dayCashFromRecovery);
            const dayStaffAdvRow = (dayStaffAdvRes[0] && dayStaffAdvRes[0][0]) || {};

            dailyReconciliation = buildDailyReconciliation({
                sales: daySalesBreakdown.todayTotalSales,
                recoveries: dayCashRecoveries,
                otherIncome: dayOtherIncome,
                previousDayCash: dayCashSummary.previousDayCash,
                creditSales: daySalesBreakdown.creditSales,
                expenses: (dayExpensesRes[0] && dayExpensesRes[0][0] && parseFloat(dayExpensesRes[0][0].total)) || 0,
                nonCashPaymentModes: dayNonCashPaymentModes,
                bankDeposits: (dayBankRes[0] && dayBankRes[0][0] && parseFloat(dayBankRes[0][0].total)) || 0,
                cashOutflowNet: (dayNetRes[0] && dayNetRes[0][0] && parseFloat(dayNetRes[0][0].total)) || 0,
                cashOutflowOwner: (dayOwnerRes[0] && dayOwnerRes[0][0] && parseFloat(dayOwnerRes[0][0].total)) || 0,
                cashOutflowSupplierPayments: dayCashSupplierPayments,
                pumpAdvance: dayPumpAdvanceReceived,
                pumpAdvanceReceived: dayPumpAdvanceReceived,
                pumpAdvanceOutflow: dayPumpAdvanceOutflow,
                staffAdvanceCredit: parseFloat(dayStaffAdvRow.debit_total ?? dayStaffAdvRow.total) || 0,
                staffAdvanceRecovery: parseFloat(dayStaffAdvRow.credit_total) || 0,
                cashInHand: dayCashSummary.cashInHand
            });
        }

        const dailyExpensesBreakdown = (dailyExpensesBreakdownResult[0] || []).map(row => ({
            expense_category: row.expense_category_name || 'Other',
            amount: parseFloat(row.amount) || 0
        }));

        const dailyExpensesDetail = (dailyExpensesDetailResult[0] || []).map(row => ({
            expense_category: row.expense_category_name != null ? String(row.expense_category_name) : 'Other',
            amount: parseFloat(row.amount) || 0,
            description: row.description != null && String(row.description).trim() !== '' ? String(row.description).trim() : null,
            entry_date: row.entry_date
        }));

        const unloadNotifications = (unloadNotificationsResult && unloadNotificationsResult[0])
            ? unloadNotificationsResult[0].map((row) => ({
                title: `Unload ${row.fuel_type || 'Fuel'} to tank`,
                detail: `${Math.round((parseFloat(row.liters_remaining) || 0) * 100) / 100}L pending for ${row.trip_ref || 'reference'}`
            }))
            : [];

        const fuelStock = reconcileFuelStockRows(
            fuelStockResult[0] || [],
            inventoryBatchPurchasesByFuelKey,
            liveMobileOilStock,
            retailFuelPurchasesByFuelKey,
            mobileOilPurchasesSupply,
            mobileOilBatchSummary
        );

        const salesByFuelType = (salesByFuelTypeResult[0] || []).map(row => ({
            fuel_type: row.fuel_type || 'N/A',
            total_sales: parseFloat(row.total_sales) || 0
        }));

        const tankSalesBreakdown = (tankSalesBreakdownResult[0] || []).map(row => {
            const tankNumber = row.tank_number != null ? row.tank_number : row.tank_id;
            return {
                tank_id: row.tank_id,
                tank_name: `${row.fuel_type || 'Fuel'} Tank ${tankNumber}`,
                fuel_type: row.fuel_type || 'N/A',
                sold_liters: Math.round((parseFloat(row.sold_liters) || 0) * 100) / 100,
                sale_amount: round2(row.sale_amount)
            };
        });

        const weeklyTrend = (weeklyTrendResult[0] || []).map(row => ({
            date: row.entry_date,
            sales: parseFloat(row.daily_sales) || 0
        }));

        const parseNr = (v) => (v != null ? parseFloat(v) : null);
        const nozzleReadings = (nozzleReadingsResult[0] || []).map(row => {
            const od = parseNr(row.opening_digital_reading);
            const cd = parseNr(row.closing_digital_reading);
            const om = parseNr(row.opening_mechanical_reading);
            const cm = parseNr(row.closing_mechanical_reading);
            return {
                nozzle_id: row.nozzle_id,
                opening_reading: od ?? om ?? 0,
                closing_reading: cd ?? cm ?? 0,
                opening_digital_reading: od,
                closing_digital_reading: cd,
                opening_mechanical_reading: om,
                closing_mechanical_reading: cm
            };
        });

        // Keep the exact JSON structure the frontend expects
        const resolvedTopPreviousDayCash = isSingleTargetDate ? dailyReconciliation.previousDayCash : (Math.round(previousDayCash * 100) / 100);
        const resolvedTopCashInHand = isSingleTargetDate ? dailyReconciliation.cashInHand : (Math.round(cashInHand * 100) / 100);
        res.json({
            period: period,
            dateFrom,
            dateTo,
            entryDateUsed,
            latestEntryDate: latestEntryDate || null,
            nozzleReadings,
            todayTotalSales: Math.round(todayTotalSales * 100) / 100,
            petrolSales: Math.round(petrolSales * 100) / 100,
            dieselSales: Math.round(dieselSales * 100) / 100,
            petrolLiters: Math.round(petrolLiters * 100) / 100,
            dieselLiters: Math.round(dieselLiters * 100) / 100,
            mobileOilSales: Math.round(mobileOilSales * 100) / 100,
            mobileOilLiters: Math.round(mobileOilLiters * 100) / 100,
            cashSales: Math.round(cashSales * 100) / 100,
            creditSales: Math.round(creditSales * 100) / 100,
            bankTransfers: Math.round(bankTransfers * 100) / 100,
            cashOutflowNet: Math.round(cashOutflowNet * 100) / 100,
            cashOutflowOwner: Math.round(cashOutflowOwner * 100) / 100,
            cashOutflowSupplierPayments: round2(cashOutflowSupplierPayments),
            otherIncome: round2(otherIncome),
            nonCashPaymentModes: round2(nonCashPaymentModesTotal),
            nonCashPaymentModesGross: round2(nonCashPaymentModesTotal),
            totalExpenses: Math.round(totalExpenses * 100) / 100,
            previousDayCash: resolvedTopPreviousDayCash,
            cashInHand: resolvedTopCashInHand,
            recordedCashInHand: dailyReconciliation.recordedCashInHand,
            expectedCashAfterOutflows: dailyReconciliation.expectedCashAfterOutflows,
            variance: dailyReconciliation.variance,
            pumpAdvance: Math.round(pumpadvances * 100) / 100,
            pumpAdvanceReceived: round2(pumpadvances),
            pumpAdvanceOutflow: round2(pumpAdvanceOutflow),
            outstandingDues: Math.round(outstandingDues * 100) / 100,
            outstandingDuesCount,
            outstandingDuesList,
            customerRecoveries: Math.round(customerRecoveries * 100) / 100,
            cashFromRecovery: round2(cashFromRecovery),
            customerRecoveriesList,
            dailyExpensesBreakdown,
            dailyExpensesDetail,
            staffSalary: Math.round(staffSalary * 100) / 100,
            staffAdvanceCredit: Math.round(staffSalary * 100) / 100,
            staffAdvanceRecovery: Math.round(staffAdvanceRecovery * 100) / 100,
            fuelStock,
            salesByFuelType,
            tankSalesBreakdown,
            weeklyTrend,
            unloadNotifications,
            dailyReconciliation
        });
    } catch (err) {
        console.error('Error getPumpDashboardData:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json({
                latestEntryDate: null,
                nozzleReadings: [],
                todayTotalSales: 0,
                petrolSales: 0,
                dieselSales: 0,
                petrolLiters: 0,
                dieselLiters: 0,
                mobileOilSales: 0,
                mobileOilLiters: 0,
                cashSales: 0,
                creditSales: 0,
                bankTransfers: 0,
                cashOutflowNet: 0,
                cashOutflowOwner: 0,
                cashOutflowSupplierPayments: 0,
                otherIncome: 0,
                cashFromRecovery: 0,
                nonCashPaymentModes: 0,
                nonCashPaymentModesGross: 0,
                totalExpenses: 0,
                previousDayCash: 0,
                cashInHand: 0,
                recordedCashInHand: 0,
                expectedCashAfterOutflows: 0,
                variance: 0,
                pumpAdvance: 0,
                pumpAdvanceReceived: 0,
                pumpAdvanceOutflow: 0,
                outstandingDues: 0,
                outstandingDuesCount: 0,
                outstandingDuesList: [],
                dailyExpensesBreakdown: [],
                dailyExpensesDetail: [],
                staffSalary: 0,
                staffAdvanceCredit: 0,
                staffAdvanceRecovery: 0,
                fuelStock: [],
                salesByFuelType: [],
                weeklyTrend: [],
                unloadNotifications: [],
                dailyReconciliation: buildDailyReconciliation()
            });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    } finally {
        if (connection && typeof connection.release === 'function') connection.release();
    }
};


// GET /api/getPumpDailyEntryStatuses?entry_date=YYYY-MM-DD
// Batch endpoint eliminating N+1 checkTodayNozzleReadings calls on Pump Dashboard
exports.getPumpDailyEntryStatuses = async (req, res) => {
    try {
        const entryDate = (req.query.entry_date || new Date().toISOString().substring(0, 10)).toString().substring(0, 10);
        const [rows] = await db.execute(
            `SELECT DISTINCT dse.pump_id
             FROM daily_sales_entries dse
             INNER JOIN nozzle_readings nr ON nr.daily_entry_id = dse.id AND nr.Active = 1
             WHERE dse.entry_date >= CONCAT(?, ' 00:00:00')
               AND dse.entry_date < DATE_ADD(?, INTERVAL 1 DAY)
               AND dse.Active = 1`,
            [entryDate, entryDate]
        );
        const statuses = {};
        (rows || []).forEach(r => {
            if (r.pump_id != null) statuses[Number(r.pump_id)] = true;
        });
        return res.status(200).json({ entry_date: entryDate, statuses });
    } catch (err) {
        console.error('Error in getPumpDailyEntryStatuses:', err);
        return res.status(500).json({ message: 'Failed to fetch pump entry statuses', error: err.message });
    }
};

const OWNER_PAYMENT_MODE_ORDER = ['CASH', 'BANK_CARD', 'SHELL_CARD', 'QR_PAY', 'GOVT_SUBSIDY'];
const OWNER_PAYMENT_MODE_LABELS = Object.freeze({
    CASH: 'Cash',
    BANK_CARD: 'Bank Card (POS)',
    SHELL_CARD: 'Shell Card',
    QR_PAY: 'QR Pay / RAAST',
    GOVT_SUBSIDY: 'Govt Subsidy'
});
const OWNER_PRODUCT_SALES_SCHEMA = Object.freeze([
    { key: 'petrol', name: 'Petrol (PMG)' },
    { key: 'diesel', name: 'Diesel (HSD)' },
    { key: 'vpower', name: 'Hi-Octane / V-Power' },
    { key: 'lube', name: 'Lube Oil' }
]);

/** Build the default 4-row productSalesBreakdown array with 0 values. */
function createEmptyOwnerProductSalesBreakdown() {
    return OWNER_PRODUCT_SALES_SCHEMA.map((item) => ({
        key: item.key,
        name: item.name,
        litres: 0,
        revenuePkr: 0,
        profitPkr: 0
    }));
}

/** Normalize fuel type / description text into canonical owner product key (petrol | diesel | vpower | lube). */
function normalizeOwnerProductKey(rawValue, defaultKey = null) {
    const clean = String(rawValue || '')
        .trim()
        .toLowerCase()
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ');
    if (!clean) return defaultKey;

    if (
        clean.includes('mobile') ||
        clean.includes('mobil') ||
        clean.includes('lube') ||
        clean.includes('lubricant') ||
        /\boil\b/.test(clean)
    ) {
        return 'lube';
    }
    if (
        clean.includes('vpower') ||
        clean.includes('v power') ||
        clean.includes('hioctane') ||
        clean.includes('hi octane') ||
        clean.includes('octane') ||
        /\bhobc\b/.test(clean)
    ) {
        return 'vpower';
    }
    if (clean.includes('diesel') || /\bhsd\b/.test(clean)) {
        return 'diesel';
    }
    if (
        clean.includes('petrol') ||
        /\bpmg\b/.test(clean) ||
        /\bms\b/.test(clean) ||
        clean.includes('super') ||
        clean.includes('gasoline') ||
        clean.includes('motor spirit')
    ) {
        return 'petrol';
    }
    return defaultKey;
}

/** Resolve canonical owner product key from GL Inventory account metadata and journal description. */
function resolveGlInventoryProductKey(accountCode, accountName, description) {
    const byName = normalizeOwnerProductKey(accountName, null);
    if (byName) return byName;

    const code = String(accountCode || '').trim();
    if (code === '1201') return 'petrol';
    if (code === '1202') return 'diesel';
    if (code === '1203') return 'lube';

    return normalizeOwnerProductKey(description, null);
}

/** Assemble the 4 canonical productSalesBreakdown rows from grade breakdown, lube sales, and per-product COGS. */
function buildOwnerProductSalesBreakdown({
    gradeBreakdown = [],
    lubeSalesLiters = 0,
    lubeSalesAmount = 0,
    cogsByProduct = {}
}) {
    const totals = {
        petrol: { litres: 0, revenuePkr: 0 },
        diesel: { litres: 0, revenuePkr: 0 },
        vpower: { litres: 0, revenuePkr: 0 },
        lube: { litres: 0, revenuePkr: 0 }
    };

    for (const grade of Array.isArray(gradeBreakdown) ? gradeBreakdown : []) {
        const productKey = normalizeOwnerProductKey(grade.fuel_type, 'petrol');
        if (!totals[productKey]) continue;
        totals[productKey].litres += Number(grade.liters) || 0;
        totals[productKey].revenuePkr += Number(grade.amount) || 0;
    }

    totals.lube.litres += Number(lubeSalesLiters) || 0;
    totals.lube.revenuePkr += Number(lubeSalesAmount) || 0;

    return OWNER_PRODUCT_SALES_SCHEMA.map(({ key, name }) => {
        const litres = round2(totals[key].litres);
        const revenuePkr = round2(totals[key].revenuePkr);
        const cogsPkr = round2(cogsByProduct?.[key] || 0);
        const profitPkr = (litres > 0 && revenuePkr > 0 && cogsPkr > 0)
            ? round2(revenuePkr - cogsPkr)
            : 0;

        return {
            key,
            name,
            litres,
            revenuePkr,
            profitPkr
        };
    });
}

/** Normalize period query parameter to one of today | shift | week | month | year. */
function normalizeOwnerDashboardPeriod(rawPeriod) {
    const clean = String(rawPeriod || '').trim().toLowerCase();
    if (clean === 'shift') return 'shift';
    if (clean === 'week' || clean === 'weekly') return 'week';
    if (clean === 'month' || clean === 'monthly') return 'month';
    if (clean === 'year' || clean === 'yearly') return 'year';
    return 'today';
}

/** Compute YYYY-MM-DD [dateFrom, dateTo] for owner dashboard periods (excluding shift). */
function getOwnerPeriodDateRange(period, anchorDateStr = getLocalDateStr()) {
    const cleanAnchor = formatQueryDateStr(anchorDateStr) || getLocalDateStr();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cleanAnchor);
    const now = new Date();
    const y = match ? Number(match[1]) : now.getFullYear();
    const m = match ? Number(match[2]) : (now.getMonth() + 1);
    const d = match ? Number(match[3]) : now.getDate();
    const pad2 = (n) => String(n).padStart(2, '0');
    const today = `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;

    if (period === 'week') {
        const start = new Date(Date.UTC(y, m - 1, d - 6));
        return {
            dateFrom: `${String(start.getUTCFullYear()).padStart(4, '0')}-${pad2(start.getUTCMonth() + 1)}-${pad2(start.getUTCDate())}`,
            dateTo: today
        };
    }
    if (period === 'month') {
        return { dateFrom: `${String(y).padStart(4, '0')}-${pad2(m)}-01`, dateTo: today };
    }
    if (period === 'year') {
        return { dateFrom: `${String(y).padStart(4, '0')}-01-01`, dateTo: today };
    }
    return { dateFrom: today, dateTo: today };
}

/** Return a human-readable fuel product label while keeping raw fuel_type intact. */
function formatFuelProductLabel(fuelType) {
    const trimmed = String(fuelType || '').trim();
    const lower = trimmed.toLowerCase();
    if (!lower) return 'Fuel';
    if (lower === 'petrol' || lower === 'pmg' || lower === 'ms' || lower === 'super') return 'Petrol (PMG)';
    if (lower === 'diesel' || lower === 'hsd') return 'Diesel (HSD)';
    if (lower === 'vpower' || lower === 'v-power' || lower === 'v power') return 'V-Power';
    if (lower === 'hioctane' || lower === 'hi-octane' || lower === 'hobc') return 'Hi-Octane';
    if (lower.includes('mobile') || lower.includes('lube') || lower === 'oil') return 'Mobile Oil';
    return trimmed;
}

/** Execute ordered SQL attempts, falling back gracefully on ER_NO_SUCH_TABLE or ER_BAD_FIELD_ERROR with warning logs. */
async function executeWithFallbacks(attempts, fallbackValue = [], contextLabel = 'ownerDashboard') {
    for (let idx = 0; idx < attempts.length; idx++) {
        const attempt = attempts[idx];
        try {
            const [rows] = await db.execute(attempt.sql, attempt.params || []);
            return Array.isArray(rows) ? rows : fallbackValue;
        } catch (err) {
            if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) {
                console.warn(
                    `[${contextLabel}] Attempt ${idx + 1}/${attempts.length} fell back (${err.code}): ${err.message}`
                );
                continue;
            }
            throw err;
        }
    }
    console.warn(`[${contextLabel}] All ${attempts.length} SQL attempt(s) failed; returning fallback value.`);
    return fallbackValue;
}

/** Build parameterized daily_sales_entries scope filter (exact shift id or date range). */
function buildOwnerEntryScopeFilter(pumpId, dateFrom, dateTo, shiftEntryId = null, dseAlias = 'dse') {
    if (shiftEntryId) {
        return {
            sqlClause: `${dseAlias}.pump_id = ? AND ${dseAlias}.id = ? AND (${dseAlias}.Active = 1 OR ${dseAlias}.Active IS NULL)`,
            params: [pumpId, shiftEntryId]
        };
    }
    const fromStr = formatQueryDateStr(dateFrom);
    const toStr = formatQueryDateStr(dateTo);
    return {
        sqlClause: `${dseAlias}.pump_id = ? AND DATE(${dseAlias}.entry_date) BETWEEN ? AND ? AND (${dseAlias}.Active = 1 OR ${dseAlias}.Active IS NULL)`,
        params: [pumpId, fromStr, toStr]
    };
}

/** Map raw daily_sales_entries.status into Submitted | Draft | Pending. */
function normalizeOwnerEntryStatus(entryRow) {
    if (!entryRow) return 'Pending';
    const raw = String(entryRow.status || '').trim().toLowerCase();
    if (raw === 'submitted' || raw === 'approved') return 'Submitted';
    if (raw === 'draft') return 'Draft';
    return 'Pending';
}

/** Fetch active petrol pumps using schema.sql columns first with fallback if location is absent. */
async function fetchOwnerActivePumps() {
    const rows = await executeWithFallbacks([
        {
            sql: `SELECT id, name, location, NULL AS code
                  FROM petrol_pumps
                  WHERE (Active = 1 OR Active IS NULL)
                  ORDER BY name ASC, id ASC`,
            params: []
        },
        {
            sql: `SELECT id, name, NULL AS location, NULL AS code
                  FROM petrol_pumps
                  WHERE (Active = 1 OR Active IS NULL)
                  ORDER BY name ASC, id ASC`,
            params: []
        }
    ], [], 'fetchOwnerActivePumps');

    return rows.map((row) => ({
        id: Number(row.id),
        name: row.name || `Pump #${row.id}`,
        location: row.location || null,
        code: row.code || null
    }));
}

/** Normalize an explicit YYYY-MM-DD date parameter and verify it is a valid calendar date. */
function normalizeExplicitQueryDate(value) {
    const formatted = formatQueryDateStr(value);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(formatted);
    if (!match) return '';
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
        return '';
    }
    return formatted;
}

/** Resolve selected pumpInfo, normalized period, date window, and optional shift entry metadata. */
async function resolveOwnerPumpAndPeriod(requestedPumpId, rawPeriod, todayStr, explicitDateOrFlag = '') {
    const safeTodayStr = normalizeExplicitQueryDate(todayStr) || getLocalDateStr();
    const explicitDate = typeof explicitDateOrFlag === 'string'
        ? normalizeExplicitQueryDate(explicitDateOrFlag)
        : (explicitDateOrFlag === true ? safeTodayStr : '');
    const pumps = await fetchOwnerActivePumps();
    const parsedReqId = requestedPumpId !== undefined && requestedPumpId !== null && String(requestedPumpId).trim() !== ''
        ? parseInt(String(requestedPumpId).trim(), 10)
        : NaN;

    let pumpInfo = Number.isInteger(parsedReqId) && parsedReqId > 0
        ? (pumps.find((p) => p.id === parsedReqId) || null)
        : null;

    if (!pumpInfo && Number.isInteger(parsedReqId) && parsedReqId > 0) {
        const specificRows = await executeWithFallbacks([
            { sql: `SELECT id, name, location, NULL AS code FROM petrol_pumps WHERE id = ? LIMIT 1`, params: [parsedReqId] },
            { sql: `SELECT id, name, NULL AS location, NULL AS code FROM petrol_pumps WHERE id = ? LIMIT 1`, params: [parsedReqId] }
        ], [], 'resolveOwnerPumpById');
        if (specificRows.length > 0) {
            const row = specificRows[0];
            pumpInfo = {
                id: Number(row.id),
                name: row.name || `Pump #${row.id}`,
                location: row.location || null,
                code: row.code || null
            };
        }
    }

    if (!pumpInfo && pumps.length > 0) {
        pumpInfo = pumps[0];
    }

    const period = normalizeOwnerDashboardPeriod(rawPeriod);
    const pumpId = pumpInfo ? pumpInfo.id : null;

    if (explicitDate) {
        return {
            pumps,
            pumpInfo,
            period,
            dateFrom: explicitDate,
            dateTo: explicitDate,
            isFallbackDate: false,
            shiftEntry: null
        };
    }

    if (period === 'shift' && pumpId) {
        const shiftRows = await executeWithFallbacks([
            {
                sql: `SELECT id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_str, entry_date, status
                      FROM daily_sales_entries
                      WHERE pump_id = ? AND (Active = 1 OR Active IS NULL)
                      ORDER BY DATE(entry_date) DESC, id DESC
                      LIMIT 1`,
                params: [pumpId]
            },
            {
                sql: `SELECT id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_str, entry_date, 'Submitted' AS status
                      FROM daily_sales_entries
                      WHERE pump_id = ? AND (Active = 1 OR Active IS NULL)
                      ORDER BY DATE(entry_date) DESC, id DESC
                      LIMIT 1`,
                params: [pumpId]
            }
        ], [], 'resolveOwnerShiftEntry');

        if (shiftRows.length > 0) {
            const latest = shiftRows[0];
            const entryDateStr = formatQueryDateStr(latest.entry_date_str || latest.entry_date) || safeTodayStr;
            return {
                pumps,
                pumpInfo,
                period,
                dateFrom: entryDateStr,
                dateTo: entryDateStr,
                isFallbackDate: false,
                shiftEntry: {
                    id: Number(latest.id),
                    entry_date: entryDateStr,
                    status: latest.status
                }
            };
        }
        return {
            pumps,
            pumpInfo,
            period,
            dateFrom: safeTodayStr,
            dateTo: safeTodayStr,
            isFallbackDate: false,
            shiftEntry: null
        };
    }

    let anchorDateStr = safeTodayStr;
    let isFallbackDate = false;
    if (period === 'today' && pumpId) {
        const todayRows = await executeWithFallbacks([
            {
                sql: `SELECT id FROM daily_sales_entries
                      WHERE pump_id = ? AND DATE(entry_date) = ? AND (Active = 1 OR Active IS NULL)
                      LIMIT 1`,
                params: [pumpId, safeTodayStr]
            }
        ], [], 'resolveOwnerTodayLocalCheck');

        if (todayRows.length === 0) {
            const prevRows = await executeWithFallbacks([
                {
                    sql: `SELECT DATE_FORMAT(MAX(DATE(entry_date)), '%Y-%m-%d') AS prev_date
                          FROM daily_sales_entries
                          WHERE pump_id = ? AND (Active = 1 OR Active IS NULL) AND DATE(entry_date) < ?`,
                    params: [pumpId, safeTodayStr]
                }
            ], [], 'resolveOwnerTodayPrevDateFallback');
            const prevDate = normalizeExplicitQueryDate(prevRows[0]?.prev_date);
            if (prevDate) {
                anchorDateStr = prevDate;
                isFallbackDate = true;
            }
        }
    }

    const { dateFrom, dateTo } = getOwnerPeriodDateRange(period, anchorDateStr);
    return {
        pumps,
        pumpInfo,
        period,
        dateFrom,
        dateTo,
        isFallbackDate,
        shiftEntry: null
    };
}

/** Normalize fuel rate rows, skipping non-positive rates and deduplicating by fuel_type_id / name. */
function normalizeOwnerFuelRateRows(rows) {
    const seenFuelTypeIds = new Set();
    const seenFuelKeys = new Set();
    const result = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        const ftId = row.fuel_type_id != null ? Number(row.fuel_type_id) : null;
        const fuelType = String(row.fuel_type || '').trim();
        const key = fuelType.toLowerCase();
        const rateVal = round2(row.rate_per_liter);
        if (!fuelType || !(rateVal > 0)) continue;
        if (ftId != null && seenFuelTypeIds.has(ftId)) continue;
        if (ftId == null && seenFuelKeys.has(key)) continue;

        if (ftId != null) seenFuelTypeIds.add(ftId);
        seenFuelKeys.add(key);

        result.push({
            fuel_type: fuelType,
            label: formatFuelProductLabel(fuelType),
            rate_per_liter: rateVal,
            effective_date: formatQueryDateStr(row.effective_date_str || row.effective_date) || null
        });
    }
    return result;
}

/** Fetch latest active fuel rate per fuel product from fuel_rates (supporting rate_per_liter, rate, fuel_type_id, fuel_type). */
async function fetchOwnerFuelRates(pumpId) {
    const rows = await executeWithFallbacks([
        {
            sql: `SELECT
                      ft.id AS fuel_type_id,
                      ft.name AS fuel_type,
                      fr.rate_per_liter AS rate_per_liter,
                      DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                      fr.effective_date
                  FROM fuel_rates fr
                  INNER JOIN fuel_types ft ON fr.fuel_type_id = ft.id
                  LEFT JOIN daily_sales_entries dse ON dse.id = fr.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
                  WHERE (fr.Active = 1 OR fr.Active IS NULL)
                    AND (ft.Active = 1 OR ft.Active IS NULL)
                  ORDER BY (CASE WHEN dse.pump_id = ? THEN 1 ELSE 0 END) DESC, DATE(fr.effective_date) DESC, fr.id DESC`,
            params: [pumpId || 0]
        },
        {
            sql: `SELECT
                      ft.id AS fuel_type_id,
                      ft.name AS fuel_type,
                      fr.rate AS rate_per_liter,
                      DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                      fr.effective_date
                  FROM fuel_rates fr
                  INNER JOIN fuel_types ft ON fr.fuel_type_id = ft.id
                  LEFT JOIN daily_sales_entries dse ON dse.id = fr.daily_entry_id AND (dse.Active = 1 OR dse.Active IS NULL)
                  WHERE (fr.Active = 1 OR fr.Active IS NULL)
                    AND (ft.Active = 1 OR ft.Active IS NULL)
                  ORDER BY (CASE WHEN dse.pump_id = ? THEN 1 ELSE 0 END) DESC, DATE(fr.effective_date) DESC, fr.id DESC`,
            params: [pumpId || 0]
        },
        {
            sql: `SELECT
                      ft.id AS fuel_type_id,
                      ft.name AS fuel_type,
                      fr.rate_per_liter AS rate_per_liter,
                      DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                      fr.effective_date
                  FROM fuel_rates fr
                  INNER JOIN fuel_types ft ON fr.fuel_type_id = ft.id
                  WHERE (fr.Active = 1 OR fr.Active IS NULL)
                    AND (ft.Active = 1 OR ft.Active IS NULL)
                  ORDER BY DATE(fr.effective_date) DESC, fr.id DESC`,
            params: []
        },
        {
            sql: `SELECT
                      ft.id AS fuel_type_id,
                      ft.name AS fuel_type,
                      fr.rate AS rate_per_liter,
                      DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                      fr.effective_date
                  FROM fuel_rates fr
                  INNER JOIN fuel_types ft ON fr.fuel_type_id = ft.id
                  WHERE (fr.active = 1 OR fr.active IS NULL)
                    AND (ft.Active = 1 OR ft.Active IS NULL)
                  ORDER BY DATE(fr.effective_date) DESC, fr.id DESC`,
            params: []
        },
        {
            sql: `SELECT
                      NULL AS fuel_type_id,
                      fr.fuel_type AS fuel_type,
                      fr.rate_per_liter AS rate_per_liter,
                      DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                      fr.effective_date
                  FROM fuel_rates fr
                  WHERE (fr.Active = 1 OR fr.Active IS NULL)
                  ORDER BY DATE(fr.effective_date) DESC, fr.id DESC`,
            params: []
        },
        {
            sql: `SELECT
                      NULL AS fuel_type_id,
                      fr.fuel_type AS fuel_type,
                      fr.rate AS rate_per_liter,
                      DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                      fr.effective_date
                  FROM fuel_rates fr
                  WHERE (fr.active = 1 OR fr.active IS NULL)
                  ORDER BY DATE(fr.effective_date) DESC, fr.id DESC`,
            params: []
        }
    ], [], 'fetchOwnerFuelRates');

    let result = normalizeOwnerFuelRateRows(rows);

    // Handle hybrid migrated schemas where rate_per_liter column exists with 0/NULL while legacy `rate` column holds the value
    if (rows.length > 0 && result.length === 0) {
        const legacyRateRows = await executeWithFallbacks([
            {
                sql: `SELECT
                          ft.id AS fuel_type_id,
                          ft.name AS fuel_type,
                          fr.rate AS rate_per_liter,
                          DATE_FORMAT(fr.effective_date, '%Y-%m-%d') AS effective_date_str,
                          fr.effective_date
                      FROM fuel_rates fr
                      INNER JOIN fuel_types ft ON fr.fuel_type_id = ft.id
                      WHERE (fr.Active = 1 OR fr.Active IS NULL)
                        AND (ft.Active = 1 OR ft.Active IS NULL)
                      ORDER BY DATE(fr.effective_date) DESC, fr.id DESC`,
                params: []
            }
        ], [], 'fetchOwnerFuelRatesLegacyRateFallback');
        result = normalizeOwnerFuelRateRows(legacyRateRows);
    }

    return result;
}

/** Fetch per-nozzle sales, grade breakdown, digital/mechanical meters, and warning flags. */
async function fetchOwnerNozzleSummary(pumpId, scope) {
    const [nozzleRows, activeCountRows] = await Promise.all([
        executeWithFallbacks([
            {
                sql: `SELECT
                          nr.nozzle_id,
                          COALESCE(MAX(n.nozzle_number), nr.nozzle_id) AS nozzle_num,
                          COALESCE(NULLIF(TRIM(MAX(n.nozzle_type)), ''), 'Petrol') AS fuel_type,
                          COALESCE(SUM(nr.total_sold), 0) AS sold_liters,
                          COALESCE(SUM(nr.sales_amount), 0) AS sales_amount,
                          COALESCE(SUM(GREATEST(0, COALESCE(nr.closing_digital_reading, 0) - COALESCE(nr.opening_digital_reading, 0))), 0) AS digital_liters,
                          COALESCE(SUM(CASE
                              WHEN nr.closing_mechanical_reading IS NOT NULL AND nr.opening_mechanical_reading IS NOT NULL
                              THEN GREATEST(0, nr.closing_mechanical_reading - nr.opening_mechanical_reading)
                              ELSE 0
                          END), 0) AS mechanical_liters,
                          SUM(CASE
                              WHEN nr.closing_digital_reading IS NOT NULL AND nr.opening_digital_reading IS NOT NULL
                               AND nr.closing_digital_reading > 0 AND nr.closing_digital_reading < nr.opening_digital_reading
                              THEN 1 ELSE 0
                          END) AS digital_rollback_count,
                          SUM(CASE
                              WHEN nr.closing_mechanical_reading IS NOT NULL AND nr.opening_mechanical_reading IS NOT NULL
                               AND nr.closing_mechanical_reading > 0 AND nr.closing_mechanical_reading < nr.opening_mechanical_reading
                              THEN 1 ELSE 0
                          END) AS mechanical_rollback_count,
                          SUM(CASE
                              WHEN nr.closing_mechanical_reading IS NOT NULL AND nr.opening_mechanical_reading IS NOT NULL
                               AND (nr.closing_mechanical_reading - nr.opening_mechanical_reading) > 0
                               AND ABS(
                                   GREATEST(0, COALESCE(nr.closing_digital_reading, 0) - COALESCE(nr.opening_digital_reading, 0))
                                   - GREATEST(0, nr.closing_mechanical_reading - nr.opening_mechanical_reading)
                               ) > 5
                              THEN 1 ELSE 0
                          END) AS mismatch_count
                      FROM nozzle_readings nr
                      INNER JOIN nozzles n ON nr.nozzle_id = n.id
                      INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                      WHERE ${scope.sqlClause}
                        AND (nr.Active = 1 OR nr.Active IS NULL)
                      GROUP BY nr.nozzle_id
                      ORDER BY nozzle_num ASC, nr.nozzle_id ASC`,
                params: scope.params
            },
            {
                sql: `SELECT
                          nr.nozzle_id,
                          COALESCE(MAX(n.nozzle_number), nr.nozzle_id) AS nozzle_num,
                          COALESCE(NULLIF(TRIM(MAX(n.fuel_type)), ''), 'Petrol') AS fuel_type,
                          COALESCE(SUM(nr.total_sold), 0) AS sold_liters,
                          COALESCE(SUM(nr.sales_amount), 0) AS sales_amount,
                          COALESCE(SUM(GREATEST(0, COALESCE(nr.closing_digital_reading, 0) - COALESCE(nr.opening_digital_reading, 0))), 0) AS digital_liters,
                          0 AS mechanical_liters,
                          0 AS digital_rollback_count,
                          0 AS mechanical_rollback_count,
                          0 AS mismatch_count
                      FROM nozzle_readings nr
                      INNER JOIN nozzles n ON nr.nozzle_id = n.id
                      INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                      WHERE ${scope.sqlClause}
                        AND (nr.Active = 1 OR nr.Active IS NULL)
                      GROUP BY nr.nozzle_id
                      ORDER BY nozzle_num ASC, nr.nozzle_id ASC`,
                params: scope.params
            },
            {
                sql: `SELECT
                          nr.nozzle_id,
                          COALESCE(MAX(n.nozzle_number), nr.nozzle_id) AS nozzle_num,
                          COALESCE(NULLIF(TRIM(MAX(n.nozzle_type)), ''), 'Petrol') AS fuel_type,
                          COALESCE(SUM(nr.total_sold), 0) AS sold_liters,
                          COALESCE(SUM(nr.sales_amount), 0) AS sales_amount,
                          COALESCE(SUM(GREATEST(0, COALESCE(nr.closing_digital_reading, 0) - COALESCE(nr.opening_digital_reading, 0))), 0) AS digital_liters,
                          0 AS mechanical_liters,
                          0 AS digital_rollback_count,
                          0 AS mechanical_rollback_count,
                          0 AS mismatch_count
                      FROM nozzle_readings nr
                      INNER JOIN nozzles n ON nr.nozzle_id = n.id
                      INNER JOIN daily_sales_entries dse ON nr.daily_entry_id = dse.id
                      WHERE ${scope.sqlClause}
                        AND (nr.Active = 1 OR nr.Active IS NULL)
                      GROUP BY nr.nozzle_id
                      ORDER BY nozzle_num ASC, nr.nozzle_id ASC`,
                params: scope.params
            }
        ], [], 'fetchOwnerNozzleSummary'),
        executeWithFallbacks([
            {
                sql: `SELECT COUNT(*) AS cnt
                      FROM nozzles n
                      INNER JOIN machines m ON m.id = n.machine_id AND (m.Active = 1 OR m.Active IS NULL)
                      WHERE m.pump_id = ? AND (n.Active = 1 OR n.Active IS NULL)`,
                params: [pumpId]
            },
            {
                sql: `SELECT COUNT(*) AS cnt
                      FROM nozzles n
                      WHERE n.pump_id = ? AND (n.Active = 1 OR n.Active IS NULL)`,
                params: [pumpId]
            }
        ], [{ cnt: 0 }], 'fetchOwnerActiveNozzleCount')
    ]);

    const gradeMap = new Map();
    let totalFuelLiters = 0;
    let fuelTotal = 0;
    let petrolSales = 0;
    let dieselSales = 0;
    let petrolLiters = 0;
    let dieselLiters = 0;
    let totalDigitalLiters = 0;
    let totalMechanicalLiters = 0;
    let rollbackCount = 0;
    let mismatchNozzleCount = 0;

    for (const row of nozzleRows) {
        const rawFuel = String(row.fuel_type || 'Petrol').trim() || 'Petrol';
        const key = rawFuel.toLowerCase();
        const liters = Number(row.sold_liters) || 0;
        const amount = Number(row.sales_amount) || 0;
        const digitalLiters = Number(row.digital_liters) || 0;
        const mechanicalLiters = Number(row.mechanical_liters) || 0;

        totalFuelLiters += liters;
        fuelTotal += amount;
        totalDigitalLiters += digitalLiters;
        totalMechanicalLiters += mechanicalLiters;
        rollbackCount += (Number(row.digital_rollback_count) || 0) + (Number(row.mechanical_rollback_count) || 0);
        if ((Number(row.mismatch_count) || 0) > 0) {
            mismatchNozzleCount += 1;
        }

        if (key.includes('diesel') || key === 'hsd') {
            dieselSales += amount;
            dieselLiters += liters;
        } else if (key.includes('petrol') || key === 'pmg' || key === 'ms' || key === 'super') {
            petrolSales += amount;
            petrolLiters += liters;
        }

        const existing = gradeMap.get(key) || {
            fuel_type: rawFuel,
            label: formatFuelProductLabel(rawFuel),
            liters: 0,
            amount: 0
        };
        existing.liters += liters;
        existing.amount += amount;
        gradeMap.set(key, existing);
    }

    const gradeBreakdown = Array.from(gradeMap.values())
        .map((item) => ({
            fuel_type: item.fuel_type,
            label: item.label,
            liters: round2(item.liters),
            amount: round2(item.amount)
        }))
        .sort((a, b) => b.amount - a.amount || a.fuel_type.localeCompare(b.fuel_type));

    const roundedDigital = round2(totalDigitalLiters);
    const roundedMechanical = round2(totalMechanicalLiters);
    const meterDiff = round2(Math.abs(roundedDigital - roundedMechanical));
    const hasAggregateMismatch = roundedDigital > 0 && roundedMechanical > 0 && meterDiff > 5;
    const hasNozzleWarning = rollbackCount > 0 || mismatchNozzleCount > 0 || hasAggregateMismatch;

    let nozzleWarningText = null;
    if (rollbackCount > 0) {
        nozzleWarningText = `Meter rollback detected on ${rollbackCount} nozzle reading(s) (closing below opening).`;
    } else if (mismatchNozzleCount > 0 || hasAggregateMismatch) {
        nozzleWarningText = `Digital (${roundedDigital} L) vs Mechanical (${roundedMechanical} L) variance of ${meterDiff} L detected.`;
    }

    return {
        activeNozzleCount: Number(activeCountRows[0]?.cnt) || 0,
        totalDigitalLiters: roundedDigital,
        totalMechanicalLiters: roundedMechanical,
        hasNozzleWarning,
        nozzleWarningText,
        gradeBreakdown,
        salesRow: {
            total_sales: fuelTotal,
            total_fuel_liters: totalFuelLiters,
            petrol_sales: petrolSales,
            diesel_sales: dieselSales,
            petrol_liters: petrolLiters,
            diesel_liters: dieselLiters
        }
    };
}

/** Compute pump-scoped FIFO COGS total and per-product breakdown using gl_journals (single-pump) or inventory_batches weighted avg costs. */
async function fetchOwnerCogsBreakdown(
    pumpId,
    dateFrom,
    dateTo,
    gradeBreakdown,
    lubeSalesLiters,
    totalSalesAmount,
    pumpsCount,
    isShiftScope,
    lubeSalesAmount = 0
) {
    const emptyProductCogs = { petrol: 0, diesel: 0, vpower: 0, lube: 0 };
    if (totalSalesAmount <= 0) {
        return { totalCogs: 0, cogsByProduct: emptyProductCogs };
    }

    const [batchRows, glCogsRows] = await Promise.all([
        executeWithFallbacks([
            {
                sql: `SELECT
                          fuel_type,
                          COALESCE(
                              SUM(CASE WHEN remaining_qty > 0 THEN remaining_qty * cost_per_liter ELSE 0 END)
                              / NULLIF(SUM(CASE WHEN remaining_qty > 0 THEN remaining_qty ELSE 0 END), 0),
                              SUM(original_qty * cost_per_liter) / NULLIF(SUM(original_qty), 0),
                              0
                          ) AS avg_cost_per_liter,
                          COALESCE(
                              NULLIF(SUM(CASE WHEN remaining_qty > 0 THEN remaining_qty ELSE 0 END), 0),
                              SUM(original_qty),
                              0
                          ) AS weight_qty
                      FROM inventory_batches
                      WHERE pump_id = ?
                        AND (Active = 1 OR Active IS NULL)
                        AND DATE(entry_date) <= ?
                      GROUP BY fuel_type`,
                params: [pumpId, dateTo]
            },
            {
                sql: `SELECT
                          fuel_type,
                          COALESCE(
                              SUM(CASE WHEN remaining_qty > 0 THEN remaining_qty * cost_per_liter ELSE 0 END)
                              / NULLIF(SUM(CASE WHEN remaining_qty > 0 THEN remaining_qty ELSE 0 END), 0),
                              SUM(original_qty * cost_per_liter) / NULLIF(SUM(original_qty), 0),
                              0
                          ) AS avg_cost_per_liter
                      FROM inventory_batches
                      WHERE pump_id = ?
                        AND (Active = 1 OR Active IS NULL)
                        AND DATE(entry_date) <= ?
                      GROUP BY fuel_type`,
                params: [pumpId, dateTo]
            }
        ], [], 'fetchOwnerCogsBatches'),
        executeWithFallbacks([
            {
                sql: `SELECT
                          gj.id AS journal_id,
                          gj.description,
                          gj.total_amount,
                          ga.account_code,
                          ga.account_name,
                          COALESCE(gjl.credit, 0) AS credit_amount
                      FROM gl_journals gj
                      LEFT JOIN gl_journal_lines gjl
                        ON gjl.journal_id = gj.id
                       AND gjl.credit > 0
                      LEFT JOIN gl_accounts ga
                        ON ga.id = gjl.account_id
                       AND (ga.statement_group = 'Inventory' OR ga.account_code LIKE '12%')
                      WHERE gj.module_source = 'SALE_COGS'
                        AND DATE(gj.entry_date) BETWEEN ? AND ?`,
                params: [dateFrom, dateTo]
            },
            {
                sql: `SELECT
                          id AS journal_id,
                          description,
                          total_amount
                      FROM gl_journals
                      WHERE module_source = 'SALE_COGS'
                        AND DATE(entry_date) BETWEEN ? AND ?`,
                params: [dateFrom, dateTo]
            },
            {
                sql: `SELECT COALESCE(SUM(total_amount), 0) AS total_cogs
                      FROM gl_journals
                      WHERE module_source = 'SALE_COGS'
                        AND DATE(entry_date) BETWEEN ? AND ?`,
                params: [dateFrom, dateTo]
            }
        ], [{ total_cogs: 0 }], 'fetchOwnerCogsGl')
    ]);

    const costByExactName = new Map();
    const costByNormalizedKey = new Map();
    const weightedByProduct = {
        petrol: { num: 0, den: 0 },
        diesel: { num: 0, den: 0 },
        vpower: { num: 0, den: 0 },
        lube: { num: 0, den: 0 }
    };

    for (const row of batchRows) {
        const avgCost = Number(row.avg_cost_per_liter) || 0;
        if (avgCost <= 0) continue;
        const exactKey = String(row.fuel_type || '').trim().toLowerCase();
        const normKey = normalizeFuelStockTypeKey(row.fuel_type);
        const productKey = normalizeOwnerProductKey(row.fuel_type, null);
        const weightQty = Number(row.weight_qty) > 0 ? Number(row.weight_qty) : 1;

        if (exactKey) costByExactName.set(exactKey, avgCost);
        if (normKey && !costByNormalizedKey.has(normKey)) costByNormalizedKey.set(normKey, avgCost);
        if (productKey && weightedByProduct[productKey]) {
            weightedByProduct[productKey].num += avgCost * weightQty;
            weightedByProduct[productKey].den += weightQty;
        }
    }

    const costByProduct = {
        petrol: weightedByProduct.petrol.den > 0 ? weightedByProduct.petrol.num / weightedByProduct.petrol.den : 0,
        diesel: weightedByProduct.diesel.den > 0 ? weightedByProduct.diesel.num / weightedByProduct.diesel.den : 0,
        vpower: weightedByProduct.vpower.den > 0 ? weightedByProduct.vpower.num / weightedByProduct.vpower.den : 0,
        lube: weightedByProduct.lube.den > 0 ? weightedByProduct.lube.num / weightedByProduct.lube.den : 0
    };

    let batchCogs = 0;
    const batchCogsByProduct = { petrol: 0, diesel: 0, vpower: 0, lube: 0 };
    for (const grade of gradeBreakdown) {
        const liters = Number(grade.liters) || 0;
        if (liters <= 0) continue;
        const exactKey = String(grade.fuel_type || '').trim().toLowerCase();
        const normKey = normalizeFuelStockTypeKey(grade.fuel_type);
        const productKey = normalizeOwnerProductKey(grade.fuel_type, 'petrol');
        const unitCost =
            costByExactName.get(exactKey) ||
            costByProduct[productKey] ||
            costByNormalizedKey.get(normKey) ||
            0;
        if (unitCost > 0) {
            const gradeCogs = liters * unitCost;
            batchCogs += gradeCogs;
            batchCogsByProduct[productKey] += gradeCogs;
        }
    }
    if (lubeSalesLiters > 0) {
        const lubeUnitCost =
            costByExactName.get('mobile oil') ||
            costByExactName.get('lube oil') ||
            costByProduct.lube ||
            costByNormalizedKey.get('mobile_oil') ||
            0;
        if (lubeUnitCost > 0) {
            const lubeCogs = lubeSalesLiters * lubeUnitCost;
            batchCogs += lubeCogs;
            batchCogsByProduct.lube += lubeCogs;
        }
    }
    batchCogs = round2(batchCogs);

    let glSaleCogsRaw = 0;
    const glCogsByProduct = { petrol: 0, diesel: 0, vpower: 0, lube: 0 };
    const glJournalsById = new Map();

    glCogsRows.forEach((row, idx) => {
        if (row.total_cogs !== undefined && row.total_amount === undefined) {
            glSaleCogsRaw += Number(row.total_cogs) || 0;
            return;
        }
        const jKey = row.journal_id != null ? `id:${row.journal_id}` : `row:${idx}`;
        if (!glJournalsById.has(jKey)) {
            glJournalsById.set(jKey, {
                totalAmount: Number(row.total_amount) || 0,
                description: row.description,
                lines: []
            });
        }
        if (row.account_code !== undefined || row.account_name !== undefined || row.credit_amount !== undefined) {
            glJournalsById.get(jKey).lines.push(row);
        }
    });

    for (const journal of glJournalsById.values()) {
        glSaleCogsRaw += journal.totalAmount;
        let attributed = 0;
        for (const line of journal.lines) {
            const creditAmt = Number(line.credit_amount) || 0;
            if (creditAmt <= 0) continue;
            if (!line.account_code && !line.account_name) continue;
            const lineKey = resolveGlInventoryProductKey(line.account_code, line.account_name, journal.description);
            if (lineKey) {
                glCogsByProduct[lineKey] += creditAmt;
                attributed += creditAmt;
            }
        }
        if (attributed <= 0 && journal.totalAmount > 0) {
            const descKey = normalizeOwnerProductKey(journal.description, null);
            if (descKey) {
                glCogsByProduct[descKey] += journal.totalAmount;
            }
        }
    }

    const glSaleCogs = round2(glSaleCogsRaw);

    let totalCogs = 0;
    if (pumpsCount <= 1 && glSaleCogs > 0 && !isShiftScope) {
        totalCogs = glSaleCogs;
    } else if (batchCogs > 0) {
        totalCogs = batchCogs;
    } else if (pumpsCount <= 1 && glSaleCogs > 0) {
        totalCogs = glSaleCogs;
    }

    const cogsByProduct = { petrol: 0, diesel: 0, vpower: 0, lube: 0 };
    for (const { key } of OWNER_PRODUCT_SALES_SCHEMA) {
        if (pumpsCount <= 1 && !isShiftScope && glCogsByProduct[key] > 0) {
            cogsByProduct[key] = round2(glCogsByProduct[key]);
        } else if (batchCogsByProduct[key] > 0) {
            cogsByProduct[key] = round2(batchCogsByProduct[key]);
        } else if (pumpsCount <= 1 && glCogsByProduct[key] > 0) {
            cogsByProduct[key] = round2(glCogsByProduct[key]);
        }
    }

    const totalAttributedGlCogs = round2(
        glCogsByProduct.petrol + glCogsByProduct.diesel + glCogsByProduct.vpower + glCogsByProduct.lube
    );

    if (pumpsCount <= 1 && glSaleCogs > 0 && batchCogs <= 0 && totalAttributedGlCogs <= 0) {
        const revWeights = { petrol: 0, diesel: 0, vpower: 0, lube: 0 };
        const litWeights = { petrol: 0, diesel: 0, vpower: 0, lube: 0 };
        for (const grade of gradeBreakdown) {
            const k = normalizeOwnerProductKey(grade.fuel_type, 'petrol');
            revWeights[k] += Number(grade.amount) || 0;
            litWeights[k] += Number(grade.liters) || 0;
        }
        revWeights.lube += Number(lubeSalesAmount) || 0;
        litWeights.lube += Number(lubeSalesLiters) || 0;

        const activeKeys = OWNER_PRODUCT_SALES_SCHEMA
            .map((item) => item.key)
            .filter((k) => litWeights[k] > 0 || revWeights[k] > 0);
        const totalRevWeight = activeKeys.reduce((sum, k) => sum + revWeights[k], 0);
        const totalLitWeight = activeKeys.reduce((sum, k) => sum + litWeights[k], 0);

        if (activeKeys.length === 1) {
            cogsByProduct[activeKeys[0]] = glSaleCogs;
        } else if (activeKeys.length > 1) {
            let assigned = 0;
            activeKeys.forEach((k, idx) => {
                if (idx === activeKeys.length - 1) {
                    cogsByProduct[k] = round2(Math.max(0, glSaleCogs - assigned));
                } else {
                    const share = totalRevWeight > 0
                        ? (revWeights[k] / totalRevWeight)
                        : (totalLitWeight > 0 ? (litWeights[k] / totalLitWeight) : 0);
                    const part = round2(glSaleCogs * share);
                    cogsByProduct[k] = part;
                    assigned = round2(assigned + part);
                }
            });
        }
    }

    return { totalCogs, cogsByProduct };
}

/** Compute pump-scoped FIFO COGS using gl_journals (single-pump) or inventory_batches average costs. */
async function fetchOwnerCogs(pumpId, dateFrom, dateTo, gradeBreakdown, lubeSalesLiters, totalSalesAmount, pumpsCount, isShiftScope) {
    const result = await fetchOwnerCogsBreakdown(
        pumpId,
        dateFrom,
        dateTo,
        gradeBreakdown,
        lubeSalesLiters,
        totalSalesAmount,
        pumpsCount,
        isShiftScope
    );
    return result.totalCogs;
}

/** Fetch active non-mobile tank reconciliation with dip readings, adjustments, and 7-day cover. */
async function fetchOwnerTankReconciliation(pumpId, dateFrom, dateTo) {
    const { dateFrom: sevenDaysStart } = getOwnerPeriodDateRange('week', dateTo);
    const sold7dScope = buildOwnerEntryScopeFilter(pumpId, sevenDaysStart, dateTo, null, 'dse');

    const [tanks, dipRows, adjRows, sold7dRows] = await Promise.all([
        executeWithFallbacks([
            {
                sql: `SELECT id AS tank_id, tank_number, fuel_type, capacity, current_level, low_alert_level
                      FROM fuel_tanks
                      WHERE pump_id = ?
                        AND (Active = 1 OR Active IS NULL)
                        AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%mobile%'
                        AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%oil%'
                        AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%lube%'
                      ORDER BY fuel_type ASC, tank_number ASC, id ASC`,
                params: [pumpId]
            },
            {
                sql: `SELECT id AS tank_id, tank_number, fuel_type, capacity, current_level, NULL AS low_alert_level
                      FROM fuel_tanks
                      WHERE pump_id = ?
                        AND (Active = 1 OR Active IS NULL)
                        AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%mobile%'
                        AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%oil%'
                        AND LOWER(COALESCE(fuel_type, '')) NOT LIKE '%lube%'
                      ORDER BY fuel_type ASC, tank_number ASC, id ASC`,
                params: [pumpId]
            }
        ], [], 'fetchOwnerFuelTanks'),
        executeWithFallbacks([
            {
                sql: `SELECT
                          pdr.tank_id,
                          pdr.volume_liters,
                          DATE_FORMAT(COALESCE(pdr.reading_time, pdr.CD), '%Y-%m-%d %H:%i:%s') AS dip_reading_time
                      FROM physical_dip_readings pdr
                      INNER JOIN fuel_tanks ft ON ft.id = pdr.tank_id
                      WHERE ft.pump_id = ?
                        AND (pdr.Active = 1 OR pdr.Active IS NULL)
                        AND DATE(COALESCE(pdr.reading_time, pdr.CD)) BETWEEN ? AND ?
                      ORDER BY COALESCE(pdr.reading_time, pdr.CD) DESC, pdr.id DESC`,
                params: [pumpId, dateFrom, dateTo]
            },
            {
                sql: `SELECT
                          pdr.tank_id,
                          pdr.volume_liters,
                          DATE_FORMAT(pdr.CD, '%Y-%m-%d %H:%i:%s') AS dip_reading_time
                      FROM physical_dip_readings pdr
                      INNER JOIN fuel_tanks ft ON ft.id = pdr.tank_id
                      WHERE ft.pump_id = ?
                        AND (pdr.Active = 1 OR pdr.Active IS NULL)
                        AND DATE(pdr.CD) BETWEEN ? AND ?
                      ORDER BY pdr.CD DESC, pdr.id DESC`,
                params: [pumpId, dateFrom, dateTo]
            }
        ], [], 'fetchOwnerDipReadings'),
        executeWithFallbacks([
            {
                sql: `SELECT fta.tank_id, fta.adjustment_value
                      FROM fuel_tank_adjustments fta
                      INNER JOIN fuel_tanks ft ON ft.id = fta.tank_id
                      WHERE ft.pump_id = ?
                        AND (fta.Active = 1 OR fta.Active IS NULL)
                      ORDER BY fta.CD DESC, fta.adjustment_id DESC`,
                params: [pumpId]
            },
            {
                sql: `SELECT fta.tank_id, fta.adjustment_value
                      FROM fuel_tank_adjustments fta
                      INNER JOIN fuel_tanks ft ON ft.id = fta.tank_id
                      WHERE ft.pump_id = ?
                        AND (fta.Active = 1 OR fta.Active IS NULL)
                      ORDER BY fta.CD DESC`,
                params: [pumpId]
            }
        ], [], 'fetchOwnerTankAdjustments'),
        executeWithFallbacks([
            {
                sql: `SELECT
                          n.tank_id,
                          COALESCE(SUM(nr.total_sold), 0) AS sold_7d
                      FROM nozzle_readings nr
                      INNER JOIN nozzles n ON n.id = nr.nozzle_id
                      INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id
                      WHERE ${sold7dScope.sqlClause}
                        AND (nr.Active = 1 OR nr.Active IS NULL)
                      GROUP BY n.tank_id`,
                params: sold7dScope.params
            },
            {
                sql: `SELECT
                          n.fuel_tank_id AS tank_id,
                          COALESCE(SUM(nr.total_sold), 0) AS sold_7d
                      FROM nozzle_readings nr
                      INNER JOIN nozzles n ON n.id = nr.nozzle_id
                      INNER JOIN daily_sales_entries dse ON dse.id = nr.daily_entry_id
                      WHERE ${sold7dScope.sqlClause}
                        AND (nr.Active = 1 OR nr.Active IS NULL)
                      GROUP BY n.fuel_tank_id`,
                params: sold7dScope.params
            }
        ], [], 'fetchOwnerTankSold7d')
    ]);

    const latestDipByTank = new Map();
    for (const row of dipRows) {
        const tid = Number(row.tank_id);
        if (tid && !latestDipByTank.has(tid)) {
            latestDipByTank.set(tid, row);
        }
    }

    const latestAdjByTank = new Map();
    for (const row of adjRows) {
        const tid = Number(row.tank_id);
        if (tid && !latestAdjByTank.has(tid)) {
            latestAdjByTank.set(tid, Number(row.adjustment_value) || 0);
        }
    }

    const sold7dByTank = new Map();
    for (const row of sold7dRows) {
        const tid = Number(row.tank_id);
        if (tid) {
            sold7dByTank.set(tid, Number(row.sold_7d) || 0);
        }
    }

    return tanks.map((tank) => {
        const tankId = Number(tank.tank_id);
        const fuelType = tank.fuel_type || 'Fuel';
        const capacity = round2(tank.capacity);
        const currentStock = round2(tank.current_level);
        const dipRow = latestDipByTank.get(tankId) || null;
        const hasDipReading = Boolean(dipRow);
        const dipStock = hasDipReading ? round2(dipRow.volume_liters) : null;
        const dipReadingTime = hasDipReading ? (dipRow.dip_reading_time || null) : null;
        const fillPct = capacity > 0 ? round2(Math.min(100, Math.max(0, (currentStock / capacity) * 100))) : 0;
        const sold7d = sold7dByTank.get(tankId) || 0;
        const avgDailySold = round2(sold7d / 7);
        const estDaysCover = avgDailySold > 0 ? round2(currentStock / avgDailySold) : null;

        let variance = null;
        let varianceStatus = 'ok';
        if (hasDipReading) {
            variance = round2(dipStock - currentStock);
            const absVar = Math.abs(variance);
            if (absVar > 200) varianceStatus = 'alert';
            else if (absVar > 50) varianceStatus = 'minor';
        }

        const lowAlertLevel = tank.low_alert_level != null ? round2(tank.low_alert_level) : null;
        const effectiveThreshold = lowAlertLevel != null ? lowAlertLevel : LOW_STOCK_THRESHOLD_L;
        const isLowStock = currentStock <= effectiveThreshold;

        return {
            tank_id: tankId,
            tank_number: tank.tank_number != null ? String(tank.tank_number) : String(tankId),
            fuel_type: fuelType,
            label: formatFuelProductLabel(fuelType),
            capacity,
            current_stock: currentStock,
            dip_stock: dipStock,
            has_dip_reading: hasDipReading,
            dip_reading_time: dipReadingTime,
            fill_pct: fillPct,
            avg_daily_sold: avgDailySold,
            est_days_cover: estDaysCover,
            variance,
            variance_status: varianceStatus,
            low_alert_level: lowAlertLevel,
            is_low_stock: isLowStock,
            last_adjustment: round2(latestAdjByTank.get(tankId) || 0)
        };
    });
}

/** Fetch aggregated payment modes (CASH, BANK_CARD, SHELL_CARD, QR_PAY) with schema fallbacks. */
async function fetchOwnerPaymentModes(pumpId, dateFrom, dateTo, shiftEntryId = null) {
    const scope = buildOwnerEntryScopeFilter(pumpId, dateFrom, dateTo, shiftEntryId, 'dse');
    const attempts = [
        {
            sql: `SELECT
                      UPPER(TRIM(dspm.payment_mode)) AS payment_mode,
                      COALESCE(SUM(dspm.amount), 0) AS gross,
                      COALESCE(SUM(dspm.service_charges), 0) AS mdr,
                      COALESCE(SUM(dspm.net_amount), 0) AS net,
                      COALESCE(SUM(COALESCE(dspm.tx_count, 0)), 0) AS tx_count
                  FROM daily_sales_payment_modes dspm
                  INNER JOIN daily_sales_entries dse ON dspm.daily_sale_id = dse.id
                  WHERE ${scope.sqlClause}
                    AND (dspm.active = 1 OR dspm.active IS NULL)
                  GROUP BY UPPER(TRIM(dspm.payment_mode))`,
            params: scope.params
        },
        {
            sql: `SELECT
                      UPPER(TRIM(dspm.payment_mode)) AS payment_mode,
                      COALESCE(SUM(dspm.amount), 0) AS gross,
                      COALESCE(SUM(dspm.service_charges), 0) AS mdr,
                      COALESCE(SUM(dspm.net_amount), 0) AS net,
                      COALESCE(SUM(COALESCE(dspm.tx_count, 0)), 0) AS tx_count
                  FROM daily_sales_payment_modes dspm
                  INNER JOIN daily_sales_entries dse ON dspm.daily_sale_id = dse.id
                  WHERE ${scope.sqlClause}
                    AND (dspm.active = 1 OR dspm.active IS NULL)
                  GROUP BY UPPER(TRIM(dspm.payment_mode))`,
            params: scope.params
        },
        {
            sql: `SELECT
                      UPPER(TRIM(dspm.mode)) AS payment_mode,
                      COALESCE(SUM(dspm.amount), 0) AS gross,
                      0 AS mdr,
                      COALESCE(SUM(dspm.amount), 0) AS net,
                      0 AS tx_count
                  FROM daily_sales_payment_modes dspm
                  INNER JOIN daily_sales_entries dse ON dspm.daily_sale_id = dse.id
                  WHERE ${scope.sqlClause}
                    AND (dspm.active = 1 OR dspm.active IS NULL)
                  GROUP BY UPPER(TRIM(dspm.mode))`,
            params: scope.params
        },
        {
            sql: `SELECT
                      UPPER(TRIM(dspm.mode)) AS payment_mode,
                      COALESCE(SUM(dspm.amount), 0) AS gross,
                      0 AS mdr,
                      COALESCE(SUM(dspm.amount), 0) AS net,
                      0 AS tx_count
                  FROM daily_sales_payment_modes dspm
                  INNER JOIN daily_sales_entries dse ON dspm.daily_sale_id = dse.id
                  WHERE ${scope.sqlClause}
                    AND (dspm.active = 1 OR dspm.active IS NULL)
                  GROUP BY UPPER(TRIM(dspm.mode))`,
            params: scope.params
        },
        shiftEntryId
            ? {
                sql: `SELECT
                          UPPER(TRIM(dspm.payment_mode)) AS payment_mode,
                          COALESCE(SUM(dspm.amount), 0) AS gross,
                          COALESCE(SUM(dspm.service_charges), 0) AS mdr,
                          COALESCE(SUM(dspm.net_amount), 0) AS net,
                          COALESCE(SUM(COALESCE(dspm.tx_count, 0)), 0) AS tx_count
                      FROM daily_sales_payment_modes dspm
                      WHERE dspm.pump_id = ?
                        AND dspm.daily_sale_id = ?
                        AND (dspm.active = 1 OR dspm.active IS NULL)
                      GROUP BY UPPER(TRIM(dspm.payment_mode))`,
                params: [pumpId, shiftEntryId]
            }
            : {
                sql: `SELECT
                          UPPER(TRIM(dspm.payment_mode)) AS payment_mode,
                          COALESCE(SUM(dspm.amount), 0) AS gross,
                          COALESCE(SUM(dspm.service_charges), 0) AS mdr,
                          COALESCE(SUM(dspm.net_amount), 0) AS net,
                          COALESCE(SUM(COALESCE(dspm.tx_count, 0)), 0) AS tx_count
                      FROM daily_sales_payment_modes dspm
                      WHERE dspm.pump_id = ?
                        AND DATE(dspm.entry_date) BETWEEN ? AND ?
                        AND (dspm.active = 1 OR dspm.active IS NULL)
                      GROUP BY UPPER(TRIM(dspm.payment_mode))`,
                params: [pumpId, dateFrom, dateTo]
            }
    ];

    return executeWithFallbacks(attempts, [], 'fetchOwnerPaymentModes');
}

/** Fetch open credit receivables (local + wholesale) for a pump as of dateTo. */
async function fetchOwnerCreditReceivables(pumpId, dateTo, todayStr, periodFrom = dateTo, periodTo = dateTo) {
    const fullSql = `
        SELECT * FROM (
            SELECT
                'local' AS customer_type,
                cs.fuel_station_customer_id AS customer_id,
                COALESCE(fsc.customer_name, 'Unknown') AS customer_name,
                0 AS credit_limit,
                GREATEST(0,
                    CASE
                        WHEN COALESCE(cl.debit_total, 0) > 0
                            THEN COALESCE(cl.debit_total, 0) - GREATEST(COALESCE(cl.credit_total, 0), COALESCE(fscr_local.amount, 0))
                        ELSE COALESCE(SUM(cs.total_amount), 0) - GREATEST(COALESCE(cl.credit_total, 0), COALESCE(fscr_local.amount, 0))
                    END
                ) AS outstanding,
                DATEDIFF(?, MIN(DATE(dse.entry_date))) AS due_since_days
            FROM credit_sales cs
            INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN fuel_station_customer fsc ON cs.fuel_station_customer_id = fsc.customer_id AND (fsc.Active = 1 OR fsc.Active IS NULL)
            LEFT JOIN (
                SELECT customer_id, COALESCE(SUM(debit), 0) AS debit_total, COALESCE(SUM(credit), 0) AS credit_total
                FROM customer_ledger
                WHERE (Active = 1 OR Active IS NULL)
                GROUP BY customer_id
            ) cl ON cs.fuel_station_customer_id = cl.customer_id
            LEFT JOIN (
                SELECT customer_id, COALESCE(SUM(amount), 0) AS amount
                FROM fuel_station_customer_recoveries
                WHERE (Active = 1 OR Active IS NULL)
                GROUP BY customer_id
            ) fscr_local ON cs.fuel_station_customer_id = fscr_local.customer_id
            WHERE dse.pump_id = ?
              AND DATE(dse.entry_date) <= ?
              AND (cs.Active = 1 OR cs.Active IS NULL)
              AND cs.fuel_station_customer_id IS NOT NULL
            GROUP BY cs.fuel_station_customer_id, fsc.customer_name, cl.debit_total, cl.credit_total, fscr_local.amount

            UNION ALL

            SELECT
                'ws' AS customer_type,
                cs.ws_customer_id AS customer_id,
                COALESCE(wc.name, 'Unknown') AS customer_name,
                NULL AS credit_limit,
                GREATEST(0, COALESCE(SUM(cs.total_amount), 0) + COALESCE(wc.Previous_Dues, 0) - COALESCE(wsr.amount, 0)) AS outstanding,
                DATEDIFF(?, MIN(DATE(dse.entry_date))) AS due_since_days
            FROM credit_sales cs
            INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN customers wc ON cs.ws_customer_id = wc.id AND (wc.active = 1 OR wc.active IS NULL)
            LEFT JOIN (
                SELECT ws_customer_id, COALESCE(SUM(amount), 0) AS amount
                FROM fuel_station_customer_recoveries
                WHERE (Active = 1 OR Active IS NULL)
                GROUP BY ws_customer_id
            ) wsr ON cs.ws_customer_id = wsr.ws_customer_id
            WHERE dse.pump_id = ?
              AND DATE(dse.entry_date) <= ?
              AND (cs.Active = 1 OR cs.Active IS NULL)
              AND cs.ws_customer_id IS NOT NULL
            GROUP BY cs.ws_customer_id, wc.name, wc.Previous_Dues, wsr.amount
        ) AS combined
        WHERE outstanding > 0
        ORDER BY outstanding DESC
    `;

    const fullParams = [todayStr, pumpId, dateTo, todayStr, pumpId, dateTo];
    const fallbackCreditSalesOnlySql = `
        SELECT * FROM (
            SELECT
                'local' AS customer_type,
                cs.fuel_station_customer_id AS customer_id,
                COALESCE(fsc.customer_name, 'Unknown') AS customer_name,
                NULL AS credit_limit,
                COALESCE(SUM(COALESCE(cs.remaining_amount, cs.total_amount)), 0) AS outstanding,
                DATEDIFF(?, MIN(DATE(dse.entry_date))) AS due_since_days
            FROM credit_sales cs
            INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN fuel_station_customer fsc ON cs.fuel_station_customer_id = fsc.customer_id
            WHERE dse.pump_id = ?
              AND DATE(dse.entry_date) <= ?
              AND (cs.Active = 1 OR cs.Active IS NULL)
              AND cs.fuel_station_customer_id IS NOT NULL
            GROUP BY cs.fuel_station_customer_id, fsc.customer_name

            UNION ALL

            SELECT
                'ws' AS customer_type,
                cs.ws_customer_id AS customer_id,
                COALESCE(wc.name, 'Unknown') AS customer_name,
                NULL AS credit_limit,
                COALESCE(SUM(COALESCE(cs.remaining_amount, cs.total_amount)), 0) AS outstanding,
                DATEDIFF(?, MIN(DATE(dse.entry_date))) AS due_since_days
            FROM credit_sales cs
            INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
            LEFT JOIN customers wc ON cs.ws_customer_id = wc.id
            WHERE dse.pump_id = ?
              AND DATE(dse.entry_date) <= ?
              AND (cs.Active = 1 OR cs.Active IS NULL)
              AND cs.ws_customer_id IS NOT NULL
            GROUP BY cs.ws_customer_id, wc.name
        ) AS combined
        WHERE outstanding > 0
        ORDER BY outstanding DESC
    `;

    const unifiedRecoveries = buildUnifiedCustomerRecoveriesSubquery(pumpId, periodFrom, periodTo);
    const [rows, recoveryRows] = await Promise.all([
        executeWithFallbacks([
            { sql: fullSql, params: fullParams },
            { sql: fallbackCreditSalesOnlySql, params: fullParams }
        ], [], 'fetchOwnerCreditReceivables'),
        executeWithFallbacks([
            {
                sql: `SELECT
                          CASE WHEN NULLIF(rec.ws_customer_id, 0) IS NOT NULL THEN 'ws' ELSE 'local' END AS customer_type,
                          COALESCE(NULLIF(rec.ws_customer_id, 0), NULLIF(rec.customer_id, 0)) AS customer_id,
                          COALESCE(SUM(COALESCE(rec.amount, 0)), 0) AS paid_amount
                      FROM ${unifiedRecoveries.sql} rec
                      GROUP BY
                          CASE WHEN NULLIF(rec.ws_customer_id, 0) IS NOT NULL THEN 'ws' ELSE 'local' END,
                          COALESCE(NULLIF(rec.ws_customer_id, 0), NULLIF(rec.customer_id, 0))`,
                params: unifiedRecoveries.params
            },
            {
                sql: `SELECT
                          CASE WHEN NULLIF(fscr.ws_customer_id, 0) IS NOT NULL THEN 'ws' ELSE 'local' END AS customer_type,
                          COALESCE(NULLIF(fscr.ws_customer_id, 0), NULLIF(fscr.customer_id, 0)) AS customer_id,
                          COALESCE(SUM(COALESCE(fscr.amount, 0)), 0) AS paid_amount
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                        AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)
                      GROUP BY
                          CASE WHEN NULLIF(fscr.ws_customer_id, 0) IS NOT NULL THEN 'ws' ELSE 'local' END,
                          COALESCE(NULLIF(fscr.ws_customer_id, 0), NULLIF(fscr.customer_id, 0))`,
                params: [pumpId, periodFrom, periodTo]
            },
            {
                sql: `SELECT
                          'local' AS customer_type,
                          fscr.customer_id AS customer_id,
                          COALESCE(SUM(COALESCE(fscr.amount, 0)), 0) AS paid_amount
                      FROM fuel_station_customer_recoveries fscr
                      WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                        AND fscr.station_id = ?
                        AND DATE(fscr.CD) BETWEEN ? AND ?
                        AND fscr.customer_id IS NOT NULL
                      GROUP BY fscr.customer_id`,
                params: [pumpId, periodFrom, periodTo]
            }
        ], [], 'fetchOwnerCreditRecoveries')
    ]);

    const paidByCustomerKey = new Map();
    let rawTotalPaidCredits = 0;
    for (const recRow of recoveryRows) {
        const paid = Number(recRow.paid_amount) || 0;
        rawTotalPaidCredits += paid;
        const cid = Number(recRow.customer_id);
        if (Number.isFinite(cid) && cid > 0) {
            const cType = recRow.customer_type === 'ws' ? 'ws' : 'local';
            const key = `${cType}:${cid}`;
            paidByCustomerKey.set(key, (paidByCustomerKey.get(key) || 0) + paid);
        }
    }
    const totalPaidCredits = round2(rawTotalPaidCredits);

    const customers = rows
        .map((row) => {
            const outstanding = round2(row.outstanding);
            const creditLimit = row.credit_limit != null && Number(row.credit_limit) > 0
                ? round2(row.credit_limit)
                : null;
            const utilizationPct = creditLimit ? round2((outstanding / creditLimit) * 100) : null;
            const dueSinceDays = Number(row.due_since_days) || 0;
            const isOverdue = outstanding > 0 && (dueSinceDays > 30 || (creditLimit !== null && outstanding > creditLimit));
            const customerType = row.customer_type === 'ws' ? 'ws' : 'local';
            const customerId = Number(row.customer_id);
            const paidAmount = round2(paidByCustomerKey.get(`${customerType}:${customerId}`) || 0);

            return {
                customer_id: customerId,
                customer_name: row.customer_name || 'Unknown',
                customer_type: customerType,
                outstanding,
                paidAmount,
                credit_limit: creditLimit,
                utilization_pct: utilizationPct,
                is_overdue: isOverdue
            };
        })
        .filter((c) => c.outstanding > 0);

    return {
        totalCreditReceivables: round2(customers.reduce((sum, c) => sum + c.outstanding, 0)),
        totalPaidCredits,
        overdueCustomerCount: customers.filter((c) => c.is_overdue).length,
        topCreditCustomers: customers.slice(0, 10)
    };
}

/** Fetch active bank account balances from accounts + bank tables. */
async function fetchOwnerBankBalances() {
    const rows = await executeWithFallbacks([
        {
            sql: `SELECT
                      a.ID AS id,
                      COALESCE(b.Name, '') AS bank_name,
                      a.AccountTitle AS account_title,
                      a.AccountNo AS account_no,
                      COALESCE(a.Balance, 0) AS balance
                  FROM accounts a
                  LEFT JOIN bank b ON b.ID = a.BankID
                  WHERE (a.active = 1 OR a.active IS NULL)
                  ORDER BY b.Name ASC, a.AccountTitle ASC, a.ID ASC`,
            params: []
        }
    ], [], 'fetchOwnerBankBalances');

    const bankBalances = rows.map((row) => ({
        id: Number(row.id),
        bank_name: row.bank_name || '',
        account_title: row.account_title || '',
        account_no: row.account_no || '',
        balance: round2(row.balance)
    }));

    return {
        bankBalances,
        totalBankBalance: round2(bankBalances.reduce((sum, b) => sum + b.balance, 0))
    };
}

/** Fetch fuel supplier payables and recent retail fuel purchases as of dateTo. */
async function fetchOwnerSuppliersAndPurchases(dateTo, periodFrom = dateTo, periodTo = dateTo) {
    const [supplierRows, purchaseRows, supplierPaymentRows] = await Promise.all([
        executeWithFallbacks([
            {
                sql: `SELECT
                          fs.id,
                          fs.name,
                          COALESCE(c.name, '') AS company_name,
                          COALESCE(fs.payables_balance, 0) AS payables
                      FROM fuel_suppliers fs
                      LEFT JOIN company c ON fs.company_id = c.id AND (c.Active = 1 OR c.Active IS NULL)
                      WHERE (fs.active = 1 OR fs.active IS NULL)
                      ORDER BY COALESCE(fs.payables_balance, 0) DESC, fs.id DESC`,
                params: []
            },
            {
                sql: `SELECT
                          fs.id,
                          fs.name,
                          '' AS company_name,
                          COALESCE(fs.payables_balance, 0) AS payables
                      FROM fuel_suppliers fs
                      WHERE (fs.active = 1 OR fs.active IS NULL)
                      ORDER BY COALESCE(fs.payables_balance, 0) DESC, fs.id DESC`,
                params: []
            }
        ], [], 'fetchOwnerSuppliers'),
        executeWithFallbacks([
            {
                sql: `SELECT
                          rfp.id,
                          DATE_FORMAT(rfp.entry_date, '%Y-%m-%d') AS entry_date_str,
                          rfp.entry_date,
                          COALESCE(ft.name, 'Fuel') AS fuel_type,
                          COALESCE(rfp.quantity_liters, 0) AS liters,
                          COALESCE(rfp.total_amount, 0) AS total_amount,
                          COALESCE(fs.name, d.name, 'Supplier') AS supplier_name
                      FROM retail_fuel_purchases rfp
                      LEFT JOIN fuel_types ft ON rfp.fuel_type_id = ft.id
                      LEFT JOIN fuel_suppliers fs ON COALESCE(rfp.supplier_id, rfp.fuel_supplier_id) = fs.id
                      LEFT JOIN depo d ON rfp.depo_id = d.id
                      WHERE (rfp.Active = 1 OR rfp.Active IS NULL)
                        AND DATE(rfp.entry_date) <= ?
                      ORDER BY rfp.entry_date DESC, rfp.id DESC
                      LIMIT 10`,
                params: [dateTo]
            },
            {
                sql: `SELECT
                          rfp.id,
                          DATE_FORMAT(rfp.entry_date, '%Y-%m-%d') AS entry_date_str,
                          rfp.entry_date,
                          COALESCE(ft.name, 'Fuel') AS fuel_type,
                          COALESCE(rfp.quantity_liters, 0) AS liters,
                          COALESCE(rfp.total_amount, 0) AS total_amount,
                          COALESCE(d.name, 'Supplier') AS supplier_name
                      FROM retail_fuel_purchases rfp
                      LEFT JOIN fuel_types ft ON rfp.fuel_type_id = ft.id
                      LEFT JOIN depo d ON rfp.depo_id = d.id
                      WHERE (rfp.Active = 1 OR rfp.Active IS NULL)
                        AND DATE(rfp.entry_date) <= ?
                      ORDER BY rfp.entry_date DESC, rfp.id DESC
                      LIMIT 10`,
                params: [dateTo]
            }
        ], [], 'fetchOwnerRecentPurchases'),
        executeWithFallbacks([
            {
                sql: `SELECT
                          fsl.fuel_supplier_id AS supplier_id,
                          COALESCE(SUM(COALESCE(fsl.debit_amount, 0) + GREATEST(COALESCE(fsl.advance_amount, 0), 0)), 0) AS paid_amount
                      FROM fuel_supplier_ledger fsl
                      WHERE fsl.transaction_type = 'PAYMENT'
                        AND (fsl.active = 1 OR fsl.active IS NULL)
                        AND DATE(fsl.entry_date) BETWEEN ? AND ?
                      GROUP BY fsl.fuel_supplier_id`,
                params: [periodFrom, periodTo]
            },
            {
                sql: `SELECT
                          fsl.fuel_supplier_id AS supplier_id,
                          COALESCE(SUM(COALESCE(fsl.debit_amount, 0)), 0) AS paid_amount
                      FROM fuel_supplier_ledger fsl
                      WHERE fsl.transaction_type = 'PAYMENT'
                        AND (fsl.active = 1 OR fsl.active IS NULL)
                        AND DATE(fsl.entry_date) BETWEEN ? AND ?
                      GROUP BY fsl.fuel_supplier_id`,
                params: [periodFrom, periodTo]
            }
        ], [], 'fetchOwnerSupplierPayments')
    ]);

    const paidBySupplierId = new Map();
    let rawTotalPaidToSuppliers = 0;
    for (const payRow of supplierPaymentRows) {
        const paid = Number(payRow.paid_amount) || 0;
        rawTotalPaidToSuppliers += paid;
        const sid = Number(payRow.supplier_id);
        if (Number.isFinite(sid) && sid > 0) {
            paidBySupplierId.set(sid, (paidBySupplierId.get(sid) || 0) + paid);
        }
    }
    const totalPaidToSuppliers = round2(rawTotalPaidToSuppliers);

    const suppliers = supplierRows.map((row) => ({
        id: Number(row.id),
        name: row.name || '',
        company_name: row.company_name || '',
        payables: round2(row.payables),
        paidAmount: round2(paidBySupplierId.get(Number(row.id)) || 0)
    }));

    const totalSupplierPayables = round2(suppliers.reduce((sum, s) => sum + s.payables, 0));

    const recentPurchases = purchaseRows.map((row) => ({
        id: Number(row.id),
        entry_date: formatQueryDateStr(row.entry_date_str || row.entry_date) || null,
        fuel_type: row.fuel_type || 'Fuel',
        liters: round2(row.liters),
        total_amount: round2(row.total_amount),
        supplier_name: row.supplier_name || 'Supplier'
    }));

    return { suppliers, totalSupplierPayables, totalPaidToSuppliers, recentPurchases };
}

/** Generate live actionable exception alerts from tank, entry, nozzle, and credit states. */
function buildOwnerDashboardAlerts({
    pumpId,
    tankReconciliation,
    entryStatus,
    hasNozzleWarning,
    nozzleWarningText,
    overdueCustomerCount
}) {
    const alerts = [];
    const tankRoute = pumpId ? `/pumps/${pumpId}` : '/pumps';

    const missingDipTanks = [];
    for (const tank of tankReconciliation) {
        if (!tank.has_dip_reading) {
            missingDipTanks.push(tank);
        } else if (tank.variance_status === 'alert') {
            const sign = tank.variance > 0 ? '+' : '';
            alerts.push({
                severity: 'danger',
                code: 'TANK_VARIANCE',
                title: `Tank #${tank.tank_number} (${tank.label}) Variance Alert`,
                detail: `Physical dip (${tank.dip_stock} L) differs from book stock (${tank.current_stock} L) by ${sign}${tank.variance} L.`,
                actionRoute: tankRoute
            });
        }

        if (tank.is_low_stock) {
            const threshold = tank.low_alert_level != null ? tank.low_alert_level : LOW_STOCK_THRESHOLD_L;
            const critical = tank.current_stock <= threshold * 0.5 || (tank.est_days_cover != null && tank.est_days_cover < 2);
            alerts.push({
                severity: critical ? 'danger' : 'warning',
                code: 'LOW_STOCK',
                title: `Low Stock: Tank #${tank.tank_number} (${tank.label})`,
                detail: `Current level ${tank.current_stock} L (${tank.fill_pct}%)${tank.est_days_cover != null ? ` — est. ${tank.est_days_cover} days cover` : ''}.`,
                actionRoute: '/retail-fuel-purchase-entry'
            });
        }
    }

    if (missingDipTanks.length > 0) {
        const tankList = missingDipTanks.map((t) => `#${t.tank_number} (${t.label})`).join(', ');
        alerts.push({
            severity: 'warning',
            code: 'MISSING_DIP',
            title: missingDipTanks.length === 1
                ? `Missing Dip: Tank #${missingDipTanks[0].tank_number} (${missingDipTanks[0].label})`
                : `${missingDipTanks.length} Tanks Missing Physical Dip`,
            detail: `No physical dip reading recorded for ${tankList} in the selected period.`,
            actionRoute: tankRoute
        });
    }

    if (entryStatus !== 'Submitted') {
        alerts.push({
            severity: 'warning',
            code: 'PENDING_ENTRY',
            title: `Daily Sales Entry ${entryStatus}`,
            detail: entryStatus === 'Draft'
                ? 'Latest daily sales entry is saved as Draft and awaiting submission.'
                : 'No submitted daily sales entry found for the selected period.',
            actionRoute: '/daily-sales-entry'
        });
    }

    if (hasNozzleWarning && nozzleWarningText) {
        alerts.push({
            severity: 'warning',
            code: 'NOZZLE_WARNING',
            title: 'Nozzle Meter Discrepancy',
            detail: nozzleWarningText,
            actionRoute: '/daily-sales-entry'
        });
    }

    if (overdueCustomerCount > 0) {
        alerts.push({
            severity: 'danger',
            code: 'OVERDUE_CREDIT',
            title: `${overdueCustomerCount} Overdue Credit Customer${overdueCustomerCount > 1 ? 's' : ''}`,
            detail: `${overdueCustomerCount} credit account(s) are past 30 days due or exceeding credit limit.`,
            actionRoute: '/fuel-station-customers'
        });
    }

    const severityRank = { danger: 0, warning: 1, info: 2 };
    alerts.sort((a, b) => (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9));
    return alerts;
}

/**
 * GET /api/getOwnerDashboardSummary?pump_id=<optional>&period=<today|shift|week|month|year>
 * Executive Owner Dashboard endpoint aggregating sales, FIFO gross profit, tank dip reconciliation,
 * shift/cash/digital/bank collections, credit receivables, supplier payables, and live alerts.
 */
exports.getOwnerDashboardSummary = async (req, res) => {
    try {
        const explicitDate = normalizeExplicitQueryDate(req.query.date) || normalizeExplicitQueryDate(req.query.entry_date);
        const todayStr = getLocalDateStr();
        const {
            pumps,
            pumpInfo,
            period,
            dateFrom,
            dateTo,
            isFallbackDate,
            shiftEntry
        } = await resolveOwnerPumpAndPeriod(req.query.pump_id, req.query.period, todayStr, explicitDate);

        const pumpId = pumpInfo ? pumpInfo.id : null;
        const isShiftScope = period === 'shift' && !explicitDate;

        const [todayFuelRates, bankSummary, supplierSummary] = await Promise.all([
            fetchOwnerFuelRates(pumpId),
            fetchOwnerBankBalances(),
            fetchOwnerSuppliersAndPurchases(todayStr, dateFrom, dateTo)
        ]);

        if (!pumpId) {
            return res.status(200).json({
                pumps,
                pumpInfo: null,
                period,
                dateFrom,
                dateTo,
                isFallbackDate: Boolean(isFallbackDate),
                todayFuelRates,
                kpis: {
                    totalSalesAmount: 0,
                    totalFuelLiters: 0,
                    lubeSalesAmount: 0,
                    lubeSalesLiters: 0,
                    totalLubeLiters: 0,
                    totalVolumeLiters: 0,
                    gradeBreakdown: [],
                    grossProfit: 0,
                    grossMarginPct: 0,
                    avgMarginPerLiter: 0,
                    netCashAndDigital: 0,
                    physicalCash: 0,
                    digitalNet: 0,
                    bankTransfers: 0,
                    totalCreditReceivables: 0,
                    overdueCustomerCount: 0,
                    operatingExpensesAndAdvances: 0,
                    dailyExpenses: 0,
                    staffAdvances: 0,
                    pumpAdvances: 0,
                    rentPaid: 0
                },
                productSalesBreakdown: createEmptyOwnerProductSalesBreakdown(),
                tankReconciliation: [],
                shiftAndCollections: {
                    entryStatus: 'Pending',
                    latestEntryId: null,
                    latestEntryDate: null,
                    activeNozzleCount: 0,
                    totalDigitalLiters: 0,
                    totalMechanicalLiters: 0,
                    hasNozzleWarning: false,
                    nozzleWarningText: null,
                    paymentModes: OWNER_PAYMENT_MODE_ORDER.map((mode) => ({
                        mode,
                        label: OWNER_PAYMENT_MODE_LABELS[mode],
                        gross: 0,
                        mdr: 0,
                        net: 0,
                        txCount: 0
                    })),
                    cashMovement: {
                        openingCash: 0,
                        cashCollected: 0,
                        otherIncome: 0,
                        cashRecoveries: 0,
                        pumpAdvanceReceived: 0,
                        cashOutflows: 0,
                        expectedCashInHand: 0,
                        recordedCashInHand: 0,
                        variance: 0
                    },
                    bankBalances: bankSummary.bankBalances,
                    totalBankBalance: bankSummary.totalBankBalance
                },
                receivablesAndPayables: {
                    topCreditCustomers: [],
                    totalPaidCredits: 0,
                    totalSupplierPayables: supplierSummary.totalSupplierPayables,
                    totalPaidToSuppliers: 0,
                    suppliers: supplierSummary.suppliers,
                    recentPurchases: supplierSummary.recentPurchases
                },
                alerts: []
            });
        }

        const shiftEntryId = isShiftScope && shiftEntry ? shiftEntry.id : null;
        const scope = buildOwnerEntryScopeFilter(pumpId, dateFrom, dateTo, shiftEntryId, 'dse');

        const [
            nozzleSummary,
            mobileOilRows,
            creditSalesRows,
            latestEntryRows,
            paymentModeRows,
            cashMgmtRows,
            dailyExpensesRows,
            staffAdvanceRows,
            pumpAdvanceRows,
            pumpAdvanceReceivedRows,
            bankTransferRows,
            cashOutflowNetRows,
            cashOutflowOwnerRows,
            cashRecoveriesRows,
            rentPaidRows,
            tankReconciliation,
            lubeOilStockRows,
            receivablesSummary,
            cashSupplierPaymentsRows,
            tankReturnRows
        ] = await Promise.all([
            fetchOwnerNozzleSummary(pumpId, scope),
            executeWithFallbacks([
                {
                    sql: `SELECT
                              COALESCE(SUM(mo.total_amount), 0) AS total_amount,
                              COALESCE(SUM(mo.liters_sold), 0) AS liters_sold
                          FROM mobile_oil_cash_sales mo
                          INNER JOIN daily_sales_entries dse ON mo.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (mo.Active = 1 OR mo.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total_amount: 0, liters_sold: 0 }], 'fetchOwnerMobileOilSales'),
            executeWithFallbacks([
                {
                    sql: `SELECT
                              COALESCE(SUM(cs.total_amount), 0) AS total,
                              COALESCE(SUM(cs.quantity_liters), 0) AS total_liters,
                              COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' THEN cs.total_amount ELSE 0 END), 0) AS specific_credit_total,
                              COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' AND (LOWER(COALESCE(cs.fuel_type, '')) LIKE '%diesel%' OR LOWER(COALESCE(cs.fuel_type, '')) = 'hsd') THEN cs.quantity_liters ELSE 0 END), 0) AS specific_diesel_liters,
                              COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' AND (LOWER(COALESCE(cs.fuel_type, '')) LIKE '%mobile%' OR LOWER(COALESCE(cs.fuel_type, '')) LIKE '%oil%' OR LOWER(COALESCE(cs.fuel_type, '')) LIKE '%lube%') THEN cs.quantity_liters ELSE 0 END), 0) AS specific_mobile_oil_liters,
                              COALESCE(SUM(CASE WHEN LOWER(COALESCE(cs.price_type, 'Regular')) = 'specific' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%diesel%' AND LOWER(COALESCE(cs.fuel_type, '')) != 'hsd' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%mobile%' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%oil%' AND LOWER(COALESCE(cs.fuel_type, '')) NOT LIKE '%lube%' THEN cs.quantity_liters ELSE 0 END), 0) AS specific_petrol_liters
                          FROM credit_sales cs
                          INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (cs.Active = 1 OR cs.Active IS NULL)`,
                    params: scope.params
                },
                {
                    sql: `SELECT
                              COALESCE(SUM(cs.total_amount), 0) AS total,
                              COALESCE(SUM(cs.quantity_liters), 0) AS total_liters
                          FROM credit_sales cs
                          INNER JOIN daily_sales_entries dse ON cs.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (cs.Active = 1 OR cs.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total: 0, total_liters: 0 }], 'fetchOwnerCreditSales'),
            shiftEntry ? Promise.resolve([shiftEntry]) : executeWithFallbacks([
                {
                    sql: `SELECT id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_str, entry_date, status
                          FROM daily_sales_entries dse
                          WHERE ${scope.sqlClause}
                          ORDER BY DATE(dse.entry_date) DESC, dse.id DESC
                          LIMIT 1`,
                    params: scope.params
                },
                {
                    sql: `SELECT id, DATE_FORMAT(entry_date, '%Y-%m-%d') AS entry_date_str, entry_date, 'Submitted' AS status
                          FROM daily_sales_entries dse
                          WHERE ${scope.sqlClause}
                          ORDER BY DATE(dse.entry_date) DESC, dse.id DESC
                          LIMIT 1`,
                    params: scope.params
                }
            ], [], 'fetchOwnerLatestEntry'),
            fetchOwnerPaymentModes(pumpId, dateFrom, dateTo, shiftEntryId),
            executeWithFallbacks([
                {
                    sql: `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day, COALESCE(cm.other_income, 0) AS other_income
                          FROM cash_management cm
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (cm.Active = 1 OR cm.Active IS NULL)
                          ORDER BY DATE(dse.entry_date) DESC, cm.id DESC`,
                    params: scope.params
                },
                {
                    sql: `SELECT cm.final_cash_in_hand, cm.cash_from_previous_day, 0 AS other_income
                          FROM cash_management cm
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (cm.Active = 1 OR cm.Active IS NULL)
                          ORDER BY DATE(dse.entry_date) DESC, cm.id DESC`,
                    params: scope.params
                }
            ], [], 'fetchOwnerCashManagement'),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(de.amount), 0) AS total
                          FROM daily_expenses de
                          INNER JOIN cash_management cm ON de.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (de.Active = 1 OR de.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total: 0 }], 'fetchOwnerDailyExpenses'),
            executeWithFallbacks([
                {
                    sql: `SELECT
                              COALESCE(SUM(sas.debit), 0) AS debit_total,
                              COALESCE(SUM(sas.credit), 0) AS credit_total
                          FROM staff_advance_salary sas
                          INNER JOIN cash_management cm ON sas.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (sas.Active = 1 OR sas.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ debit_total: 0, credit_total: 0 }], 'fetchOwnerStaffAdvances'),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(pa.amount), 0) AS total
                          FROM pump_advance pa
                          INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (pa.Active = 1 OR pa.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total: 0 }], 'fetchOwnerPumpAdvances'),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(pa.amount), 0) AS total
                          FROM pump_advance pa
                          INNER JOIN cash_management cm ON pa.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id AND (dse.Active = 1 OR dse.Active IS NULL)
                          WHERE pa.pump_id = ?
                            AND DATE(dse.entry_date) BETWEEN ? AND ?
                            AND (pa.pump_advance_adjusted = 1 OR pa.pump_advance_adjusted = '1')
                            AND (pa.Active = 1 OR pa.Active IS NULL)`,
                    params: [pumpId, dateFrom, dateTo]
                }
            ], [{ total: 0 }], 'fetchOwnerPumpAdvanceReceived'),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(co.amount), 0) AS total
                          FROM ${CASH_OUTFLOW_TABLES.bank} co
                          INNER JOIN cash_management cm ON co.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (co.Active = 1 OR co.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total: 0 }], 'fetchOwnerBankTransfers'),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(co.amount), 0) AS total
                          FROM ${CASH_OUTFLOW_TABLES.net} co
                          INNER JOIN cash_management cm ON co.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (co.Active = 1 OR co.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total: 0 }], 'fetchOwnerCashOutflowNet'),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(co.amount), 0) AS total
                          FROM ${CASH_OUTFLOW_TABLES.owner} co
                          INNER JOIN cash_management cm ON co.cash_management_id = cm.id AND (cm.Active = 1 OR cm.Active IS NULL)
                          INNER JOIN daily_sales_entries dse ON cm.daily_entry_id = dse.id
                          WHERE ${scope.sqlClause}
                            AND (co.Active = 1 OR co.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total: 0 }], 'fetchOwnerCashOutflowOwner'),
            (() => {
                const unifiedOwner = buildUnifiedCustomerRecoveriesSubquery(pumpId, dateFrom, dateTo);
                const ownerRecCashPred = sqlCashModePredicate("COALESCE(rec.payment_mode, 'cash')");
                return executeWithFallbacks([
                    {
                        sql: `SELECT COALESCE(SUM(CASE WHEN ${ownerRecCashPred} THEN rec.amount ELSE 0 END), 0) AS total
                              FROM ${unifiedOwner.sql} rec`,
                        params: unifiedOwner.params
                    },
                    {
                        sql: `SELECT COALESCE(SUM(fscr.amount), 0) AS total
                              FROM fuel_station_customer_recoveries fscr
                              WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                                AND fscr.station_id = ?
                                AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                                AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)
                                AND LOWER(TRIM(COALESCE(fscr.payment_mode, 'cash'))) IN ('cash', 'cash_in_hand', 'cash in hand', '')`,
                        params: [pumpId, dateFrom, dateTo]
                    },
                    {
                        sql: `SELECT COALESCE(SUM(fscr.amount), 0) AS total
                              FROM fuel_station_customer_recoveries fscr
                              WHERE (fscr.Active = 1 OR fscr.Active IS NULL)
                                AND fscr.station_id = ?
                                AND DATE(fscr.recovery_date) BETWEEN ? AND ?
                                AND (fscr.customer_id IS NOT NULL OR fscr.ws_customer_id IS NOT NULL)`,
                        params: [pumpId, dateFrom, dateTo]
                    }
                ], [{ total: 0 }], 'fetchOwnerCashRecoveries');
            })(),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(vr.total_rent), 0) AS total
                          FROM vehicle_rent vr
                          WHERE (vr.Active = 1 OR vr.Active IS NULL)
                            AND DATE(vr.CD) BETWEEN ? AND ?
                            AND EXISTS (
                                SELECT 1 FROM pol_sale ps
                                WHERE ps.trip_id = vr.trip_id
                                  AND (ps.Active = 1 OR ps.Active IS NULL)
                                  AND (ps.pump_id = ? OR ps.client_id = ?)
                            )`,
                    params: [dateFrom, dateTo, pumpId, pumpId]
                },
                {
                    sql: `SELECT COALESCE(SUM(vr.total_rent), 0) AS total
                          FROM vehicle_rent vr
                          WHERE (vr.Active = 1 OR vr.Active IS NULL)
                            AND DATE(vr.CD) BETWEEN ? AND ?
                            AND EXISTS (
                                SELECT 1 FROM pol_sale ps
                                WHERE ps.trip_id = vr.trip_id
                                  AND (ps.Active = 1 OR ps.Active IS NULL)
                                  AND ps.client_id = ?
                            )`,
                    params: [dateFrom, dateTo, pumpId]
                }
            ], [{ total: 0 }], 'fetchOwnerRentPaid'),
            fetchOwnerTankReconciliation(
                pumpId,
                (explicitDate || isFallbackDate || isShiftScope) ? todayStr : dateFrom,
                todayStr
            ),
            executeWithFallbacks([
                {
                    sql: `SELECT
                              COALESCE(SUM(ib.remaining_qty), 0) AS remaining_liters,
                              COALESCE(SUM(ib.remaining_qty * COALESCE(ib.cost_per_liter, 0)), 0) AS stock_valuation,
                              COUNT(*) AS batch_count
                          FROM inventory_batches ib
                          WHERE ib.pump_id = ?
                            AND ib.remaining_qty > 0
                            AND (LOWER(TRIM(COALESCE(ib.fuel_type, ''))) LIKE '%mobile%' OR LOWER(TRIM(COALESCE(ib.fuel_type, ''))) LIKE '%lube%')`,
                    params: [pumpId]
                },
                {
                    sql: `SELECT
                              COALESCE(SUM(ft.current_level), 0) AS remaining_liters,
                              0 AS stock_valuation,
                              COUNT(*) AS batch_count
                          FROM fuel_tanks ft
                          WHERE ft.pump_id = ?
                            AND (ft.Active = 1 OR ft.Active IS NULL)
                            AND LOWER(TRIM(COALESCE(ft.fuel_type, ''))) = 'mobile oil'`,
                    params: [pumpId]
                }
            ], [{ remaining_liters: 0, stock_valuation: 0, batch_count: 0 }], 'fetchOwnerLubeOilStock'),
            fetchOwnerCreditReceivables(pumpId, todayStr, todayStr, dateFrom, dateTo),
            executeWithFallbacks([
                {
                    sql: `SELECT COALESCE(SUM(COALESCE(fsl.debit_amount, 0) + GREATEST(COALESCE(fsl.advance_amount, 0), 0)), 0) AS total
                          FROM fuel_supplier_ledger fsl
                          INNER JOIN daily_sales_entries dse
                            ON (fsl.reference_type = 'DAILY_SALES_ENTRY' AND fsl.reference_id = dse.id)
                          WHERE ${scope.sqlClause}
                            AND fsl.transaction_type = 'PAYMENT'
                            AND (fsl.active = 1 OR fsl.active IS NULL)
                            AND LOWER(TRIM(COALESCE(fsl.payment_mode, ''))) = 'daily sales cash'`,
                    params: scope.params
                },
                {
                    sql: `SELECT COALESCE(SUM(COALESCE(fsl.debit_amount, 0) + GREATEST(COALESCE(fsl.advance_amount, 0), 0)), 0) AS total
                          FROM fuel_supplier_ledger fsl
                          INNER JOIN daily_sales_entries dse
                            ON (fsl.reference_type = 'DAILY_SALES_ENTRY' AND fsl.reference_id = dse.id)
                          WHERE ${scope.sqlClause}
                            AND fsl.transaction_type = 'PAYMENT'
                            AND (fsl.active = 1 OR fsl.active IS NULL)
                            AND LOWER(TRIM(COALESCE(fsl.payment_mode, ''))) = 'daily sales cash'`,
                    params: scope.params
                }
            ], [{ total: 0 }], 'fetchOwnerCashSupplierPayments'),
            executeWithFallbacks([
                {
                    sql: `SELECT
                              COALESCE(SUM(tr.liters_returned), 0) AS total_returned,
                              COALESCE(SUM(CASE WHEN LOWER(COALESCE(n.nozzle_type, '')) LIKE '%petrol%' OR LOWER(TRIM(COALESCE(n.nozzle_type, ''))) IN ('pmg', 'ms', 'super') THEN tr.liters_returned ELSE 0 END), 0) AS petrol_returned,
                              COALESCE(SUM(CASE WHEN LOWER(COALESCE(n.nozzle_type, '')) LIKE '%diesel%' OR LOWER(TRIM(COALESCE(n.nozzle_type, ''))) = 'hsd' THEN tr.liters_returned ELSE 0 END), 0) AS diesel_returned
                          FROM tank_returns tr
                          INNER JOIN daily_sales_entries dse ON tr.daily_entry_id = dse.id
                          LEFT JOIN nozzles n ON tr.nozzle_id = n.id
                          WHERE ${scope.sqlClause}
                            AND (tr.Active = 1 OR tr.Active IS NULL)`,
                    params: scope.params
                }
            ], [{ total_returned: 0, petrol_returned: 0, diesel_returned: 0 }], 'fetchOwnerTankReturns')
        ]);

        const mobileOilRow = mobileOilRows[0] || {};
        const creditSalesRow = creditSalesRows[0] || {};
        const tankReturnRow = tankReturnRows[0] || { total_returned: 0, petrol_returned: 0, diesel_returned: 0 };
        const adjustedSales = calculateAdjustedSalesTotals(
            nozzleSummary.salesRow,
            mobileOilRow,
            creditSalesRow,
            tankReturnRow
        );

        const totalSalesAmount = round2(adjustedSales.todayTotalSales);
        const totalFuelLiters = round2(nozzleSummary.salesRow.total_fuel_liters);
        const lubeSalesAmount = round2(adjustedSales.mobileOilSales);
        const lubeSalesLiters = round2(adjustedSales.mobileOilLiters);
        const totalLubeLiters = lubeSalesLiters;
        const totalVolumeLiters = round2(totalFuelLiters + lubeSalesLiters);

        const { totalCogs: resolvedCogs, cogsByProduct } = await fetchOwnerCogsBreakdown(
            pumpId,
            dateFrom,
            dateTo,
            nozzleSummary.gradeBreakdown,
            lubeSalesLiters,
            totalSalesAmount,
            pumps.length,
            isShiftScope,
            lubeSalesAmount
        );
        const productSalesBreakdown = buildOwnerProductSalesBreakdown({
            gradeBreakdown: nozzleSummary.gradeBreakdown,
            lubeSalesLiters,
            lubeSalesAmount,
            cogsByProduct
        });
        const grossProfit = (totalSalesAmount > 0 && resolvedCogs > 0)
            ? round2(Math.max(0, totalSalesAmount - resolvedCogs))
            : 0;
        const grossMarginPct = totalSalesAmount > 0
            ? round2(Math.min(100, Math.max(0, (grossProfit / totalSalesAmount) * 100)))
            : 0;
        const totalSoldLitersAll = totalFuelLiters + lubeSalesLiters;
        const avgMarginPerLiter = totalSoldLitersAll > 0
            ? round2(grossProfit / totalSoldLitersAll)
            : 0;

        // Payment modes & Cash / Digital collections
        const pmByCode = new Map();
        for (const row of paymentModeRows) {
            const code = String(row.payment_mode || '').trim().toUpperCase();
            if (!code) continue;
            const gross = round2(row.gross);
            const mdr = round2(row.mdr);
            const rawNet = Number(row.net);
            const net = (Number.isFinite(rawNet) && (rawNet > 0 || gross === 0)) ? round2(rawNet) : round2(Math.max(0, gross - mdr));
            pmByCode.set(code, {
                mode: code,
                label: OWNER_PAYMENT_MODE_LABELS[code] || code,
                gross,
                mdr,
                net,
                txCount: Number(row.tx_count) || 0
            });
        }

        const rawDigitalGross =
            (Number(pmByCode.get('BANK_CARD')?.gross) || 0) +
            (Number(pmByCode.get('SHELL_CARD')?.gross) || 0) +
            (Number(pmByCode.get('QR_PAY')?.gross) || 0);
        const digitalGross = round2(rawDigitalGross);
        const digitalNet = round2(
            (pmByCode.get('BANK_CARD')?.net || 0) +
            (pmByCode.get('SHELL_CARD')?.net || 0) +
            (pmByCode.get('QR_PAY')?.net || 0)
        );
        const rawGovtSubsidyGross = Number(pmByCode.get('GOVT_SUBSIDY')?.gross) || 0;
        const rawPhysicalCash = Math.max(0, adjustedSales.cashSales - rawDigitalGross - rawGovtSubsidyGross);
        const physicalCash = round2(rawPhysicalCash);
        const netCashAndDigital = round2(physicalCash + digitalNet);

        const cashModeEntry = pmByCode.get('CASH');
        const effectiveCashGross = physicalCash > 0 ? physicalCash : (cashModeEntry?.gross || 0);
        const paymentModes = OWNER_PAYMENT_MODE_ORDER.map((mode) => {
            if (mode === 'CASH') {
                return {
                    mode: 'CASH',
                    label: OWNER_PAYMENT_MODE_LABELS.CASH,
                    gross: effectiveCashGross,
                    mdr: 0,
                    net: effectiveCashGross,
                    txCount: cashModeEntry?.txCount || 0
                };
            }
            const existing = pmByCode.get(mode);
            return existing || {
                mode,
                label: OWNER_PAYMENT_MODE_LABELS[mode],
                gross: 0,
                mdr: 0,
                net: 0,
                txCount: 0
            };
        });

        const dailyExpenses = round2(dailyExpensesRows[0]?.total);
        const staffAdvances = round2(staffAdvanceRows[0]?.debit_total);
        const staffAdvanceRecovery = round2(staffAdvanceRows[0]?.credit_total);
        const pumpAdvances = round2(pumpAdvanceRows[0]?.total);
        const bankTransfers = round2(bankTransferRows[0]?.total);
        const cashOutflowNet = round2(cashOutflowNetRows[0]?.total);
        const cashOutflowOwner = round2(cashOutflowOwnerRows[0]?.total);
        const rentPaid = round2(rentPaidRows[0]?.total);
        const operatingExpensesAndAdvances = round2(dailyExpenses + staffAdvances + pumpAdvances + rentPaid);

        // Cash movement summary
        let rawOpeningCash = 0;
        let rawRecordedCashInHand = 0;
        if (cashMgmtRows.length > 0) {
            if (dateFrom === dateTo) {
                const singleCash = resolveSingleDateCashSummary(cashMgmtRows);
                rawOpeningCash = Number(singleCash.previousDayCash) || 0;
                rawRecordedCashInHand = Number(singleCash.cashInHand) || 0;
            } else {
                // cashMgmtRows is ordered newest-first
                rawOpeningCash = Number(cashMgmtRows[cashMgmtRows.length - 1]?.cash_from_previous_day) || 0;
                rawRecordedCashInHand = Number(cashMgmtRows[0]?.final_cash_in_hand) || 0;
            }
        }
        const openingCash = round2(rawOpeningCash);
        const recordedCashInHand = round2(rawRecordedCashInHand);
        const rawOtherIncome = cashMgmtRows.reduce((sum, row) => sum + (Number(row?.other_income) || 0), 0);
        const otherIncome = round2(rawOtherIncome);
        const rawCashCustomerRecoveries = Number(cashRecoveriesRows[0]?.total) || 0;
        const rawStaffAdvanceRecovery = Number(staffAdvanceRows[0]?.credit_total) || 0;
        const rawCashRecoveries = rawCashCustomerRecoveries + rawStaffAdvanceRecovery;
        const cashRecoveries = round2(rawCashRecoveries);
        const rawPumpAdvanceReceived = Number(pumpAdvanceReceivedRows[0]?.total) || 0;
        const pumpAdvanceReceived = round2(rawPumpAdvanceReceived);
        const rawCashSupplierPayments = Number(cashSupplierPaymentsRows[0]?.total) || 0;
        const cashSupplierPayments = round2(rawCashSupplierPayments);
        const rawCashOutflows =
            (Number(dailyExpensesRows[0]?.total) || 0) +
            (Number(staffAdvanceRows[0]?.debit_total) || 0) +
            (Number(pumpAdvanceRows[0]?.total) || 0) +
            (Number(bankTransferRows[0]?.total) || 0) +
            (Number(cashOutflowNetRows[0]?.total) || 0) +
            (Number(cashOutflowOwnerRows[0]?.total) || 0) +
            rawCashSupplierPayments;
        const cashOutflows = round2(rawCashOutflows);
        const expectedCashInHand = round2(
            rawOpeningCash + rawPhysicalCash + rawOtherIncome + rawCashRecoveries + rawPumpAdvanceReceived - rawCashOutflows
        );
        const variance = round2(recordedCashInHand - expectedCashInHand);

        const latestEntryRow = latestEntryRows[0] || null;
        const entryStatus = normalizeOwnerEntryStatus(latestEntryRow);
        const latestEntryId = latestEntryRow ? Number(latestEntryRow.id) : null;
        const latestEntryDate = latestEntryRow
            ? (formatQueryDateStr(latestEntryRow.entry_date_str || latestEntryRow.entry_date) || null)
            : null;

        const alerts = buildOwnerDashboardAlerts({
            pumpId,
            tankReconciliation,
            entryStatus,
            hasNozzleWarning: nozzleSummary.hasNozzleWarning,
            nozzleWarningText: nozzleSummary.nozzleWarningText,
            overdueCustomerCount: receivablesSummary.overdueCustomerCount
        });

        return res.status(200).json({
            pumps,
            pumpInfo,
            period,
            dateFrom,
            dateTo,
            isFallbackDate: Boolean(isFallbackDate),
            todayFuelRates,
            kpis: {
                totalSalesAmount,
                totalFuelLiters,
                lubeSalesAmount,
                lubeSalesLiters,
                totalLubeLiters,
                totalVolumeLiters,
                gradeBreakdown: nozzleSummary.gradeBreakdown,
                grossProfit,
                grossMarginPct,
                avgMarginPerLiter,
                netCashAndDigital,
                physicalCash,
                digitalNet,
                bankTransfers,
                totalCreditReceivables: receivablesSummary.totalCreditReceivables,
                overdueCustomerCount: receivablesSummary.overdueCustomerCount,
                operatingExpensesAndAdvances,
                dailyExpenses,
                staffAdvances,
                pumpAdvances,
                rentPaid
            },
            productSalesBreakdown,
            tankReconciliation,
            lubeOilStock: {
                remainingLiters: round2(lubeOilStockRows[0]?.remaining_liters || 0),
                stockValuationPkr: round2(lubeOilStockRows[0]?.stock_valuation || 0),
                periodSoldLiters: lubeSalesLiters,
                periodSalesPkr: lubeSalesAmount,
                batchCount: parseInt(lubeOilStockRows[0]?.batch_count, 10) || 0
            },
            shiftAndCollections: {
                entryStatus,
                latestEntryId,
                latestEntryDate,
                activeNozzleCount: nozzleSummary.activeNozzleCount,
                totalDigitalLiters: nozzleSummary.totalDigitalLiters,
                totalMechanicalLiters: nozzleSummary.totalMechanicalLiters,
                hasNozzleWarning: nozzleSummary.hasNozzleWarning,
                nozzleWarningText: nozzleSummary.nozzleWarningText,
                paymentModes,
                govtSubsidy: {
                    gross: round2(rawGovtSubsidyGross),
                    net: round2(pmByCode.get('GOVT_SUBSIDY')?.net || rawGovtSubsidyGross)
                },
                cashMovement: {
                    openingCash,
                    cashCollected: physicalCash,
                    otherIncome,
                    cashRecoveries,
                    pumpAdvanceReceived,
                    cashOutflows,
                    expectedCashInHand,
                    recordedCashInHand,
                    variance
                },
                bankBalances: bankSummary.bankBalances,
                totalBankBalance: bankSummary.totalBankBalance
            },
            receivablesAndPayables: {
                topCreditCustomers: receivablesSummary.topCreditCustomers,
                totalPaidCredits: receivablesSummary.totalPaidCredits,
                totalSupplierPayables: supplierSummary.totalSupplierPayables,
                totalPaidToSuppliers: supplierSummary.totalPaidToSuppliers,
                suppliers: supplierSummary.suppliers,
                recentPurchases: supplierSummary.recentPurchases
            },
            alerts
        });
    } catch (err) {
        console.error('Error in getOwnerDashboardSummary:', err);
        return res.status(500).json({ message: 'Failed to fetch owner dashboard summary', error: err.message });
    }
};

exports._fuelStockHelpers = {
    normalizeFuelStockTypeKey,
    fetchFuelStockRows,
    fetchMobileOilPurchasesForDateRange,
    fetchInventoryBatchPurchasesByFuelType,
    fetchRetailFuelPurchasesByFuelType,
    fetchLiveMobileOilStockForPump,
    fetchMobileOilInventoryBatchSummary,
    reconcileFuelStockRows
};
