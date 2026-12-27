const jwt = require("jsonwebtoken")
//const config=require('../config/config.json');
const config = require('../config/config'); // Use config.js instead of config.json



/* function generateAccessToken (user) {
return jwt.sign(user, config.privateKey, {expiresIn: "15m"})
}

module.exports=generateAccessToken */


function generateAccessToken(user) {
    // Get private key from config (which reads from .env)
    const privateKey = config.jwtSecret || config.privateKey || process.env.JWT_SECRET;

    if (!privateKey) {
        console.error('❌ JWT secret is not configured!');
        throw new Error('JWT_SECRET must be defined in environment variables');
    }

    // Use the same structure as before but with config
    return jwt.sign(
        user, // Keep the same user object
        privateKey,
        { expiresIn: config.jwtExpiresIn || "15m" }
    );
}

module.exports = generateAccessToken;