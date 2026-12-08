require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const db = require('./db');

const app = express();
const SECRET = process.env.JWT_SECRET || 'dev_secret_change_me';
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));   // the frontend

// ---------- helpers ----------
const wrap = fn => (req, res) => fn(req, res).catch(err => {
  console.error(err);
  if (err.sqlState === '45000' || err.errno === 3819)
    return res.status(409).json({ error: 'Not enough seats available' });
  if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Already exists (duplicate)' });
  if (err.code === 'ER_ROW_IS_REFERENCED_2') return res.status(409).json({ error: 'Cannot delete: it is still used by bookings' });
  res.status(500).json({ error: 'Server error' });
});

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    req.user = jwt.verify(h.replace('Bearer ', ''), SECRET);
    next();
  } catch (e) { res.status(401).json({ error: 'Please login first' }); }
}
const needRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'Not allowed' });

// ---------- 1,2) register / login ----------
app.post('/api/register', wrap(async (req, res) => {
  const { full_name, email, password, phone, university } = req.body;
  if (!full_name || !email || !password || password.length < 6)
    return res.status(400).json({ error: 'Name, email and password (min 6 chars) required' });
  const hash = await bcrypt.hash(password, 10);
  await db.execute(
    'INSERT INTO Users (full_name, email, password_hash, phone, university) VALUES (?, ?, ?, ?, ?)',
    [full_name, email, hash, phone || null, university || null]);   // role is always Student
  res.status(201).json({ message: 'Registered. Now login.' });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body;
  const [rows] = await db.execute(
    'SELECT user_id, full_name, email, password_hash, role FROM Users WHERE email = ?', [email || '']);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password || '', u.password_hash)))
    return res.status(401).json({ error: 'Wrong email or password' });
  const token = jwt.sign({ user_id: u.user_id, role: u.role, name: u.full_name }, SECRET, { expiresIn: '7d' });
  res.json({ token, user: { user_id: u.user_id, full_name: u.full_name, role: u.role } });
}));

// ---------- 3) discover / search / filter ----------
app.get('/api/facilities', wrap(async (req, res) => {
  const [rows] = await db.execute('SELECT facility_id, facility_name, icon FROM Facilities ORDER BY facility_name');
  res.json(rows);
}));

