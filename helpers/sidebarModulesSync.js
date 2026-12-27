const defaultDb = require('../models/db');

/**
 * Canonical sidebar & admin module definitions ordered by operational flow.
 * Note: `adduser` and `addrole` are marked `show_in_sidebar: 0` while still
 * being seeded and assigned to `roleid = 1` so AuthGuard/footer menus work.
 */
const SIDEBAR_MODULES = [
    { name: 'Dashboard', link: 'dashboard', imagesrc: 'assets/images/dashboard.png', sort_order: 10, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Pump Dashboard', link: 'fuel-station-dashboard', imagesrc: 'assets/images/dashboard.png', sort_order: 20, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Total Assets', link: 'totalassets', imagesrc: 'assets/images/dollar.png', sort_order: 30, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Manage Petrol Pumps', link: 'pumps', imagesrc: 'assets/images/gas-station.png', sort_order: 40, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Fuel Daily Sales', link: 'daily-sales-entry', imagesrc: 'assets/images/fuelstation.png', sort_order: 50, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Retail Fuel Purchase', link: 'retail-fuel-purchase-entry', imagesrc: 'assets/images/gas-station.png', sort_order: 60, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Lube Products', link: 'lubeproducts', imagesrc: 'assets/images/lubes.png', sort_order: 70, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'POL Purchase', link: 'trips', imagesrc: 'assets/images/trips.png', sort_order: 80, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'POL Sale', link: 'pol-sale-history', imagesrc: 'assets/images/trips.png', sort_order: 90, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Vehicles', link: 'vehicles', imagesrc: 'assets/images/vehicles.png', sort_order: 100, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Drivers', link: 'drivers', imagesrc: 'assets/images/drivers.png', sort_order: 110, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Dealers', link: 'managedepo', imagesrc: 'assets/images/dealer.jpg', sort_order: 130, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Fuel Suppliers', link: 'fuel-suppliers', imagesrc: 'assets/images/fuelstation.png', sort_order: 140, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Customers', link: 'customers', imagesrc: 'assets/images/clients.png', sort_order: 150, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Credit Customers', link: 'fuel-station-customers', imagesrc: 'assets/images/clients.png', sort_order: 160, show_in_sidebar: 1, assignToAdmin: false },
    { name: 'Accounts & Statements', link: 'financial-accounts', imagesrc: 'assets/images/accountant.png', sort_order: 170, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Bank Accounts', link: 'accounts', imagesrc: 'assets/images/Bank.png', sort_order: 180, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Manage Cash', link: 'cashinhand', imagesrc: 'assets/images/dollar.png', sort_order: 190, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Transactions', link: 'transaction', imagesrc: 'assets/images/transactions.jpg', sort_order: 200, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Manage Expenses', link: 'expenses', imagesrc: 'assets/images/expenses.png', sort_order: 210, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Staff', link: 'staff', imagesrc: 'assets/images/clients.png', sort_order: 230, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Reports', link: 'reports', imagesrc: 'assets/images/inventory.png', sort_order: 240, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Rental Payments', link: 'vehicle-rent', imagesrc: 'assets/images/trips.png', sort_order: 900, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Add Trip', link: 'add-trip', imagesrc: 'assets/images/trips.png', sort_order: 910, show_in_sidebar: 1, assignToAdmin: true },
    { name: 'Add User', link: 'adduser', imagesrc: 'assets/images/clients.png', sort_order: 920, show_in_sidebar: 0, assignToAdmin: true },
    { name: 'Add Role', link: 'addrole', imagesrc: 'assets/images/clients.png', sort_order: 930, show_in_sidebar: 0, assignToAdmin: true }
];

const MODULE_BY_LINK = new Map(SIDEBAR_MODULES.map(m => [m.link.toLowerCase(), m]));

let sidebarModulesSynced = false;
let sidebarModulesSyncPromise = null;

function isMissingColumnError(err, columnName) {
    if (!err) return false;
    const isBadField = err.code === 'ER_BAD_FIELD_ERROR' || err.errno === 1054;
    if (!isBadField) return false;
    const msg = String(err.sqlMessage || err.message || '').toLowerCase();
    return !msg || msg.includes(columnName.toLowerCase());
}

function isMissingSortOrderColumnError(err) {
    return isMissingColumnError(err, 'sort_order');
}

function isMissingShowInSidebarColumnError(err) {
    return isMissingColumnError(err, 'show_in_sidebar');
}

function isMissingOptionalModuleColumnError(err) {
    return isMissingSortOrderColumnError(err) || isMissingShowInSidebarColumnError(err);
}

async function ensureModuleColumn(executor, columnName, columnDefinition) {
    try {
        const [colRows] = await executor.execute(
            `SHOW COLUMNS FROM modules LIKE '${columnName}'`
        );
        if (Array.isArray(colRows) && colRows.length > 0) {
            return true;
        }
        await executor.execute(
            `ALTER TABLE modules ADD COLUMN ${columnName} ${columnDefinition}`
        );
        return true;
    } catch (err) {
        if (err && err.code === 'ER_DUP_FIELDNAME') {
            return true;
        }
        console.warn(`Sidebar modules ${columnName} check/add skipped:`, err?.message || err);
        return false;
    }
}

