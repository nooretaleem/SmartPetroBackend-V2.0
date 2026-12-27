const db = require('../models/db');
const bcrypt = require("bcrypt");
const generateAccessToken = require("../util/generateAccessToken");
const {
    ensureSidebarModulesSynced,
    executeModulesQueryWithSortFallback,
    formatModuleRow
} = require('../helpers/sidebarModulesSync');

exports.getAllUsers = async (req, res) => {
    try {
        const [rows] = await db.execute('SELECT * FROM users');
        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error' });
    }
};
exports.login = async (req, res) => {
    try {
        const email = req.body.username;
        const password = req.body.password;

        if (!email || !password) {
            return res.status(400).json({ message: 'Email and password are required' });
        }

        // Database query wrapped in dedicated try/catch for granular error reporting
        let rows;
        try {
            const [queryResult] = await db.execute(
                'Select users.id,users.password, users.email, users.name, roles.roletype from users Inner Join '
                + ' roles on users.roleid=roles.id where email = ?',
                [email]
            );
            rows = queryResult;
        } catch (dbError) {
            console.error('❌ Database query error in login controller:', {
                message: dbError.message,
                code: dbError.code,
                errno: dbError.errno,
                syscall: dbError.syscall,
                fatal: dbError.fatal
            });
            return res.status(500).json({
                message: 'Database connection error during login. Please try again.',
                code: dbError.code || 'DB_ERROR'
            });
        }

        if (!rows || rows.length === 0) {
            console.log("--------> User does not exist");
            return res.status(401).json({ message: 'Incorrect email or password' });
        }

        const hashedPassword = rows[0].password;
        const userrole = rows[0].roletype;
        const userid = rows[0].id;
        const username = rows[0].name || rows[0].email; // Use name if available, else use email

        // Compare password with hashed password using Promise-based await
        try {
            const isMatch = await bcrypt.compare(password, hashedPassword);
            if (isMatch) {
                console.log("---------> Login Successful");
                // Generate access token
                const token = generateAccessToken({ email: email, userid: userid });
                return res.json({
                    accessToken: token,
                    role: userrole,
                    expiry: new Date().getTime() + 30 * 24 * 60 * 60 * 1000,
                    userid: userid,
                    name: username
                });
            } else {
                console.log("---------> Password Incorrect");
                return res.status(401).json({ message: 'Incorrect email or password' });
            }
        } catch (bcryptError) {
            console.error("❌ Error comparing password:", bcryptError);
            return res.status(500).json({ message: 'Authentication Error' });
        }
    } catch (err) {
        console.error('❌ Unexpected error in login controller:', err);
        return res.status(500).json({ message: 'Server Error' });
    }
};

exports.signup = async (req, res) => {
    //const { name, password, email } = req.body;
    const name = req.body.name;
    const email = req.body.email;
    const password = req.body.password;

    try {
        //const [rows] = await db.execute('SELECT * FROM users WHERE email = ?',email);
        const [rows] = await db.execute('SELECT * FROM users WHERE email = ?', [
            email,
        ]);
        if (rows.length != 0) {

            console.log("------> User already exists");
            res.sendStatus(409);
        }
        else {
            hashPassword(password).then(async (hash) => {
                //console.log(hash); // the hashed password is available here
                const createdBy = req.body.CB || req.body.MB || 'System';
                const [result] = await db.execute(
                    'INSERT INTO users (name, password, email, CB, MB) VALUES (?, ?, ?, ?, ?)',
                    [name, hash, email, createdBy, createdBy]
                );
                const [data] = await db.execute('SELECT * FROM users WHERE id = ?', [
                    result.insertId,
                ]);
                res.json(data[0]);
            }).catch((err) => {
                console.error(err);
            });

            /* bcrypt.genSalt(10, function (err, salt) {
                hashedPassword=bcrypt.hash(password, salt, function (err, hash) {
                    
                    // console.log(hashedPassword);
                });
            }); */
        }



    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error' });
    }
};
function hashPassword(password) {
    return new Promise((resolve, reject) => {
        bcrypt.genSalt(10, function (err, salt) {
            bcrypt.hash(password, salt, function (err, hash) {
                if (err) {
                    reject(err);
                } else {
                    resolve(hash);
                }
            });
        });
    });
}

exports.getCurrentUser = async (req, res) => {
    try {
        const userid = req.query.userid;

        if (!userid) {
            return res.status(400).json({ message: 'User ID is required' });
        }

        const [rows] = await db.execute('SELECT id, name, email FROM users WHERE id = ?', [userid]);

        if (rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        res.json(rows[0]);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error' });
    }
};

exports.ensureSidebarModulesSynced = ensureSidebarModulesSynced;

exports.getAlowedModules = async (req, res) => {
    const username = req.query.username;

    if (!username) {
        return res.status(400).json({ message: 'Username is required' });
    }

    try {
        await ensureSidebarModulesSynced(db);

        const primarySql =
            'SELECT DISTINCT m.id, m.name, m.link, m.imagesrc, m.sort_order, COALESCE(m.show_in_sidebar, 1) AS show_in_sidebar' +
            ' FROM users u' +
            ' INNER JOIN roles r ON u.roleid = r.id' +
            ' INNER JOIN modulesassignment ma ON ma.roleid = r.id' +
            ' INNER JOIN modules m ON m.id = ma.moduleid' +
            ' WHERE u.email = ?' +
            ' ORDER BY COALESCE(m.sort_order, 999) ASC, m.id ASC';

        const fallbackSql =
            'SELECT DISTINCT m.id, m.name, m.link, m.imagesrc, 999 AS sort_order, 1 AS show_in_sidebar' +
            ' FROM users u' +
            ' INNER JOIN roles r ON u.roleid = r.id' +
            ' INNER JOIN modulesassignment ma ON ma.roleid = r.id' +
            ' INNER JOIN modules m ON m.id = ma.moduleid' +
            ' WHERE u.email = ?' +
            ' ORDER BY m.id ASC';

        const [rows] = await executeModulesQueryWithSortFallback(db, primarySql, fallbackSql, [username]);
        res.status(200).json((rows || []).map(formatModuleRow));
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: err });
    }

};

