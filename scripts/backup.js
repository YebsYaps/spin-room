// Usage: node scripts/backup.js <output file>    (safe to run while the server is running)
const Database = require('better-sqlite3');
const out = process.argv[2];
if (!out) { console.error('Usage: node scripts/backup.js <output file>'); process.exit(1); }
const db = new Database(process.env.DB_PATH || 'spinroom.db', { readonly: true });
db.backup(out).then(() => { console.log('Backup written to ' + out); db.close(); }).catch(e => { console.error(e.message); process.exit(1); });
