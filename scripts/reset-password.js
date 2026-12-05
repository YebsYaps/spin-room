// Usage: node scripts/reset-password.js <name> <new password>
// For when someone forgets their password and there is no email reset.
const crypto = require('crypto');
const Database = require('better-sqlite3');
const [name, pw] = process.argv.slice(2);
if (!name || !pw || pw.length < 8 || pw.length > 72) { console.error('Usage: node scripts/reset-password.js <name> <new password (8-72 chars)>'); process.exit(1); }
const db = new Database(process.env.DB_PATH || 'spinroom.db');
const u = db.prepare('SELECT id FROM users WHERE name = ?').get(name);
if (!u) { console.error('No account named ' + name); process.exit(1); }
const salt = crypto.randomBytes(16).toString('hex');
db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, crypto.scryptSync(pw, salt, 64).toString('hex'), u.id);
db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
console.log('Password reset for ' + name + '. They were logged out everywhere.');