// GET /api/places?q=&city=&noise=&facilities=1,2
app.get('/api/places', wrap(async (req, res) => {
  const { q, city, noise, facilities } = req.query;
  let sql = `SELECT p.place_id, p.name, p.city, p.address, p.noise_level, p.opening_time,
                    p.closing_time, p.image_url, pr.avg_rating, pr.total_reviews
             FROM Places p JOIN Place_Ratings pr ON pr.place_id = p.place_id WHERE 1=1`;
  const params = [];
  if (q)     { sql += ' AND (p.name LIKE ? OR p.city LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  if (city)  { sql += ' AND p.city = ?'; params.push(city); }
  if (noise) { sql += ' AND p.noise_level = ?'; params.push(noise); }
  const ids = (facilities || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (ids.length) {
    sql += ` AND p.place_id IN (SELECT pf.place_id FROM Place_Facilities pf
             WHERE pf.facility_id IN (${ids.map(() => '?').join(',')})
             GROUP BY pf.place_id HAVING COUNT(DISTINCT pf.facility_id) = ?)`;
    params.push(...ids, ids.length);
  }
  sql += ' ORDER BY pr.avg_rating DESC, pr.total_reviews DESC';
  const [rows] = await db.execute(sql, params);
  res.json(rows);
}));

// ---------- 4) place details ----------
app.get('/api/places/:id', wrap(async (req, res) => {
  const id = req.params.id;
  const [p] = await db.execute(
    `SELECT p.*, pr.avg_rating, pr.total_reviews FROM Places p
     JOIN Place_Ratings pr ON pr.place_id = p.place_id WHERE p.place_id = ?`, [id]);
  if (!p[0]) return res.status(404).json({ error: 'Place not found' });
  const [facilities] = await db.execute(
    `SELECT f.facility_id, f.facility_name, f.icon FROM Place_Facilities pf
     JOIN Facilities f ON f.facility_id = pf.facility_id WHERE pf.place_id = ?`, [id]);
  const [reviews] = await db.execute(
    `SELECT r.review_id, r.user_id, u.full_name, r.rating, r.comment, r.created_at FROM Reviews r
     JOIN Users u ON u.user_id = r.user_id WHERE r.place_id = ? ORDER BY r.created_at DESC`, [id]);
  const [slots] = await db.execute(
    `SELECT availability_id, slot_date, start_time, end_time, total_seats, seats_available
     FROM Availability WHERE place_id = ? ORDER BY slot_date, start_time`, [id]);
  res.json({ ...p[0], facilities, reviews, slots });
}));

// ---------- 5) seats for a date ----------
app.get('/api/places/:id/availability', wrap(async (req, res) => {
  const [rows] = await db.execute(
    `SELECT availability_id, start_time, end_time, total_seats, seats_available
     FROM Availability WHERE place_id = ? AND slot_date = ? ORDER BY start_time`,
    [req.params.id, req.query.date || '']);
  res.json(rows);
}));

// ---------- 6,7,8) bookings ----------
app.post('/api/bookings', auth, wrap(async (req, res) => {
  const { availability_id } = req.body;
  const seats = Number(req.body.seats_booked || 1);
  if (!availability_id || !Number.isInteger(seats) || seats < 1)
    return res.status(400).json({ error: 'availability_id and seats_booked (>=1) required' });
  const [dup] = await db.execute(
    `SELECT COUNT(*) AS c FROM Bookings WHERE user_id = ? AND availability_id = ? AND status = 'Confirmed'`,
    [req.user.user_id, availability_id]);
  if (dup[0].c > 0) return res.status(409).json({ error: 'You already booked this slot' });
  await db.execute(  // the trigger reduces seats_available, or blocks if not enough
    'INSERT INTO Bookings (user_id, availability_id, seats_booked) VALUES (?, ?, ?)',
    [req.user.user_id, availability_id, seats]);
  res.status(201).json({ message: 'Booking confirmed' });
}));

app.get('/api/my-bookings', auth, wrap(async (req, res) => {
  const [rows] = await db.execute(
    `SELECT b.booking_id, p.name AS place, p.address, a.slot_date, a.start_time, a.end_time,
            b.seats_booked, b.status
     FROM Bookings b JOIN Availability a ON a.availability_id = b.availability_id
     JOIN Places p ON p.place_id = a.place_id WHERE b.user_id = ?
     ORDER BY a.slot_date DESC, a.start_time DESC`, [req.user.user_id]);
  res.json(rows);
}));

app.put('/api/bookings/:id/cancel', auth, wrap(async (req, res) => {
  const [r] = await db.execute(
    `UPDATE Bookings SET status = 'Cancelled' WHERE booking_id = ? AND user_id = ? AND status = 'Confirmed'`,
    [req.params.id, req.user.user_id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'No active booking found' });
  res.json({ message: 'Booking cancelled' });
}));

// ---------- 9) reviews ----------
app.post('/api/places/:id/reviews', auth, wrap(async (req, res) => {
  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5)
    return res.status(400).json({ error: 'Rating must be 1 to 5' });
  await db.execute(
    `INSERT INTO Reviews (user_id, place_id, rating, comment) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE rating = VALUES(rating), comment = VALUES(comment), created_at = CURRENT_TIMESTAMP`,
    [req.user.user_id, req.params.id, rating, req.body.comment || null]);
  res.json({ message: 'Review saved' });
}));

app.delete('/api/reviews/:id', auth, wrap(async (req, res) => {
  await db.execute('DELETE FROM Reviews WHERE review_id = ? AND user_id = ?', [req.params.id, req.user.user_id]);
  res.json({ message: 'Review deleted' });
}));

// ---------- 10) favorites ----------
app.get('/api/favorites', auth, wrap(async (req, res) => {
  const [rows] = await db.execute(
    `SELECT p.place_id, p.name, p.city, p.noise_level, p.image_url, pr.avg_rating
     FROM Favorites fav JOIN Places p ON p.place_id = fav.place_id
     JOIN Place_Ratings pr ON pr.place_id = p.place_id WHERE fav.user_id = ? ORDER BY fav.saved_at DESC`,
    [req.user.user_id]);
  res.json(rows);
}));
app.post('/api/favorites/:placeId', auth, wrap(async (req, res) => {
  await db.execute('INSERT IGNORE INTO Favorites (user_id, place_id) VALUES (?, ?)', [req.user.user_id, req.params.placeId]);
  res.json({ message: 'Saved' });
}));
app.delete('/api/favorites/:placeId', auth, wrap(async (req, res) => {
  await db.execute('DELETE FROM Favorites WHERE user_id = ? AND place_id = ?', [req.user.user_id, req.params.placeId]);
  res.json({ message: 'Removed' });
}));

// ---------- 11,12) place owner / admin ----------
const manager = [auth, needRole('Place_Owner', 'Admin')];

async function canManage(req, placeId) {
  if (req.user.role === 'Admin') return true;
  const [r] = await db.execute('SELECT owner_id FROM Places WHERE place_id = ?', [placeId]);
  return r[0] && r[0].owner_id === req.user.user_id;
}

app.post('/api/places', ...manager, wrap(async (req, res) => {
  const b = req.body;
  if (!b.name || !b.address || !b.city || !b.opening_time || !b.closing_time || !(b.total_seats > 0))
    return res.status(400).json({ error: 'name, address, city, times and total_seats required' });
  const [r] = await db.execute(
    `INSERT INTO Places (owner_id, name, description, address, city, noise_level, opening_time,
                         closing_time, total_seats, image_url) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [req.user.user_id, b.name, b.description || null, b.address, b.city, b.noise_level || 'Quiet',
     b.opening_time, b.closing_time, b.total_seats, b.image_url || null]);
  res.status(201).json({ place_id: r.insertId });
}));

app.put('/api/places/:id', ...manager, wrap(async (req, res) => {
  if (!(await canManage(req, req.params.id))) return res.status(403).json({ error: 'Not your place' });
  const b = req.body;
  await db.execute(
    `UPDATE Places SET name=?, description=?, address=?, city=?, noise_level=?, opening_time=?,
            closing_time=?, total_seats=?, image_url=? WHERE place_id=?`,
    [b.name, b.description || null, b.address, b.city, b.noise_level, b.opening_time,
     b.closing_time, b.total_seats, b.image_url || null, req.params.id]);
  res.json({ message: 'Updated' });
}));

app.delete('/api/places/:id', ...manager, wrap(async (req, res) => {
  if (!(await canManage(req, req.params.id))) return res.status(403).json({ error: 'Not your place' });
  await db.execute('DELETE FROM Places WHERE place_id = ?', [req.params.id]);
  res.json({ message: 'Deleted' });
}));

app.post('/api/places/:id/slots', ...manager, wrap(async (req, res) => {
  if (!(await canManage(req, req.params.id))) return res.status(403).json({ error: 'Not your place' });
  const { slot_date, start_time, end_time } = req.body;
  const total_seats = Number(req.body.total_seats);
  if (!slot_date || !start_time || !end_time || !(total_seats > 0))
    return res.status(400).json({ error: 'Date, start time, end time and seats are required' });
  if (end_time <= start_time) return res.status(400).json({ error: 'End time must be after start time' });
  await db.execute(
    `INSERT INTO Availability (place_id, slot_date, start_time, end_time, total_seats, seats_available)
     VALUES (?, ?, ?, ?, ?, ?)`, [req.params.id, slot_date, start_time, end_time, total_seats, total_seats]);
  res.status(201).json({ message: 'Slot added' });
}));

app.get('/api/places/:id/bookings', ...manager, wrap(async (req, res) => {
  if (!(await canManage(req, req.params.id))) return res.status(403).json({ error: 'Not your place' });
  const [rows] = await db.execute(
    `SELECT b.booking_id, u.full_name, a.slot_date, a.start_time, a.end_time, b.seats_booked, b.status
     FROM Bookings b JOIN Users u ON u.user_id = b.user_id
     JOIN Availability a ON a.availability_id = b.availability_id
     WHERE a.place_id = ? ORDER BY a.slot_date, a.start_time`, [req.params.id]);
  res.json(rows);
}));

// ---------- profile ----------
app.put('/api/profile', auth, wrap(async (req, res) => {
  const { full_name, phone, university } = req.body;
  await db.execute('UPDATE Users SET full_name=?, phone=?, university=? WHERE user_id=?',
    [full_name, phone || null, university || null, req.user.user_id]);
  res.json({ message: 'Profile updated' });
}));


// ---------- profile ----------
app.get('/api/profile', auth, wrap(async (req, res) => {
  const [r] = await db.execute(
    'SELECT user_id, full_name, email, phone, university, role FROM Users WHERE user_id = ?', [req.user.user_id]);
  if (!r[0]) return res.status(404).json({ error: 'User not found' });
  res.json(r[0]);
}));

app.put('/api/password', auth, wrap(async (req, res) => {
  const { old_password, new_password } = req.body;
  if (!new_password || new_password.length < 6)
    return res.status(400).json({ error: 'New password must be at least 6 characters' });
  const [r] = await db.execute('SELECT password_hash FROM Users WHERE user_id = ?', [req.user.user_id]);
  if (!r[0] || !(await bcrypt.compare(old_password || '', r[0].password_hash)))
    return res.status(400).json({ error: 'Old password is wrong' });
  await db.execute('UPDATE Users SET password_hash = ? WHERE user_id = ?',
    [await bcrypt.hash(new_password, 10), req.user.user_id]);
  res.json({ message: 'Password changed' });
}));

// ---------- owner / admin: my places, slots, facilities ----------
app.get('/api/my-places', ...manager, wrap(async (req, res) => {
  const admin = req.user.role === 'Admin';
  const [rows] = await db.execute(
    `SELECT p.place_id, p.name, p.city, p.address, p.noise_level, p.total_seats,
            (SELECT COUNT(*) FROM Availability a WHERE a.place_id = p.place_id) AS slots
     FROM Places p ${admin ? '' : 'WHERE p.owner_id = ?'} ORDER BY p.name`,
    admin ? [] : [req.user.user_id]);
  res.json(rows);
}));

app.put('/api/places/:id/facilities', ...manager, wrap(async (req, res) => {
  if (!(await canManage(req, req.params.id))) return res.status(403).json({ error: 'Not your place' });
  const ids = (req.body.facility_ids || []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('DELETE FROM Place_Facilities WHERE place_id = ?', [req.params.id]);
    for (const f of ids)
      await conn.execute('INSERT INTO Place_Facilities (place_id, facility_id) VALUES (?, ?)', [req.params.id, f]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  res.json({ message: 'Facilities saved' });
}));

app.delete('/api/slots/:id', ...manager, wrap(async (req, res) => {
  const [r] = await db.execute('SELECT place_id FROM Availability WHERE availability_id = ?', [req.params.id]);
  if (!r[0]) return res.status(404).json({ error: 'Slot not found' });
  if (!(await canManage(req, r[0].place_id))) return res.status(403).json({ error: 'Not your place' });
  await db.execute('DELETE FROM Availability WHERE availability_id = ?', [req.params.id]);
  res.json({ message: 'Slot deleted' });
}));

// ---------- reports (owner: own places, admin: all places) ----------
app.get('/api/reports', ...manager, wrap(async (req, res) => {
  const admin = req.user.role === 'Admin';
  const scope = admin ? '1=1' : 'p.owner_id = ?';
  const P = admin ? [] : [req.user.user_id];

  const [places]   = await db.execute(`SELECT COUNT(*) AS c FROM Places p WHERE ${scope}`, P);
  const [byStatus] = await db.execute(
    `SELECT b.status, COUNT(*) AS bookings, COALESCE(SUM(b.seats_booked), 0) AS seats
     FROM Bookings b JOIN Availability a ON a.availability_id = b.availability_id
     JOIN Places p ON p.place_id = a.place_id WHERE ${scope} GROUP BY b.status`, P);
  const [monthly] = await db.execute(
    `SELECT DATE_FORMAT(a.slot_date, '%Y-%m') AS booking_month, COUNT(b.booking_id) AS total_bookings,
            COALESCE(SUM(b.seats_booked), 0) AS total_seats_booked
     FROM Places p JOIN Availability a ON a.place_id = p.place_id
     JOIN Bookings b ON b.availability_id = a.availability_id
     WHERE ${scope} AND b.status <> 'Cancelled'
     GROUP BY DATE_FORMAT(a.slot_date, '%Y-%m') ORDER BY booking_month`, P);
  const [top] = await db.execute(
    `SELECT p.name, COUNT(b.booking_id) AS bookings, COALESCE(SUM(b.seats_booked), 0) AS seats
     FROM Places p LEFT JOIN Availability a ON a.place_id = p.place_id
     LEFT JOIN Bookings b ON b.availability_id = a.availability_id AND b.status <> 'Cancelled'
     WHERE ${scope} GROUP BY p.place_id, p.name ORDER BY bookings DESC, seats DESC`, P);
  const [util] = await db.execute(
    `SELECT p.name, COALESCE(SUM(a.total_seats), 0) AS offered,
            COALESCE(SUM(a.total_seats - a.seats_available), 0) AS booked
     FROM Places p LEFT JOIN Availability a ON a.place_id = p.place_id
     WHERE ${scope} GROUP BY p.place_id, p.name ORDER BY p.name`, P);
  const [ratings] = await db.execute(
    `SELECT pr.name, pr.avg_rating, pr.total_reviews FROM Place_Ratings pr
     JOIN Places p ON p.place_id = pr.place_id WHERE ${scope} ORDER BY pr.avg_rating DESC, pr.total_reviews DESC`, P);
  let users = [];
  if (admin) [users] = await db.execute('SELECT role, COUNT(*) AS c FROM Users GROUP BY role');
  res.json({ scope: admin ? 'all' : 'own', places: places[0].c, by_status: byStatus, monthly, top, util, ratings, users });
}));

// ---------- admin: users ----------
const adminOnly = [auth, needRole('Admin')];
app.get('/api/admin/users', ...adminOnly, wrap(async (req, res) => {
  const [rows] = await db.execute(
    'SELECT user_id, full_name, email, phone, university, role, created_at FROM Users ORDER BY created_at DESC, user_id DESC');
  res.json(rows);
}));
app.put('/api/admin/users/:id/role', ...adminOnly, wrap(async (req, res) => {
  const role = req.body.role;
  if (!['Student', 'Place_Owner', 'Admin'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (Number(req.params.id) === req.user.user_id) return res.status(400).json({ error: 'You cannot change your own role' });
  await db.execute('UPDATE Users SET role = ? WHERE user_id = ?', [role, req.params.id]);
  res.json({ message: 'Role updated. The user must login again to get the new role.' });
}));
app.delete('/api/admin/users/:id', ...adminOnly, wrap(async (req, res) => {
  if (Number(req.params.id) === req.user.user_id) return res.status(400).json({ error: 'You cannot delete yourself' });
  await db.execute('DELETE FROM Users WHERE user_id = ?', [req.params.id]);
  res.json({ message: 'User deleted' });
}));

// ---------- start (test the DB connection first) ----------
const PORT = process.env.PORT || 3000;
db.query('SELECT 1').then(() => {
  console.log('MySQL connected');
  app.listen(PORT, () => console.log(`QuietSpot running: http://localhost:${PORT}`));
}).catch(e => {
  console.error('Cannot connect to MySQL:', e.message);
  console.error('Check DB_USER / DB_PASSWORD / DB_NAME in your .env file and that MySQL is running.');
  process.exit(1);
});
