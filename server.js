const express = require('express'), fs = require('fs');
const { PORT = 3000, BOT_TOKEN, FAMILY_CODE = 'changeme', DATA_FILE = 'data.json', DATABASE_URL } = process.env;
const BASE = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;   // public https URL of this server
const pool = DATABASE_URL ? new (require('pg').Pool)({ connectionString: DATABASE_URL }) : null;

// ---- Storage: Postgres if DATABASE_URL is set (survives restarts), else a local JSON file (dev only) ----
let db = { items: {}, members: {}, board: {} };
async function load() {
  let v;
  if (pool) {
    await pool.query('create table if not exists kv(k text primary key, v jsonb)');
    v = (await pool.query("select v from kv where k='db'")).rows[0]?.v;
  } else if (fs.existsSync(DATA_FILE)) v = JSON.parse(fs.readFileSync(DATA_FILE));
  if (v) db = { ...db, ...v };
}
let chain = Promise.resolve();
const save = () => { chain = chain.then(() => pool
  ? pool.query("insert into kv values('db',$1) on conflict(k) do update set v=excluded.v", [JSON.stringify(db)])
  : fs.writeFileSync(DATA_FILE, JSON.stringify(db))).catch(console.error); };

const key = n => String(n || '').trim().toLowerCase();
const low = i => !i.deleted && Number(i.qty) <= Number(i.min);
const boardList = () => Object.values(db.board).sort((a, b) => b.ts - a.ts);
const everyone = () => Object.values(db.members);

const tg = (m, b) => !BOT_TOKEN ? Promise.resolve({}) :
  fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${m}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    .then(r => r.json()).catch(() => ({}));
const say = (chat, text) => tg('sendMessage', { chat_id: chat, text });

// Low-stock alert: assigned person, or everyone if unassigned
function notify(i) {
  const a = db.members[key(i.assignee)];
  (a ? [a] : everyone()).forEach(m => say(m.chat, `⚠️ ${i.name} is running low (${i.qty} left)`));
}

// ---- Web API ----
const app = express();
app.use(express.json());

app.post('/tg/:t', (q, s) => {                       // Telegram webhook
  if (q.params.t !== BOT_TOKEN) return s.sendStatus(403);
  try { handle(q.body.message); save(); } catch (e) { console.error(e); }
  s.sendStatus(200);
});

app.use('/api', (q, s, n) => q.get('x-code') === FAMILY_CODE ? n() : s.sendStatus(401));
app.post('/api/sync', (q, s) => {
  for (const i of q.body.items || []) {
    const o = db.items[i.id];
    if (o && o.ts >= i.ts) continue;           // last write wins
    db.items[i.id] = i;
    if (low(i) && !(o && low(o))) notify(i);   // only on crossing into "low"
  }
  save();
  s.json({ items: Object.values(db.items), members: everyone().map(m => m.name), board: boardList() });
});
app.post('/api/board', (q, s) => {               // add a dashboard task/message, notify everyone
  const text = String(q.body.text || '').trim().slice(0, 500), by = String(q.body.by || '').trim().slice(0, 40);
  const kind = q.body.kind === 'message' ? 'message' : 'task';
  if (!text) return s.sendStatus(400);
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  db.board[id] = { id, kind, text, by, ts: Date.now() };
  save();
  const head = kind === 'task' ? `📌 New task from ${by}:` : `💬 ${by} on the dashboard:`;
  everyone().forEach(m => say(m.chat, `${head}\n${text}`));
  s.json(boardList());
});
app.delete('/api/board/:id', (q, s) => { delete db.board[q.params.id]; save(); s.json(boardList()); });  // anyone can delete
app.use(express.static('public'));

// ---- Telegram bot ----
function handle(m) {
  if (!m || !m.text) return;
  const chat = m.chat.id, t = m.text.trim();
  let x;
  if ((x = t.match(/^\/start(?:@\w+)?\s+(\S+)\s+(.+)/))) {
    if (x[1] !== FAMILY_CODE) return say(chat, 'Wrong family code.');
    db.members[key(x[2])] = { name: x[2].trim(), chat };
    return say(chat, `Hi ${x[2].trim()}! You're in.\n/low – items running low\n@Name text – message one person\nplain text – message everyone`);
  }
  const me = everyone().find(v => v.chat === chat);
  if (!me) return say(chat, 'Send: /start FAMILYCODE YourName');
  if (t === '/low') {
    const l = Object.values(db.items).filter(low);
    return say(chat, l.length ? l.map(i => `• ${i.name}: ${i.qty}${i.assignee ? ' (' + i.assignee + ')' : ''}`).join('\n') : 'Nothing is low 🎉');
  }
  const d = t.match(/^(?:\/to\s+|@)(\S+)\s+([\s\S]+)/);
  if (d) {
    const r = db.members[key(d[1])];
    return r ? say(r.chat, `💬 ${me.name}: ${d[2]}`) : say(chat, `No member named ${d[1]}`);
  }
  if (t[0] === '/') return say(chat, 'Commands: /low, /to Name text');
  everyone().filter(v => v !== me).forEach(v => say(v.chat, `💬 ${me.name}: ${t}`));
}

load().then(async () => {
  app.listen(PORT, () => console.log('Listening on', PORT));
  if (!BOT_TOKEN) return console.log('BOT_TOKEN not set: Telegram disabled');
  if (!BASE) return console.log('Set PUBLIC_URL so Telegram can reach the webhook');
  const r = await tg('setWebhook', { url: `${BASE}/tg/${BOT_TOKEN}` });
  console.log('Webhook set:', r.ok);
});
