require('dotenv').config();
const mysql = require('mysql2/promise');

// One pool shared by the whole app. All queries use ? placeholders (no SQL injection).
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'quietspot_db',
  waitForConnections: true,
  connectionLimit: 10,
  dateStrings: true          // DATE/TIME come back as plain strings, not JS Date objects
});

module.exports = pool;