function ensureSortOrderColumn(executor) {
    return ensureModuleColumn(executor, 'sort_order', 'INT NOT NULL DEFAULT 999');
}

function ensureShowInSidebarColumn(executor) {
    return ensureModuleColumn(executor, 'show_in_sidebar', 'TINYINT(1) NOT NULL DEFAULT 1');
}

async function syncModuleRowsAndAssignments(executor, hasSortOrder, hasShowInSidebar) {
    const selectCols = ['id', 'link', 'name'];
    if (hasSortOrder) selectCols.push('sort_order');
    if (hasShowInSidebar) selectCols.push('show_in_sidebar');
    const selectSql = `SELECT ${selectCols.join(', ')} FROM modules`;

    const [existingRows] = await executor.execute(selectSql);
    const existingByLink = new Map();
    for (const row of existingRows || []) {
        const normalizedLink = String(row.link || '').trim().toLowerCase();
        if (normalizedLink && !existingByLink.has(normalizedLink)) {
            existingByLink.set(normalizedLink, row);
        }
    }

    const missingModules = SIDEBAR_MODULES.filter(
        mod => !existingByLink.has(mod.link.toLowerCase())
    );

    for (const mod of missingModules) {
        const cols = ['name', 'link', 'imagesrc'];
        const vals = [mod.name, mod.link, mod.imagesrc];
        if (hasSortOrder) {
            cols.push('sort_order');
            vals.push(mod.sort_order);
        }
        if (hasShowInSidebar) {
            cols.push('show_in_sidebar');
            vals.push(mod.show_in_sidebar);
        }
        const placeholders = cols.map(() => '?').join(', ');
        await executor.execute(
            `INSERT INTO modules (${cols.join(', ')})
             SELECT ${placeholders}
             FROM DUAL
             WHERE NOT EXISTS (SELECT 1 FROM modules WHERE link = ?)`,
            [...vals, mod.link]
        );
    }

    const financialRow = existingByLink.get('financial-accounts');
    const financialName = String(financialRow?.name || '').trim();
    if (financialRow && (!financialName || financialName === 'Accounts')) {
        await executor.execute(
            `UPDATE modules
             SET name = ?
             WHERE id > 0
               AND link = ?
               AND (name IS NULL OR TRIM(name) = '' OR name = 'Accounts')`,
            ['Accounts & Statements', 'financial-accounts']
        );
    }

    // Normalize legacy relative '../assets/' prefixes (e.g. '../../../assets/...') in place.
    await executor.execute(
        `UPDATE modules
         SET imagesrc = SUBSTRING(imagesrc, LOCATE(?, imagesrc))
         WHERE id > 0
           AND imagesrc LIKE ?`,
        ['assets/', '%../assets/%']
    );

    if (hasSortOrder) {
        const needsSortUpdate = (existingRows || []).some(row => {
            const def = MODULE_BY_LINK.get(String(row.link || '').trim().toLowerCase());
            if (!def) return false;
            return row.sort_order === null || row.sort_order === undefined || Number(row.sort_order) === 999;
        });

        if (needsSortUpdate) {
            const caseFragments = [];
            const caseParams = [];
            const inPlaceholders = [];
            const inParams = [];

            for (const mod of SIDEBAR_MODULES) {
                caseFragments.push('WHEN ? THEN ?');
                caseParams.push(mod.link, mod.sort_order);
                inPlaceholders.push('?');
                inParams.push(mod.link);
            }

            await executor.execute(
                `UPDATE modules
                 SET sort_order = CASE link ${caseFragments.join(' ')} ELSE COALESCE(sort_order, 999) END
                 WHERE id > 0
                   AND link IN (${inPlaceholders.join(', ')})
                   AND (sort_order IS NULL OR sort_order = 999)`,
                [...caseParams, ...inParams]
            );
        }
    }

    if (hasShowInSidebar) {
        const hiddenLinks = SIDEBAR_MODULES
            .filter(mod => mod.show_in_sidebar === 0)
            .map(mod => mod.link);

        if (hiddenLinks.length > 0) {
            const placeholders = hiddenLinks.map(() => '?').join(', ');
            await executor.execute(
                `UPDATE modules SET show_in_sidebar = 0 WHERE id > 0 AND link IN (${placeholders})`,
                hiddenLinks
            );
        }
    }

    const [assignedRows] = await executor.execute(
        'SELECT moduleid FROM modulesassignment WHERE roleid = 1'
    );
    const assignedIds = new Set((assignedRows || []).map(r => Number(r.moduleid)));

    const adminLinks = SIDEBAR_MODULES.filter(m => m.assignToAdmin).map(m => m.link);
    const hasUnassignedAdminModule =
        missingModules.some(m => m.assignToAdmin) ||
        adminLinks.some(link => {
            const row = existingByLink.get(link.toLowerCase());
            return !row || !assignedIds.has(Number(row.id));
        });

    if (hasUnassignedAdminModule) {
        const placeholders = adminLinks.map(() => '?').join(', ');
        await executor.execute(
            `INSERT INTO modulesassignment (moduleid, roleid)
             SELECT m.id, 1
             FROM modules m
             WHERE m.link IN (${placeholders})
               AND NOT EXISTS (
                 SELECT 1
                 FROM modulesassignment ma
                 WHERE ma.roleid = 1
                   AND ma.moduleid = m.id
               )`,
            adminLinks
        );
    }
}

