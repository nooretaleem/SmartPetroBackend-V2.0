const db = require('../models/db');
const { resolveInventoryGlAccountId, resolveBankGlAccountId } = require('../helpers/glHelper');
const { syncRetailPurchaseToSupplierLedger, ensureFuelSuppliersSchema } = require('./fuelsupplierscontroller');

let purchaseSchemaEnsured = false;

async function ensurePurchaseSupplierSchema(connection) {
    if (purchaseSchemaEnsured) return;

    const safeExec = async (sql) => {
        try {
            await connection.execute(sql);
        } catch (err) {
            if (
                err.code !== 'ER_DUP_FIELDNAME' &&
                err.code !== 'ER_DUP_KEYNAME' &&
                err.code !== 'ER_NO_SUCH_TABLE'
            ) {
                console.warn('Purchase schema check skipped:', err.message);
            }
        }
    };

    try {
        const [rfpCols] = await connection.execute(`SHOW COLUMNS FROM retail_fuel_purchases`);
        const rfpColMap = new Map(
            (rfpCols || []).map((c) => [String(c.Field || '').toLowerCase(), c])
        );
        if (!rfpColMap.has('supplier_id')) {
            await safeExec(`ALTER TABLE retail_fuel_purchases ADD COLUMN supplier_id INT UNSIGNED NULL`);
        }
        if (!rfpColMap.has('fuel_supplier_id')) {
            await safeExec(`ALTER TABLE retail_fuel_purchases ADD COLUMN fuel_supplier_id INT UNSIGNED NULL`);
        }
        const depoCol = rfpColMap.get('depo_id');
        if (depoCol && String(depoCol.Null || '').toUpperCase() === 'NO') {
            await safeExec(`ALTER TABLE retail_fuel_purchases MODIFY COLUMN depo_id INT UNSIGNED NULL`);
        }
    } catch (_) {
        // Ignore if table not present or SHOW COLUMNS mocked
    }

    try {
        const [mopCols] = await connection.execute(`SHOW COLUMNS FROM mobile_oil_purchase`);
        const mopColSet = new Set(
            (mopCols || []).map((c) => String(c.Field || '').toLowerCase())
        );
        if (mopColSet.size > 0 && !mopColSet.has('supplier_id')) {
            await safeExec(`ALTER TABLE mobile_oil_purchase ADD COLUMN supplier_id INT DEFAULT NULL`);
        }
    } catch (_) {
        // Ignore if table not present or SHOW COLUMNS mocked
    }

    purchaseSchemaEnsured = true;
}

function _resetPurchaseSchemaCacheForTest() {
    purchaseSchemaEnsured = false;
}

function resolveAuditUser(req) {
    const body = req.body || {};
    const user = req.user || {};
    const session = req.session || {};
    const sessionUser = session.user || {};
    return (
        user.name || user.username || sessionUser.username || sessionUser.name ||
        body.CB || body.userName || body.username || body.UserName || body.createdBy || 'System'
    ).toString().trim() || 'System';
}

