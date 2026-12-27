const db = require('../models/db');

function resolveAuditUser(req) {
    const b = req.body || {};
    return b.MB || b.CB || b.userName || b.username || b.UserName || b.createdBy || b.modifiedBy || 'System';
}

exports.getCustomerDues = async (req, res) => {
    try {
        const fuel_station_customer_id = req.query.client_id;
        if (!fuel_station_customer_id) {
            return res.status(400).json({ message: 'Client ID is required' });
        }
        else {
            const [rows] = await db.execute(
                `SELECT COALESCE(SUM(total_amount), 0) AS total_due
                            FROM credit_sales
                            WHERE fuel_station_customer_id = ? AND Active = 1`,
                [fuel_station_customer_id]
            );
            const totalDue = rows && rows[0] ? parseFloat(rows[0].total_due) || 0 : 0;

            const [recovery_rows] = await db.execute(
                `SELECT COALESCE(SUM(amount), 0) AS total_paid
                            FROM fuel_station_customer_recoveries
                            WHERE customer_id = ? AND Active = 1 `,
                [fuel_station_customer_id]
            );
            const totalPaid = recovery_rows && recovery_rows[0] ? parseFloat(recovery_rows[0].total_paid) || 0 : 0;

            const fuelStationDue = totalDue - totalPaid;
            console.log(totalDue, totalPaid, fuelStationDue);
            return res.json({ total_due: totalDue, total_paid: totalPaid, total_rem: fuelStationDue });
        }
    } catch (err) {
        console.error('Error fetching customer dues:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json({ customer_dues: 0 });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get all customers
/* --Calculate customer dues correctly:
--Since recoveries are applied to Previous_Dues FIRST, then to POL Sale:
--The correct formula is: Current Previous_Dues + (POL Sale Amount - Recoveries Applied to POL Sale)
--To calculate "Recoveries Applied to POL Sale", we need to know how much went to Previous_Dues.
                --Since we don't track original Previous_Dues, we use this logic:
--If Current Previous_Dues >= Total Recoveries: All recoveries went to Previous_Dues, so POL Sale Dues = Sales
--If Current Previous_Dues < Total Recoveries: (Total Recoveries - Current Previous_Dues) went to POL Sale
--But this assumes Current Previous_Dues represents what's left after recoveries, which is correct.
--So: Recoveries Applied to POL Sale = GREATEST(0, Total Recoveries - Current Previous_Dues)
--POL Sale Dues = Sales - Recoveries Applied to POL Sale
--Total Dues = Current Previous_Dues + POL Sale Dues */
exports.getCustomers = async (req, res) => {
    try {
        const query = `
            SELECT 
                c.id,
                c.name,
                c.phone,
                c.address,
                c.Previous_Dues,
                c.active,
                c.CD,
                c.CB,
                c.MD,
                NULL as customer_type_id,
                'External' as customer_type_name,
                COALESCE(sales.total_purchased_fuel_ltrs, 0) as total_purchased_fuel_ltrs,
                COALESCE(sales.total_amount, 0) as total_sales,
                COALESCE(recoveries.total_paid, 0) as total_paid,
               
                (
                    COALESCE(c.Previous_Dues, 0) + 
                    GREATEST(0, 
                        COALESCE(sales.total_amount, 0) - 
                        GREATEST(0, COALESCE(recoveries.total_paid, 0) - COALESCE(c.Previous_Dues, 0))
                    )
                ) as customer_dues,
                'customer' as source_type
            FROM customers c
            LEFT JOIN (
                SELECT 
                    client_id,
                    SUM(fuel) AS total_purchased_fuel_ltrs,
                    SUM(total_amount) AS total_amount
                FROM pol_sale
                WHERE Active = 1 AND (pump_id IS NULL OR pump_id = 0)
                GROUP BY client_id
            ) sales ON c.id = sales.client_id
            LEFT JOIN (
                SELECT 
                    ClientID,
                    SUM(Amount) AS total_paid
                FROM recoveries
                WHERE Active = 1 AND (pump_id IS NULL OR pump_id = 0)
                GROUP BY ClientID
            ) recoveries ON c.id = recoveries.ClientID
            WHERE c.active = 1
            
            UNION ALL
            
            SELECT 
                pp.id,
                pp.name,
                NULL as phone,
                pp.location as address,
                COALESCE(pp.Previous_Dues, 0) as Previous_Dues,
                pp.Active as active,
                pp.CD,
                pp.CB,
                pp.MD,
                NULL as customer_type_id,
                'Self' as customer_type_name,
                COALESCE(sales.total_purchased_fuel_ltrs, 0) as total_purchased_fuel_ltrs,
                COALESCE(sales.total_amount, 0) as total_sales,
                COALESCE(recoveries.total_paid, 0) as total_paid,
                -- Calculate customer dues correctly for petrol pumps:
                -- Same formula as customers: Current Previous_Dues + (POL Sale Amount - Recoveries Applied to POL Sale)
                (
                    COALESCE(pp.Previous_Dues, 0) + 
                    GREATEST(0, 
                        COALESCE(sales.total_amount, 0) - 
                        GREATEST(0, COALESCE(recoveries.total_paid, 0) - COALESCE(pp.Previous_Dues, 0))
                    )
                ) as customer_dues,
                'petrol_pump' as source_type
            FROM petrol_pumps pp
            LEFT JOIN (
                SELECT 
                    pump_id,
                    SUM(fuel) AS total_purchased_fuel_ltrs,
                    SUM(total_amount) AS total_amount
                FROM pol_sale
                WHERE Active = 1 AND pump_id IS NOT NULL
                GROUP BY pump_id
            ) sales ON pp.id = sales.pump_id
            LEFT JOIN (
                SELECT 
                    pump_id,
                    SUM(Amount) AS total_paid
                FROM recoveries
                WHERE Active = 1 AND pump_id IS NOT NULL
                GROUP BY pump_id
            ) recoveries ON pp.id = recoveries.pump_id
            WHERE pp.Active = 1
            
            ORDER BY name
        `;
        /*  const query = `
             SELECT 
                 c.id,
                 c.name,
                 c.phone,
                 c.address,
                 c.Previous_Dues,
                 c.active,
                 c.CD,
                 c.CB,
                 c.MD,
                 NULL as customer_type_id,
                 'External' as customer_type_name,
                 COALESCE(sales.total_purchased_fuel_ltrs, 0) as total_purchased_fuel_ltrs,
                 COALESCE(sales.total_amount, 0) as total_sales,
                 COALESCE(recoveries.total_paid, 0) as total_paid,
                
                 (
                     COALESCE(c.Previous_Dues, 0) + 
                     GREATEST(0, 
                         COALESCE(sales.total_amount, 0) - 
                         GREATEST(0, COALESCE(recoveries.total_paid, 0) - COALESCE(c.Previous_Dues, 0))
                     )
                 ) as customer_dues,
                 'customer' as source_type
             FROM customers c
             LEFT JOIN (
                 SELECT 
                     client_id,
                     SUM(fuel) AS total_purchased_fuel_ltrs,
                     SUM(total_amount) AS total_amount
                 FROM pol_sale
                 WHERE Active = 1 AND (pump_id IS NULL OR pump_id = 0)
                 GROUP BY client_id
             ) sales ON c.id = sales.client_id
             LEFT JOIN (
                 SELECT 
                     ClientID,
                     SUM(Amount) AS total_paid
                 FROM recoveries
                 WHERE Active = 1 AND (pump_id IS NULL OR pump_id = 0)
                 GROUP BY ClientID
             ) recoveries ON c.id = recoveries.ClientID
             WHERE c.active = 1
             ORDER BY name`; */

        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customers:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get single customer by ID
exports.getCustomer = async (req, res) => {
    try {
        const id = req.query.id;
        if (!id) {
            return res.status(400).json({ message: 'Customer ID is required' });
        }

        const query = 'SELECT id, name, phone, address, Previous_Dues, active, CD, CB, MD FROM customers WHERE id = ? AND active = 1';
        const [rows] = await db.execute(query, [id]);

        if (rows.length === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        res.json(rows[0]);
    } catch (err) {
        console.error('Error fetching customer:', err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// Add new customer
exports.addCustomer = async (req, res) => {
    try {
        const {
            name,
            phone,
            address,
            Previous_Dues
        } = req.body;

        if (!name) {
            return res.status(400).json({ message: 'Customer name is required' });
        }

        // Get CB (Created By) from request body, default to 'System' if not provided
        const CB = resolveAuditUser(req);
        // Get Previous_Dues, default to 0 if not provided
        const previousDues = parseFloat(Previous_Dues || 0) || 0;

        const query = `
            INSERT INTO customers (name, phone, address, Previous_Dues, active, CB, MB, CD, MD) 
            VALUES (?, ?, ?, ?, 1, ?, ?, NOW(), NOW())
        `;

        const [result] = await db.execute(query, [
            name,
            phone || null,
            address || null,
            previousDues,
            CB,
            CB
        ]);

        res.json({
            message: 'Customer added successfully',
            id: result.insertId
        });
    } catch (err) {
        console.error('Error adding customer:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.status(500).json({ message: 'customers table does not exist. Please create the table first.' });
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Update customer
exports.updateCustomer = async (req, res) => {
    try {
        const {
            id,
            name,
            phone,
            address,
            Previous_Dues,
            is_active,
            active
        } = req.body;

        if (!id) {
            return res.status(400).json({ message: 'Customer ID is required' });
        }
        if (!name) {
            return res.status(400).json({ message: 'Customer name is required' });
        }

        // Handle both 'is_active' (from frontend) and 'active' (direct)
        const activeValue = is_active !== undefined ? is_active : (active !== undefined ? active : 1);
        // Get Previous_Dues, default to 0 if not provided
        const previousDues = parseFloat(Previous_Dues || 0) || 0;
        const MB = resolveAuditUser(req);

        const query = `
            UPDATE customers SET 
                name = ?,
                phone = ?,
                address = ?,
                Previous_Dues = ?,
                active = ?,
                MB = ?,
                MD = NOW()
            WHERE id = ?
        `;

        const [result] = await db.execute(query, [
            name,
            phone || null,
            address || null,
            previousDues,
            activeValue ? 1 : 0,
            MB,
            id
        ]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        res.json({ message: 'Customer updated successfully' });
    } catch (err) {
        console.error('Error updating customer:', err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// Delete customer (soft delete - set active=0)
exports.deleteCustomer = async (req, res) => {
    try {
        const { id } = req.body;

        if (!id) {
            return res.status(400).json({ message: 'Customer ID is required' });
        }

        // Check if customer exists and is active
        const [customerRows] = await db.execute('SELECT id, active FROM customers WHERE id = ?', [id]);
        if (customerRows.length === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        if (customerRows[0].active === 0) {
            return res.status(400).json({ message: 'Customer is already deleted' });
        }

        // Soft delete: set active=0 and update MD
        const MB = resolveAuditUser(req);
        const [result] = await db.execute(
            'UPDATE customers SET active = 0, MB = ?, MD = NOW() WHERE id = ?',
            [MB, id]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        res.json({ message: 'Customer deleted successfully' });
    } catch (err) {
        console.error('Error deleting customer:', err);
        res.status(500).json({ message: 'Server Error', error: err.message });
    }
};

// Get customer sales history from pol_sale table with paid amounts from recoveries
exports.getCustomerSales = async (req, res) => {
    try {
        const client_id = req.query.client_id;

        if (!client_id) {
            return res.status(400).json({ message: 'Client ID is required' });
        }

        // First, get total paid amount from recoveries for this customer
        const totalPaidQuery = `
            SELECT COALESCE(SUM(Amount), 0) AS total_paid
            FROM recoveries
            WHERE ClientID = ? AND Active = 1
        `;
        const [paidRows] = await db.execute(totalPaidQuery, [client_id]);
        const totalPaid = parseFloat(paidRows[0]?.total_paid || 0);

        // Get all sales for this customer with depo information
        // Match each sale to its specific depo based on trip_id AND product_id (like Trip Distribution)
        const salesQuery = `
            SELECT DISTINCT
                ps.id,
                ps.date,
                ps.fuel,
                ps.rate,
                ps.Discount,
                ps.total_amount,
                ps.container_type,
                ps.trip_id,
                ps.trip_product_id,
                t.trip_no,
                tp.product_type,
                td.depo_id,
                d.name as depo_name
            FROM pol_sale ps
            LEFT JOIN trips t ON ps.trip_id = t.id AND t.active = 1
            LEFT JOIN trip_products tp ON ps.trip_product_id = tp.id AND tp.Active = 1
            LEFT JOIN trip_depos td ON ps.trip_id = td.trip_id 
                AND ps.trip_product_id = td.product_id 
                AND td.Active = 1
            LEFT JOIN depo d ON td.depo_id = d.id AND d.active = 1
            WHERE ps.client_id = ? AND ps.Active = 1
            ORDER BY ps.date ASC, ps.id ASC
        `;

        const [salesRows] = await db.execute(salesQuery, [client_id]);

        // Process sales rows - depo_id is already correctly matched
        const processedSales = salesRows.map(sale => {
            return {
                ...sale,
                depo_id: sale.depo_id ? parseInt(sale.depo_id, 10) : null,
                depo_name: sale.depo_name || null
            };
        });

        // Calculate total sales amount (using unique pol_sale records)
        const totalSales = processedSales.reduce((sum, sale) => sum + parseFloat(sale.total_amount || 0), 0);

        // Calculate paid amount per sale proportionally
        // Using FIFO approach: distribute payments to oldest sales first
        let remainingPaid = totalPaid;
        const salesWithPaid = processedSales.map((sale) => {
            const saleAmount = parseFloat(sale.total_amount || 0);
            let paidAmount = 0;

            if (remainingPaid > 0 && saleAmount > 0) {
                if (remainingPaid >= saleAmount) {
                    // Full payment for this sale
                    paidAmount = saleAmount;
                    remainingPaid -= saleAmount;
                } else {
                    // Partial payment
                    paidAmount = remainingPaid;
                    remainingPaid = 0;
                }
            }

            return {
                ...sale,
                paid: paidAmount
            };
        });

        // Sort back to DESC order for display
        salesWithPaid.sort((a, b) => {
            const dateA = new Date(a.date);
            const dateB = new Date(b.date);
            if (dateA.getTime() !== dateB.getTime()) {
                return dateB.getTime() - dateA.getTime();
            }
            return (b.id || 0) - (a.id || 0);
        });

        res.json(salesWithPaid);
    } catch (err) {
        console.error('Error fetching customer sales:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get customer sales history from pol_sale table with paid amounts from recoveries
exports.getSelfCustomerSales = async (req, res) => {
    try {
        const client_id = req.query.client_id;

        if (!client_id) {
            return res.status(400).json({ message: 'Client ID is required' });
        }

        // First, get total paid amount from recoveries for this customer
        const totalPaidQuery = `
            SELECT COALESCE(SUM(Amount), 0) AS total_paid
            FROM recoveries
            WHERE pump_id = ? AND Active = 1
        `;
        const [paidRows] = await db.execute(totalPaidQuery, [client_id]);
        const totalPaid = parseFloat(paidRows[0]?.total_paid || 0);

        // Get all sales for this customer with depo information
        // Match each sale to its specific depo based on trip_id AND product_id (like Trip Distribution)
        const salesQuery = `
            SELECT DISTINCT
                ps.id,
                ps.date,
                ps.fuel,
                ps.rate,
                ps.Discount,
                ps.total_amount,
                ps.container_type,
                ps.trip_id,
                ps.trip_product_id,
                t.trip_no,
                tp.product_type,
                td.depo_id,
                d.name as depo_name
            FROM pol_sale ps
            LEFT JOIN trips t ON ps.trip_id = t.id AND t.active = 1
            LEFT JOIN trip_products tp ON ps.trip_product_id = tp.id AND tp.Active = 1
            LEFT JOIN trip_depos td ON ps.trip_id = td.trip_id 
                AND ps.trip_product_id = td.product_id 
                AND td.Active = 1
            LEFT JOIN depo d ON td.depo_id = d.id AND d.active = 1
            WHERE ps.pump_id = ? AND ps.Active = 1
            ORDER BY ps.date ASC, ps.id ASC
        `;

        const [salesRows] = await db.execute(salesQuery, [client_id]);

        // Process sales rows - depo_id is already correctly matched
        const processedSales = salesRows.map(sale => {
            return {
                ...sale,
                depo_id: sale.depo_id ? parseInt(sale.depo_id, 10) : null,
                depo_name: sale.depo_name || null
            };
        });

        // Calculate total sales amount (using unique pol_sale records)
        const totalSales = processedSales.reduce((sum, sale) => sum + parseFloat(sale.total_amount || 0), 0);

        // Calculate paid amount per sale proportionally
        // Using FIFO approach: distribute payments to oldest sales first
        let remainingPaid = totalPaid;
        const salesWithPaid = processedSales.map((sale) => {
            const saleAmount = parseFloat(sale.total_amount || 0);
            let paidAmount = 0;

            if (remainingPaid > 0 && saleAmount > 0) {
                if (remainingPaid >= saleAmount) {
                    // Full payment for this sale
                    paidAmount = saleAmount;
                    remainingPaid -= saleAmount;
                } else {
                    // Partial payment
                    paidAmount = remainingPaid;
                    remainingPaid = 0;
                }
            }

            return {
                ...sale,
                paid: paidAmount
            };
        });

        // Sort back to DESC order for display
        salesWithPaid.sort((a, b) => {
            const dateA = new Date(a.date);
            const dateB = new Date(b.date);
            if (dateA.getTime() !== dateB.getTime()) {
                return dateB.getTime() - dateA.getTime();
            }
            return (b.id || 0) - (a.id || 0);
        });

        res.json(salesWithPaid);
    } catch (err) {
        console.error('Error fetching self customer sales:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get customer payments from recoveries table with depo information
exports.getCustomerPayments = async (req, res) => {
    try {
        const ClientID = req.query.ClientID;

        if (!ClientID) {
            return res.status(400).json({ message: 'Client ID is required' });
        }

        const query = `
            SELECT 
                r.ID,
                r.transactionID,
                r.ClientID,
                r.Amount,
                r.Payment_Head,
                r.Date,
                r.CD,
                r.MD,
                r.Active,
                t.AccountID,
                t.cash_in_hand_id,
                s.depo_id,
                d.name as depo_name
            FROM recoveries r
            LEFT JOIN transactions t ON r.transactionID = t.ID
            LEFT JOIN settlements s ON r.ID = s.recovery_id AND s.Active = 1
            LEFT JOIN depo d ON s.depo_id = d.id AND d.active = 1
            WHERE r.ClientID = ? AND r.Active = 1
            ORDER BY r.Date DESC, r.ID DESC
        `;

        const [rows] = await db.execute(query, [ClientID]);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customer payments:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

exports.getSelfCustomerPayments = async (req, res) => {
    try {
        const ClientID = req.query.ClientID;

        if (!ClientID) {
            return res.status(400).json({ message: 'Client ID is required' });
        }

        const query = `
            SELECT 
                r.ID,
                r.transactionID,
                r.pump_id,
                r.Amount,
                r.Payment_Head,
                r.Date,
                r.CD,
                r.MD,
                r.Active,
                t.AccountID,
                t.cash_in_hand_id,
                s.depo_id,
                d.name as depo_name
            FROM recoveries r
            LEFT JOIN transactions t ON r.transactionID = t.ID
            LEFT JOIN settlements s ON r.ID = s.recovery_id AND s.Active = 1
            LEFT JOIN depo d ON s.depo_id = d.id AND d.active = 1
            WHERE r.pump_ID = ? AND r.Active = 1
            ORDER BY r.Date DESC, r.ID DESC
        `;

        const [rows] = await db.execute(query, [ClientID]);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customer payments:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get all customers with their due amounts from pol_sale and recoveries tables
exports.getCustomersDueAmounts = async (req, res) => {
    try {
        const query = `
            SELECT *
            FROM (
                SELECT
                    c.id AS id,
                    c.id AS client_id,
                    c.id AS ws_customer_id,
                    c.name AS client_name,
                    c.phone AS mobile_no,
                    'customer' AS customer_type,
                    COALESCE(c.Previous_Dues, 0) AS previous_dues,
                    COALESCE(sales.total_fuel, 0) AS purchased_fuel,
                    COALESCE(sales.total_amount, 0) AS total_purchased,
                    COALESCE(sales.total_amount, 0) AS amount,
                    COALESCE(recoveries.total_paid, 0) AS total_paid,
                    COALESCE(recoveries.total_paid, 0) AS paid,
                    (
                        COALESCE(c.Previous_Dues, 0) +
                        GREATEST(
                            0,
                            COALESCE(sales.total_amount, 0) -
                            GREATEST(0, COALESCE(recoveries.total_paid, 0) - COALESCE(c.Previous_Dues, 0))
                        )
                    ) AS due
                FROM customers c
                LEFT JOIN (
                    SELECT
                        client_id,
                        SUM(fuel) AS total_fuel,
                        SUM(total_amount) AS total_amount
                    FROM pol_sale
                    WHERE Active = 1 AND (pump_id IS NULL OR pump_id = 0)
                    GROUP BY client_id
                ) sales ON sales.client_id = c.id
                LEFT JOIN (
                    SELECT
                        ClientID,
                        SUM(Amount) AS total_paid
                    FROM recoveries
                    WHERE Active = 1 AND (pump_id IS NULL OR pump_id = 0)
                    GROUP BY ClientID
                ) recoveries ON recoveries.ClientID = c.id
                WHERE c.Active = 1
                  AND (
                      COALESCE(c.Previous_Dues, 0) > 0
                      OR COALESCE(sales.total_amount, 0) > 0
                      OR COALESCE(recoveries.total_paid, 0) > 0
                  )

                UNION ALL

                SELECT
                    pp.id AS id,
                    pp.id AS client_id,
                    NULL AS ws_customer_id,
                    pp.name AS client_name,
                    NULL AS mobile_no,
                    'petrol_pump' AS customer_type,
                    NULL AS previous_dues,
                    COALESCE(pump_sales.total_fuel, 0) AS purchased_fuel,
                    COALESCE(pump_sales.total_amount, 0) AS total_purchased,
                    COALESCE(pump_sales.total_amount, 0) AS amount,
                    COALESCE(pump_recoveries.total_paid, 0) AS total_paid,
                    COALESCE(pump_recoveries.total_paid, 0) AS paid,
                    GREATEST(0, COALESCE(pump_sales.total_amount, 0) - COALESCE(pump_recoveries.total_paid, 0)) AS due
                FROM petrol_pumps pp
                LEFT JOIN (
                    SELECT
                        pump_id,
                        SUM(fuel) AS total_fuel,
                        SUM(total_amount) AS total_amount
                    FROM pol_sale
                    WHERE Active = 1 AND pump_id IS NOT NULL AND pump_id > 0
                    GROUP BY pump_id
                ) pump_sales ON pump_sales.pump_id = pp.id
                LEFT JOIN (
                    SELECT
                        pump_id,
                        SUM(Amount) AS total_paid
                    FROM recoveries
                    WHERE Active = 1 AND pump_id IS NOT NULL AND pump_id > 0
                    GROUP BY pump_id
                ) pump_recoveries ON pump_recoveries.pump_id = pp.id
                WHERE pp.Active = 1
                  AND (
                      COALESCE(pump_sales.total_amount, 0) > 0
                      OR COALESCE(pump_recoveries.total_paid, 0) > 0
                  )
            ) dues
            WHERE COALESCE(dues.due, 0) > 0
            ORDER BY dues.due DESC, dues.client_name ASC`;

        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customers due amounts:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get supplier customer due amounts from credit sales and supplier recoveries
exports.getSupplierCustomerDueAmounts = async (req, res) => {
    try {
        const query = `
            SELECT
    c.id,
    c.id AS ws_customer_id,
    c.name AS client_name,
    c.phone AS mobile_no,
    cs.total_amount AS amount,
    COALESCE(fscr.total_paid, 0) AS paid,
    GREATEST(0, cs.total_amount - COALESCE(fscr.total_paid, 0)) AS due,
    'supplier' AS customer_type
FROM customers c
-- 1. Total up all credit sales per customer
INNER JOIN (
    SELECT ws_customer_id, SUM(total_amount) AS total_amount
    FROM credit_sales
    WHERE Active = 1
    GROUP BY ws_customer_id
) cs ON cs.ws_customer_id = c.id
-- 2. Total up all recoveries per customer
LEFT JOIN (
    SELECT ws_customer_id, SUM(amount) AS total_paid
    FROM fuel_station_customer_recoveries
    WHERE Active = 1
    GROUP BY ws_customer_id
) fscr ON fscr.ws_customer_id = c.id
WHERE c.Active = 1
ORDER BY due DESC, client_name ASC;
        `;

        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching supplier customer due amounts:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get local fuel-station customer due amounts from credit sales and recoveries
exports.getPumpLocalCustomerDueAmounts = async (req, res) => {
    try {
        const query = `
           SELECT
    fsc.customer_id AS id,
    fsc.customer_id AS fuel_station_customer_id,
    fsc.customer_name AS client_name,
    fsc.phone_number AS mobile_no,
    fsc.previous_dues AS previous_dues,
    COALESCE(cs.total_amount, 0) AS amount,
    COALESCE(fscr.total_paid, 0) AS paid,
    GREATEST(
        0,
        (COALESCE(cs.total_amount, 0) + fsc.previous_dues)
        - COALESCE(fscr.total_paid, 0)
    ) AS due,
    'local' AS customer_type
FROM fuel_station_customer fsc

LEFT JOIN (
    SELECT
        fuel_station_customer_id,
        SUM(total_amount) AS total_amount
    FROM credit_sales
    WHERE Active = 1
      AND fuel_station_customer_id IS NOT NULL
    GROUP BY fuel_station_customer_id
) cs ON cs.fuel_station_customer_id = fsc.customer_id

LEFT JOIN (
    SELECT
        ClientID AS fuel_station_customer_id,
        SUM(Amount) AS total_paid
    FROM recoveries
    WHERE Active = 1
    GROUP BY ClientID
) fscr ON fscr.fuel_station_customer_id = fsc.customer_id

WHERE fsc.Active = 1
ORDER BY due DESC, client_name ASC
        `;

        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching pump local customer due amounts:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get all customer types
exports.getCustomerTypes = async (req, res) => {
    try {
        const query = `
            SELECT id, type_name, active 
            FROM customer_types 
            WHERE active = 1 
            ORDER BY type_name
        `;
        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customer types:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

// Get customer fuel quantities by type (for stations)
exports.getCustomerFuelByType = async (req, res) => {
    try {
        const query = `
            SELECT 
                c.id,
                c.name,
                c.address,
                COALESCE(SUM(CASE WHEN tp.product_type = 'PMG' THEN ps.fuel ELSE 0 END), 0) as pmg_quantity,
                COALESCE(SUM(CASE WHEN tp.product_type = 'HSD' THEN ps.fuel ELSE 0 END), 0) as hsd_quantity,
                COALESCE(SUM(CASE WHEN tp.product_type = 'Mobile/Lube Oil' THEN ps.fuel ELSE 0 END), 0) as mobile_oil_quantity
            FROM customers c
            LEFT JOIN pol_sale ps ON c.id = ps.client_id AND ps.Active = 1
            LEFT JOIN trip_products tp ON ps.trip_product_id = tp.id AND tp.Active = 1
            WHERE c.active = 1
            GROUP BY c.id, c.name, c.address
            ORDER BY c.name
        `;
        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customer fuel by type:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

exports.getFuelStationCustomers = async (req, res) => {
    try {
        const query = `
            SELECT 
                fscc.customer_id,
                fscc.customer_name
            from fuel_station_customer fscc
            WHERE fscc.Active = 1
            
            ORDER BY fscc.customer_name
        `;
        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customers:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};
exports.getSuppliers = async (req, res) => {
    try {
        const query = `
            SELECT 
                c.id,
                c.name
            from customers c   
            WHERE Active = 1
            
            ORDER BY name
        `;
        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customers:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

exports.getPumps = async (req, res) => {
    try {
        const query = `
            SELECT 
                p.id,
                p.name
            from petrol_pumps p    
            WHERE Active = 1
            
            ORDER BY name
        `;
        const [rows] = await db.execute(query);
        res.json(rows);
    } catch (err) {
        console.error('Error fetching customers:', err);
        if (err.code === 'ER_NO_SUCH_TABLE') {
            res.json([]);
        } else {
            res.status(500).json({ message: 'Server Error', error: err.message });
        }
    }
};