/**
 * Once-per-process idempotent helper that ensures `modules.sort_order` and
 * `modules.show_in_sidebar` exist, seeds any missing sidebar modules, sets
 * logical operational `sort_order`, hides `adduser`/`addrole` from the sidebar,
 * and assigns required modules to `roleid = 1` in `modulesassignment`.
 * Safe for read-only / restricted DB users (never throws).
 *
 * @param {object} [dbClient=defaultDb]
 */
async function ensureSidebarModulesSynced(dbClient = defaultDb) {
    if (String(process.env.RUN_SIDEBAR_MODULE_SYNC || '').trim().toLowerCase() !== 'true') {
        return;
    }
    if (sidebarModulesSynced) return;
    if (sidebarModulesSyncPromise) {
        return sidebarModulesSyncPromise;
    }

    sidebarModulesSyncPromise = (async () => {
        let connection = null;
        let isPooledConnection = false;
        let connected = false;

        try {
            if (typeof dbClient.getConnection === 'function') {
                connection = await dbClient.getConnection();
                isPooledConnection = true;
            } else {
                connection = dbClient;
            }
            connected = true;

            // Run DDL outside transaction because MySQL implicitly commits on ALTER TABLE.
            const hasSortOrder = await ensureSortOrderColumn(connection);
            const hasShowInSidebar = await ensureShowInSidebarColumn(connection);

            let inTransaction = false;
            try {
                if (typeof connection.beginTransaction === 'function') {
                    await connection.beginTransaction();
                    inTransaction = true;
                }

                await syncModuleRowsAndAssignments(connection, hasSortOrder, hasShowInSidebar);

                if (inTransaction && typeof connection.commit === 'function') {
                    await connection.commit();
                }
            } catch (dmlErr) {
                if (inTransaction && typeof connection.rollback === 'function') {
                    try {
                        await connection.rollback();
                    } catch (_) {
                        // Ignore rollback errors on restricted/closed connections
                    }
                }
                console.warn('Sidebar modules sync skipped:', dmlErr?.message || dmlErr);
            }
        } catch (connErr) {
            console.warn('Sidebar modules sync skipped (connection unavailable):', connErr?.message || connErr);
        } finally {
            if (isPooledConnection && connection && typeof connection.release === 'function') {
                connection.release();
            }
            if (connected) {
                sidebarModulesSynced = true;
            }
            sidebarModulesSyncPromise = null;
        }
    })();

    return sidebarModulesSyncPromise;
}

/**
 * Executes a modules query ordered by `COALESCE(m.sort_order, 999) ASC, m.id ASC`
 * selecting `COALESCE(m.show_in_sidebar, 1) AS show_in_sidebar`, falling back
 * cleanly to `fallbackSql` if `sort_order` or `show_in_sidebar` is not present yet.
 *
 * @param {object} dbClient
 * @param {string} primarySql
 * @param {string} fallbackSql
 * @param {Array} [params=[]]
 */
async function executeModulesQueryWithSortFallback(dbClient, primarySql, fallbackSql, params = []) {
    try {
        return await dbClient.execute(primarySql, params);
    } catch (err) {
        if (!isMissingOptionalModuleColumnError(err)) {
            throw err;
        }
        return await dbClient.execute(fallbackSql, params);
    }
}

/**
 * Strips leading relative `./` or `../` segments before `assets/`
 * (e.g. `../../../assets/images/foo.png` -> `assets/images/foo.png`).
 *
 * @param {string|null|undefined} src
 * @returns {string|null|undefined}
 */
function normalizeModuleImageSrc(src) {
    if (typeof src !== 'string') {
        return src;
    }
    return src.trim().replace(/^(?:\.\.?\/)+(?=assets\/)/i, '');
}

function formatModuleRow(row) {
    return {
        id: row.id,
        name: row.name,
        link: row.link,
        imagesrc: normalizeModuleImageSrc(row.imagesrc),
        sort_order: row.sort_order != null ? Number(row.sort_order) : 999,
        show_in_sidebar: row.show_in_sidebar === 0 || row.show_in_sidebar === false || row.show_in_sidebar === '0' ? 0 : 1
    };
}

function _resetSidebarModulesSyncCacheForTest() {
    sidebarModulesSynced = false;
    sidebarModulesSyncPromise = null;
}

module.exports = {
    SIDEBAR_MODULES,
    ensureSidebarModulesSynced,
    executeModulesQueryWithSortFallback,
    formatModuleRow,
    normalizeModuleImageSrc,
    isMissingSortOrderColumnError,
    isMissingShowInSidebarColumnError,
    isMissingOptionalModuleColumnError,
    _resetSidebarModulesSyncCacheForTest
};