// POST /api/saveRetailPurchase
exports.saveRetailPurchase = async (req, res) => {
    let connection;

    try {
        connection = await db.getConnection();
        const auditUser = resolveAuditUser(req);
        const {
            date, depo_id, supplier_id, fuel_supplier_id, invoice_no, fuel_type_id, quantity_liters,
            rate_per_liter, total_amount, payment_status, paid_amount,
            payable_amount, payment_account_id, tanker_number, driver_name,
            dispatch_note, notes, pricingMode, pricing_mode
        } = req.body;

        const resolvedDepoId = depo_id ? Number(depo_id) : null;
        const resolvedSupplierId = (supplier_id || fuel_supplier_id)
            ? Number(supplier_id || fuel_supplier_id)
            : null;

        // Validation & Pricing Mode Source-of-Truth
        const resolvedPricingMode = String(pricingMode || pricing_mode || 'RATE').trim().toUpperCase();
        const qty = Number(quantity_liters) || 0;
        let rate = Number(rate_per_liter) || 0;
        let total = Number(total_amount) || 0;

        if (resolvedPricingMode === 'TOTAL') {
            total = Math.round(total * 100) / 100;
            if (qty > 0 && total > 0) {
                rate = Math.round((total / qty) * 10000) / 10000;
            }
        } else {
            total = total > 0 ? Math.round(total * 100) / 100 : Math.round(qty * rate * 100) / 100;
        }

        const paid = Math.round((Number(paid_amount) || 0) * 100) / 100;
        const payable = payable_amount !== undefined && payable_amount !== null && payable_amount !== ''
            ? Math.round(Number(payable_amount) * 100) / 100
            : Math.max(0, Math.round((total - paid) * 100) / 100);

        if (!resolvedDepoId && !resolvedSupplierId) return res.status(400).json({ success: false, message: 'Fuel Supplier is required' });
        if (!invoice_no) return res.status(400).json({ success: false, message: 'Invoice / Reference No is required' });
        if (!fuel_type_id) return res.status(400).json({ success: false, message: 'Fuel type is required' });
        if (qty <= 0) return res.status(400).json({ success: false, message: 'Quantity must be greater than 0 Liters' });
        if (total <= 0) return res.status(400).json({ success: false, message: 'Total Purchase Amount must be greater than 0' });
        if (rate <= 0) return res.status(400).json({ success: false, message: 'Rate per liter must be greater than 0' });
        if (paid > total + 0.005) return res.status(400).json({ success: false, message: 'Paid amount cannot exceed Total Amount' });
        if (paid > 0 && !payment_account_id) return res.status(400).json({ success: false, message: 'Payment account required' });

        await ensurePurchaseSupplierSchema(connection);
        if (resolvedSupplierId) {
            await ensureFuelSuppliersSchema(connection);
        }

        await connection.beginTransaction();

        const cleanInvoiceNo = invoice_no.toString().trim().toUpperCase();
        const statusVal = payment_status || (paid >= total ? 'Full Payment' : paid > 0 ? 'Partial Payment' : 'Credit');
        const entryDate = (date || new Date().toISOString().substring(0, 10)).toString().substring(0, 10);
        const isBankPaid = paid > 0 && payment_account_id != null && Number(payment_account_id) !== 999999;
        const rawMethod = String(req.body.payment_method || '').trim().toUpperCase();
        const cleanPaymentMethod = isBankPaid && (rawMethod === 'ONLINE_TRANSFER' || rawMethod === 'CHEQUE') ? rawMethod : null;
        const cleanRefNo = cleanPaymentMethod === 'CHEQUE' ? (String(req.body.ref_no || '').trim() || null) : null;
        const cleanTxRefNo = cleanPaymentMethod === 'ONLINE_TRANSFER' ? (String(req.body.transaction_ref_no || '').trim() || null) : null;
        const effectiveLedgerRefNo = cleanRefNo || cleanTxRefNo || cleanInvoiceNo;

        // 1. Insert Purchase
        let purchaseId;
        if (resolvedSupplierId) {
            const [purchaseResult] = await connection.execute(`
                INSERT INTO retail_fuel_purchases 
                (depo_id, supplier_id, fuel_supplier_id, invoice_no, fuel_type_id, quantity_liters, rate_per_liter, total_amount, paid_amount, payable_amount, payment_status, payment_method, ref_no, transaction_ref_no, tanker_number, driver_name, dispatch_note, notes, entry_date, CB) 
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                resolvedDepoId, resolvedSupplierId, resolvedSupplierId, cleanInvoiceNo, fuel_type_id, qty, rate, total, paid, payable, statusVal,
                cleanPaymentMethod, cleanRefNo, cleanTxRefNo,
                tanker_number || '', driver_name || '', dispatch_note || '', notes || '', entryDate, auditUser
            ]);
            purchaseId = purchaseResult.insertId;
        } else {
            const [purchaseResult] = await connection.execute(`
                INSERT INTO retail_fuel_purchases 
                (depo_id, invoice_no, fuel_type_id, quantity_liters, rate_per_liter, total_amount, paid_amount, payable_amount, payment_status, payment_method, ref_no, transaction_ref_no, tanker_number, driver_name, dispatch_note, notes, entry_date, CB) 
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                resolvedDepoId, cleanInvoiceNo, fuel_type_id, qty, rate, total, paid, payable, statusVal,
                cleanPaymentMethod, cleanRefNo, cleanTxRefNo,
                tanker_number || '', driver_name || '', dispatch_note || '', notes || '', entryDate, auditUser
            ]);
            purchaseId = purchaseResult.insertId;
        }

        // Resolve pump_id from request body or fallback to linked tank / pump
        let pumpId = req.body.pump_id || req.body.selectedPumpId || req.body.pumpId;
        if (!pumpId) {
            try {
                const [tankLookup] = await connection.execute(
                    `SELECT pump_id FROM fuel_tanks WHERE Active = 1 AND pump_id IS NOT NULL LIMIT 1`
                );
                if (tankLookup && tankLookup.length > 0) {
                    pumpId = tankLookup[0].pump_id;
                }
            } catch (e) { }
        }
        pumpId = Number(pumpId) || 1;

        // Resolve fuel_type from request body (or look up from fuel_types)
        let fuelTypeName = req.body.fuel_type;
        if (!fuelTypeName && fuel_type_id) {
            try {
                const [ftRows] = await connection.execute(
                    `SELECT name FROM fuel_types WHERE id = ? LIMIT 1`,
                    [fuel_type_id]
                );
                if (ftRows && ftRows.length > 0) {
                    fuelTypeName = ftRows[0].name;
                }
            } catch (e) { }
        }
        fuelTypeName = fuelTypeName || 'Petrol';

        // FIFO: Insert inventory batch for retail fuel purchase
        await connection.execute(`
            INSERT INTO inventory_batches 
            (pump_id, fuel_type, reference_type, reference_id, original_qty, remaining_qty, cost_per_liter, entry_date, Active, CD) 
            VALUES (?, ?, 'PURCHASE', ?, ?, ?, ?, ?, 1, NOW())
        `, [
            pumpId,
            fuelTypeName,
            purchaseId,
            qty,
            qty,
            rate,
            entryDate
        ]);

        // 2. Update Depo Balance (only when a Depo/Dealer ID is attached and not solely a fuel supplier)
        if (resolvedDepoId) {
            if (payable > 0) {
                await connection.execute(`
                    UPDATE depo SET Balance = COALESCE(Balance, 0) + ?, MD = NOW() WHERE id = ?
                `, [payable, resolvedDepoId]);
            }

            // 3. Retail Supplier Ledger (Depo)
            await connection.execute(`
                INSERT INTO retail_supplier_ledger 
                (depo_id, transaction_type, reference_id, credit, debit, entry_date, notes, CB) 
                VALUES (?, 'PURCHASE', ?, ?, 0, ?, 'Fuel Purchase', ?)
            `, [resolvedDepoId, purchaseId, total, entryDate, auditUser]);

            if (paid > 0) {
                await connection.execute(`
                    INSERT INTO retail_supplier_ledger 
                    (depo_id, transaction_type, reference_id, credit, debit, entry_date, notes, CB) 
                    VALUES (?, 'PAYMENT', ?, 0, ?, ?, 'Upfront Payment', ?)
                `, [resolvedDepoId, purchaseId, paid, entryDate, auditUser]);
            }
        }

        // 4. GL Journals Header (Notice: No CB column here, using created_at if needed)
        const [journalResult] = await connection.execute(`
            INSERT INTO gl_journals 
            (entry_date, description, module_source, module_link_id, total_amount,CB) 
            VALUES (?, ?, 'RETAIL_PURCHASE', ?, ?,?)
        `, [entryDate, `Retail Fuel Purchase - ${cleanInvoiceNo}`, purchaseId, total, auditUser]);
        const journalId = journalResult.insertId;

        // 5. GL Journal Lines (Dynamic Inventory GL Account Lookup)
        const [ftRows] = await connection.execute(`SELECT name FROM fuel_types WHERE id = ? LIMIT 1`, [fuel_type_id]);
        const resolvedFuelName = (ftRows.length > 0 ? ftRows[0].name : (req.body.fuel_type || 'Petrol')).toString().trim();
        const resolvedInvId = await resolveInventoryGlAccountId(connection, resolvedFuelName);
        const invRows = [{ id: resolvedInvId }];
        const [apRows] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '2000' LIMIT 1`);
        const [cashRows] = await connection.execute(`SELECT id FROM gl_accounts WHERE account_code = '1000' LIMIT 1`);

        if (invRows.length === 0 || apRows.length === 0 || cashRows.length === 0) {
            throw new Error("Missing core GL accounts (Inventory, 2000, or 1000). Please run the INSERT script in Aiven.");
        }

        const inventoryGLId = invRows[0].id;
        const apGLId = apRows[0].id;
        const cashGLId = cashRows[0].id;

        // Debit Inventory
        await connection.execute(`
            INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
            VALUES (?, ?, ?, 0)
        `, [journalId, inventoryGLId, total]);

        // Credit AP
        if (payable > 0) {
            await connection.execute(`
                INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
                VALUES (?, ?, 0, ?)
            `, [journalId, apGLId, payable]);
        }

        // Credit Bank/Cash
        if (paid > 0) {
            const targetGLAccountId = Number(payment_account_id) !== 999999
                ? await resolveBankGlAccountId(connection, payment_account_id)
                : cashGLId;
            await connection.execute(`
                INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) 
                VALUES (?, ?, 0, ?)
            `, [journalId, targetGLAccountId, paid]);
        }

        // Sync Fuel Supplier subledger & payables if linked to a fuel supplier (links 1:1 to single GL journal above)
        if (resolvedSupplierId) {
            await syncRetailPurchaseToSupplierLedger(connection, {
                fuelSupplierId: resolvedSupplierId,
                purchaseId,
                referenceType: 'RETAIL_PURCHASE',
                invoiceNo: effectiveLedgerRefNo,
                fuelTypeName: resolvedFuelName,
                total,
                paid,
                payable,
                entryDate,
                paymentAccountId: payment_account_id,
                journalId,
                auditUser
            });
        }

        await connection.commit();
        return res.status(200).json({ success: true, message: 'Purchase saved', id: purchaseId });

    } catch (err) {
        if (connection) await connection.rollback();
        console.error('Error saving retail fuel purchase:', err);
        return res.status(err.statusCode || 500).json({ success: false, message: err.statusCode ? err.message : 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// GET /api/getPendingPurchases
exports.getPendingPurchases = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();
        await ensurePurchaseSupplierSchema(connection);
        await ensureFuelSuppliersSchema(connection);
        const query = `
            SELECT 
                rfp.id,
                DATE_FORMAT(COALESCE(rfp.entry_date, NOW()), '%Y-%m-%d') AS date,
                rfp.invoice_no,
                rfp.fuel_type_id,
                COALESCE(ft.name, 'Unknown Fuel') AS fuel_type, 
                rfp.quantity_liters, 
                rfp.rate_per_liter,
                rfp.total_amount,
                rfp.depo_id,
                COALESCE(rfp.supplier_id, rfp.fuel_supplier_id) AS supplier_id,
                COALESCE(fs.name, d.name, 'Supplier / Depo') AS depo_name,
                COALESCE(fs.name, d.name, '') AS supplier_name,
                rfp.payment_status,
                rfp.paid_amount,
                rfp.payable_amount,
                rfp.tanker_number,
                rfp.driver_name,
                rfp.dispatch_note,
                rfp.notes,
                
                -- Calculate Total Unloaded
                COALESCE(fu.liters_unloaded, 0) AS liters_unloaded,
                
                -- Calculate Remaining
                (rfp.quantity_liters - COALESCE(fu.liters_unloaded, 0)) AS liters_remaining

            FROM retail_fuel_purchases rfp
            LEFT JOIN (
                SELECT fuel_purchase_id, COALESCE(SUM(liters_unloaded), 0) AS liters_unloaded
                FROM fuel_unload
                WHERE (Active = 1 OR Active IS NULL)
                GROUP BY fuel_purchase_id
            ) fu ON rfp.id = fu.fuel_purchase_id
            LEFT JOIN depo d ON rfp.depo_id = d.id
            LEFT JOIN fuel_suppliers fs ON COALESCE(rfp.supplier_id, rfp.fuel_supplier_id) = fs.id
            LEFT JOIN fuel_types ft ON rfp.fuel_type_id = ft.id
            WHERE (rfp.Active = 1 OR rfp.Active IS NULL)
              AND (rfp.quantity_liters - COALESCE(fu.liters_unloaded, 0)) > 0
            ORDER BY rfp.id DESC
        `;
        const [rows] = await connection.execute(query);

        const formatted = rows.map(r => ({
            id: r.id.toString(),
            date: r.date,
            invoice_no: r.invoice_no,
            fuel_type_id: r.fuel_type_id,
            fuel_type: r.fuel_type,
            depo_id: r.depo_id ? Number(r.depo_id) : null,
            supplier_id: r.supplier_id ? Number(r.supplier_id) : null,
            supplier_name: r.supplier_name || r.depo_name,
            depo_name: r.depo_name,
            quantity_liters: Number(r.quantity_liters),
            rate_per_liter: Number(r.rate_per_liter),
            total_amount: Number(r.total_amount),
            payment_status: r.payment_status,
            paid_amount: Number(r.paid_amount) || 0,
            payable_amount: Number(r.payable_amount) || 0,
            status: 'Pending Unload',
            tanker_number: r.tanker_number,
            driver_name: r.driver_name,
            dispatch_note: r.dispatch_note,
            notes: r.notes,
            liters_unloaded: Number(r.liters_unloaded) || 0,
            liters_remaining: Number(r.liters_remaining) || 0
        }));

        return res.status(200).json(formatted);
    } catch (err) {
        console.error('Error fetching pending fuel purchases:', err);
        return res.status(500).json({ success: false, message: 'Server Error', error: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// POST /api/unloadFuelToTank
exports.unloadFuelToTank = async (req, res) => {
    let connection;
    try {
        const auditUser = resolveAuditUser(req);
        const purchaseId = req.body?.purchaseId || req.body?.fuel_purchase_id;
        const tankId = req.body?.tankId || req.body?.fuel_tank_id;
        const rawQty = req.body?.quantity != null ? req.body?.quantity : req.body?.liters_unloaded;
        const qty = Number(rawQty);

        // TASK 2: Ensure validation matches
        if (!purchaseId) {
            return res.status(400).json({ success: false, message: 'Purchase ID is required.' });
        }
        if (!tankId) {
            return res.status(400).json({ success: false, message: 'Destination tank ID is required.' });
        }
        if (rawQty === undefined || rawQty === null || isNaN(qty) || qty <= 0) {
            return res.status(400).json({ success: false, message: 'Quantity to unload must be greater than 0' });
        }

        connection = await db.getConnection();
        await connection.beginTransaction();

        // TASK 1 & TASK 3: Fetch tank details including pump_id
        const [tankRows] = await connection.execute(
            `SELECT id, pump_id, capacity, current_level, fuel_type FROM fuel_tanks WHERE id = ? FOR UPDATE`,
            [tankId]
        );
        if (tankRows.length === 0) {
            throw new Error('Tank not found.');
        }

        const tank = tankRows[0];
        const pumpId = tank.pump_id != null && !isNaN(Number(tank.pump_id)) ? Number(tank.pump_id) : null;

        // TASK 3: Validate pump_id linkage
        if (!pumpId) {
            throw new Error('The selected tank is not linked to a pump. Please configure the tank first.');
        }

        const availableSpace = Number(tank.capacity) - Number(tank.current_level);
        if (qty > availableSpace) {
            throw new Error(`Capacity exceeded. Only ${availableSpace}L space available in tank.`);
        }

        // Update tank level
        await connection.execute(`
            UPDATE fuel_tanks SET current_level = current_level + ?, MD = NOW() WHERE id = ?
        `, [qty, tankId]);

        // Insert into fuel_unload with pump_id
        await connection.execute(`
            INSERT INTO fuel_unload (fuel_purchase_id, fuel_tank_id, liters_unloaded, CB, MB, Active) 
            VALUES (?, ?, ?, ?, ?, 1)
        `, [purchaseId, tankId, qty, auditUser, auditUser]);

        // FIFO: Check if an inventory batch was already created when the purchase was saved
        const [existingBatch] = await connection.execute(`
            SELECT id FROM inventory_batches 
            WHERE reference_type = 'PURCHASE' AND reference_id = ? AND Active = 1
            LIMIT 1
        `, [purchaseId]);

        if (existingBatch && existingBatch.length > 0) {
            // Update the pump_id to the unloaded destination tank's pump_id
            await connection.execute(`
                UPDATE inventory_batches 
                SET pump_id = ?, MD = NOW() 
                WHERE id = ?
            `, [pumpId, existingBatch[0].id]);
        } else {
            // Fallback: If not inserted during saveRetailPurchase, insert it now
            const [purchaseRows] = await connection.execute(`
                SELECT rfp.rate_per_liter, rfp.entry_date, ft.name AS fuel_type_name
                FROM retail_fuel_purchases rfp
                LEFT JOIN fuel_types ft ON rfp.fuel_type_id = ft.id
                WHERE rfp.id = ?
                LIMIT 1
            `, [purchaseId]);

            if (purchaseRows.length > 0) {
                const purchase = purchaseRows[0];
                const costPerLiter = Number(purchase.rate_per_liter) || 0;
                const fuelTypeName = purchase.fuel_type_name || tank.fuel_type || 'Unknown';
                const purchaseDate = purchase.entry_date || new Date().toISOString().substring(0, 10);

                await connection.execute(`
                    INSERT INTO inventory_batches 
                    (pump_id, fuel_type, reference_type, reference_id, original_qty, remaining_qty, cost_per_liter, entry_date, Active, CD)
                    VALUES (?, ?, 'PURCHASE', ?, ?, ?, ?, ?, 1, NOW())
                `, [pumpId, fuelTypeName, purchaseId, qty, qty, costPerLiter, purchaseDate]);
            }
        }

        await connection.commit();
        return res.status(200).json({
            success: true,
            message: 'Fuel unloaded successfully',
            unloaded_quantity: qty,
            tank_id: tankId,
            pump_id: pumpId
        });
    } catch (err) {
        if (connection) {
            try {
                await connection.rollback();
            } catch (rollbackErr) {
                console.error('Rollback error:', rollbackErr);
            }
        }
        console.error('Error unloading fuel:', err);
        return res.status(500).json({ success: false, message: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};

// GET /api/getFuelTanks
exports.getFuelTanks = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();
        const [rows] = await connection.execute(`
            SELECT id, pump_id, tank_number, fuel_type, capacity, current_level, low_alert_level
            FROM fuel_tanks 
            WHERE (Active = 1 OR Active IS NULL) 
            ORDER BY id ASC
        `);
        const formatted = rows.map(t => ({
            id: Number(t.id),
            pump_id: Number(t.pump_id || 1),
            tank_number: t.tank_number ? String(t.tank_number) : `Tank-${t.id}`,
            label: `Tank ${t.tank_number || t.id} - ${t.fuel_type || 'Unknown'}`,
            fuel_type: t.fuel_type || '',
            capacity: Number(t.capacity) || 0,
            current_level: Number(t.current_level) || 0,
            low_alert_level: Number(t.low_alert_level) || 0
        }));
        return res.status(200).json(formatted);
    } catch (err) {
        console.error('Error fetching tanks:', err);
        return res.status(500).json({ success: false, message: err.sqlMessage || err.message });
    } finally {
        if (connection) connection.release();
    }
};


// POST /api/saveMobileOilPurchase
exports.saveMobileOilPurchase = async (req, res) => {
    let connection;

    try {
        connection = await db.getConnection();
        const auditUser = resolveAuditUser(req);
        const {
            pump_id,
            supplier_id,
            fuel_supplier_id,
            lube_product_id,
            quantity,
            total_liters,
            rate_per_liter,
            total_amount,
            payment_status,
            payment_account_id,
            paid_amount,
            payable_amount,
            date,
            invoice_no
        } = req.body || {};

        const pumpId = Number(pump_id);
        const resolvedSupplierId = (supplier_id || fuel_supplier_id)
            ? Number(supplier_id || fuel_supplier_id)
            : null;
        const lubeProductId = Number(lube_product_id);
        const qty = Number(quantity) || 0;
        const inputRatePerContainer = Number(req.body?.rate_per_container) || 0;
        const inputRatePerLiter = Number(rate_per_liter) || 0;
        const statusStr = String(payment_status || 'Credit').trim();

        if (!pumpId) return res.status(400).json({ success: false, message: 'Pump is required' });
        if (!lubeProductId) return res.status(400).json({ success: false, message: 'Lube Oil Brand is required' });
        if (qty <= 0) return res.status(400).json({ success: false, message: 'Quantity (Cans) must be greater than 0' });
        if (inputRatePerContainer <= 0 && inputRatePerLiter <= 0) {
            return res.status(400).json({ success: false, message: 'Rate per container or rate per liter must be greater than 0' });
        }
        if ((statusStr === 'Credit' || statusStr === 'Partial Payment') && !resolvedSupplierId) {
            return res.status(400).json({ success: false, message: 'Fuel Supplier is required for Credit or Partial Payment mobile oil purchases' });
        }

        await ensurePurchaseSupplierSchema(connection);
        if (resolvedSupplierId) {
            await ensureFuelSuppliersSchema(connection);
        }

        await connection.beginTransaction();

        // Fetch lube product details
        const [lubeRows] = await connection.execute(
            `SELECT id, brand_name, container_size, container_type, default_rate
             FROM lube_products
             WHERE id = ?
             LIMIT 1`,
            [lubeProductId]
        );

        if (!lubeRows || lubeRows.length === 0) {
            await connection.rollback();
            return res.status(404).json({ success: false, message: 'Selected Lube Oil Brand not found' });
        }

        const lubeProduct = lubeRows[0];
        const containerSize = Number(lubeProduct.container_size) || 0;
        if (containerSize <= 0) {
            await connection.rollback();
            return res.status(400).json({ success: false, message: 'Selected Lube Oil Brand has invalid container_liters (must be > 0)' });
        }
        const rawContainerType = String(lubeProduct.container_type || '').trim();
        const containerTypeLower = rawContainerType.toLowerCase();
        const canonicalContainers = { can: 'Can', carton: 'Carton', drum: 'Drum', dew: 'Dew', bottle: 'Bottle', bucket: 'Bucket' };
        const containerType = canonicalContainers[containerTypeLower]
            || (rawContainerType ? containerTypeLower.replace(/\b\w/g, (ch) => ch.toUpperCase()) : 'Can');
        const computedTotalLiters = Number(total_liters) || Math.round(qty * containerSize * 100) / 100;
        const ratePerContainer = inputRatePerContainer > 0
            ? Math.round(inputRatePerContainer * 100) / 100
            : Math.round(inputRatePerLiter * containerSize * 100) / 100;
        const rate = inputRatePerLiter > 0
            ? Math.round(inputRatePerLiter * 100) / 100
            : Math.round((ratePerContainer / containerSize) * 100) / 100;
        const computedTotalAmount = Math.round(qty * ratePerContainer * 100) / 100;
        const entryDate = (date || new Date().toISOString().substring(0, 10)).toString().substring(0, 10);
        const cleanInvoiceRef = invoice_no ? String(invoice_no).trim().toUpperCase() : null;

        // 1. Insert into mobile_oil_purchase
        const [purchaseResult] = await connection.execute(
            `INSERT INTO mobile_oil_purchase
             (pump_id, supplier_id, lube_product_id, liters_purchased, rate_per_container, rate_per_liter, total_amount, container_type, container_liters, no_of_containers, active, cd)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())`,
            [
                pumpId,
                resolvedSupplierId,
                lubeProductId,
                computedTotalLiters,
                ratePerContainer,
                rate,
                computedTotalAmount,
                containerType,
                containerSize,
                qty
            ]
        );
        const purchaseId = purchaseResult.insertId;

        // 2. Insert into inventory_batches as 'Mobile Oil' so FIFO matches sales
        let hasLubeProductCol = false;
        try {
            const [ibCols] = await connection.execute(`SHOW COLUMNS FROM inventory_batches LIKE 'lube_product_id'`);
            hasLubeProductCol = Array.isArray(ibCols) && ibCols.length > 0;
        } catch (_) {
            hasLubeProductCol = false;
        }

        if (hasLubeProductCol) {
            await connection.execute(
                `INSERT INTO inventory_batches
                 (pump_id, fuel_type, reference_type, reference_id, original_qty, remaining_qty, cost_per_liter, entry_date, Active, lube_product_id)
                 VALUES (?, 'Mobile Oil', 'PURCHASE', ?, ?, ?, ?, ?, 1, ?)`,
                [
                    pumpId,
                    purchaseId,
                    computedTotalLiters,
                    computedTotalLiters,
                    rate,
                    entryDate,
                    lubeProductId
                ]
            );
        } else {
            await connection.execute(
                `INSERT INTO inventory_batches
                 (pump_id, fuel_type, reference_type, reference_id, original_qty, remaining_qty, cost_per_liter, entry_date, Active)
                 VALUES (?, 'Mobile Oil', 'PURCHASE', ?, ?, ?, ?, ?, 1)`,
                [
                    pumpId,
                    purchaseId,
                    computedTotalLiters,
                    computedTotalLiters,
                    rate,
                    entryDate
                ]
            );
        }

        // 2b. Sync fuel_tanks.current_level when an active Mobile Oil tank row exists for this pump
        if (computedTotalLiters > 0) {
            const [mobileOilTankRows] = await connection.execute(
                `SELECT id, current_level
                 FROM fuel_tanks
                 WHERE pump_id = ?
                   AND (Active = 1 OR Active IS NULL)
                   AND (
                     LOWER(TRIM(fuel_type)) IN ('mobile oil', 'mobile/lube oil', 'lube oil')
                     OR LOWER(fuel_type) LIKE '%mobile%'
                     OR LOWER(fuel_type) LIKE '%lube%'
                   )
                 ORDER BY CASE WHEN LOWER(TRIM(fuel_type)) = 'mobile oil' THEN 0 ELSE 1 END, id ASC
                 LIMIT 1 FOR UPDATE`,
                [pumpId]
            );

            if (mobileOilTankRows && mobileOilTankRows.length > 0) {
                const mobileTank = mobileOilTankRows[0];
                const updatedLevel = Math.round(((Number(mobileTank.current_level) || 0) + computedTotalLiters) * 10000) / 10000;
                await connection.execute(
                    `UPDATE fuel_tanks
                     SET current_level = ?, MB = ?, MD = NOW()
                     WHERE id = ? AND (Active = 1 OR Active IS NULL)`,
                    [updatedLevel, auditUser, mobileTank.id]
                );
            }
        }

        // 3. Post GL Entry
        const description = `Mobile Oil Purchase - ${lubeProduct.brand_name} (${qty} x ${containerSize}L)${cleanInvoiceRef ? ' Ref: ' + cleanInvoiceRef : ''}`;

        const [journalResult] = await connection.execute(
            `INSERT INTO gl_journals (entry_date, description, module_source, total_amount, CB)
             VALUES (?, ?, 'MOBILE_OIL_PURCHASE', ?, ?)`,
            [entryDate, description, computedTotalAmount, auditUser]
        );
        const journalId = journalResult.insertId;

        const getOrCreateGlAccount = async (code, name, type, group, normalBalance) => {
            const [rows] = await connection.execute(
                `SELECT id FROM gl_accounts WHERE account_code = ? LIMIT 1`,
                [code]
            );
            if (rows.length > 0) return rows[0].id;
            const [ins] = await connection.execute(
                `INSERT INTO gl_accounts (account_code, account_name, account_type, statement_group, normal_balance)
                 VALUES (?, ?, ?, ?, ?)`,
                [code, name, type, group, normalBalance]
            );
            return ins.insertId;
        };

        const resolvePaymentGlAccountId = async (accId) => {
            const numId = Number(accId);
            if (!numId || numId === 999999) {
                return getOrCreateGlAccount('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
            }
            const [accRows] = await connection.execute(
                `SELECT id FROM gl_accounts WHERE id = ? LIMIT 1`,
                [numId]
            );
            if (accRows.length > 0) return accRows[0].id;
            return getOrCreateGlAccount('1000', 'Cash in Hand', 'ASSET', 'Current Assets', 'DEBIT');
        };

        // Always resolve Lube / Mobile Oil purchases to 1203 (Inventory - Lube Oil)
        const invAccId = await resolveInventoryGlAccountId(connection, 'Lube Oil');
        await connection.execute(
            `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, ?, 0)`,
            [journalId, invAccId, computedTotalAmount]
        );

        let effectivePaid = 0;
        let effectivePayable = 0;

        if (statusStr === 'Credit') {
            effectivePayable = computedTotalAmount;
            const apAccId = await getOrCreateGlAccount('2000', 'Accounts Payable', 'LIABILITY', 'Current Liabilities', 'CREDIT');
            await connection.execute(
                `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
                [journalId, apAccId, effectivePayable]
            );
        } else if (statusStr === 'Full Payment') {
            effectivePaid = computedTotalAmount;
            const payGlId = await resolvePaymentGlAccountId(payment_account_id);
            await connection.execute(
                `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
                [journalId, payGlId, effectivePaid]
            );
        } else if (statusStr === 'Partial Payment') {
            effectivePaid = Math.min(computedTotalAmount, Math.max(0, Number(paid_amount) || 0));
            effectivePayable = payable_amount !== undefined && payable_amount !== null
                ? Math.max(0, Number(payable_amount))
                : Math.max(0, Math.round((computedTotalAmount - effectivePaid) * 100) / 100);

            if (effectivePayable > 0) {
                const apAccId = await getOrCreateGlAccount('2000', 'Accounts Payable', 'LIABILITY', 'Current Liabilities', 'CREDIT');
                await connection.execute(
                    `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
                    [journalId, apAccId, effectivePayable]
                );
            }
            if (effectivePaid > 0) {
                const payGlId = await resolvePaymentGlAccountId(payment_account_id);
                await connection.execute(
                    `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
                    [journalId, payGlId, effectivePaid]
                );
            }
        } else {
            effectivePaid = computedTotalAmount;
            const payGlId = await resolvePaymentGlAccountId(payment_account_id);
            await connection.execute(
                `INSERT INTO gl_journal_lines (journal_id, account_id, debit, credit) VALUES (?, ?, 0, ?)`,
                [journalId, payGlId, effectivePaid]
            );
        }

        if (resolvedSupplierId) {
            await syncRetailPurchaseToSupplierLedger(connection, {
                fuelSupplierId: resolvedSupplierId,
                purchaseId,
                referenceType: 'MOBILE_OIL_PURCHASE',
                invoiceNo: cleanInvoiceRef || `MOP-${String(purchaseId).padStart(4, '0')}`,
                fuelTypeName: `Mobile Oil - ${lubeProduct.brand_name}`,
                total: computedTotalAmount,
                paid: effectivePaid,
                payable: effectivePayable,
                entryDate,
                paymentAccountId: payment_account_id,
                journalId,
                auditUser
            });
        }

        await connection.commit();
        return res.status(200).json({
            success: true,
            message: 'Mobile oil purchase saved successfully',
            id: purchaseId,
            journal_id: journalId
        });
    } catch (error) {
        if (connection) {
            try { await connection.rollback(); } catch (e) { /* ignore */ }
        }
        console.error('Error saving mobile oil purchase:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.statusCode ? error.message : 'Failed to save mobile oil purchase',
            error: error.message
        });
    } finally {
        if (connection) connection.release();
    }
};

// GET /api/getRecentMobileOilPurchases?pump_id=X
exports.getRecentMobileOilPurchases = async (req, res) => {
    let connection;
    try {
        connection = await db.getConnection();
        await ensurePurchaseSupplierSchema(connection);
        await ensureFuelSuppliersSchema(connection);

        const pumpId = req.query.pump_id ? Number(req.query.pump_id) : null;
        let sql = `
            SELECT
                mop.id,
                mop.pump_id,
                mop.supplier_id,
                COALESCE(fs.name, '') AS supplier_name,
                mop.lube_product_id,
                lp.brand_name,
                mop.container_type,
                mop.container_liters,
                mop.no_of_containers AS quantity,
                mop.liters_purchased AS total_liters,
                mop.rate_per_liter,
                mop.total_amount,
                mop.cd AS purchase_date,
                CONCAT('MOP-', LPAD(mop.id, 4, '0')) AS invoice_ref
            FROM mobile_oil_purchase mop
            LEFT JOIN lube_products lp ON lp.id = mop.lube_product_id
            LEFT JOIN fuel_suppliers fs ON fs.id = mop.supplier_id
            WHERE (mop.active = 1 OR mop.active IS NULL)
        `;
        const params = [];
        if (pumpId) {
            sql += ` AND mop.pump_id = ?`;
            params.push(pumpId);
        }
        sql += ` ORDER BY mop.cd DESC, mop.id DESC LIMIT 50`;

        const [rows] = await connection.execute(sql, params);
        return res.status(200).json(rows || []);
    } catch (error) {
        console.error('Error fetching recent mobile oil purchases:', error);
        return res.status(500).json({
            success: false,
            message: 'Failed to fetch recent mobile oil purchases',
            error: error.message
        });
    } finally {
        if (connection) connection.release();
    }
};

exports._resetPurchaseSchemaCacheForTest = _resetPurchaseSchemaCacheForTest;
