const express = require('express');
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
const port = process.env.PORT || 3000;

/* ================= 可配置项（在 Render 的 Environment 里改） =================
   DATABASE_URL  云数据库连接串（Neon / Supabase / Render Postgres）。
                 设置后数据写在云端，重新部署、休眠都不会丢。不设置则退回本地 SQLite。
   ADMIN_KEY     管理员密码，用于打开 /admin 看谁注册了。不设置时默认 admin888，请务必改掉
   INVITE_CODE   邀请码。设置后，只有知道邀请码的人才能注册，陌生人进不来
   OPEN_REGISTER 设为 false 就彻底关闭注册（只允许已有账号登录）
=========================================================================== */
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin888';
const INVITE_CODE = (process.env.INVITE_CODE || '').trim();
// 邀请码比对：忽略空格与大小写，避免朋友多打一个空格就进不来
const normCode = (s) => String(s || '').replace(/\s+/g, '').toUpperCase();
const OPEN_REGISTER = String(process.env.OPEN_REGISTER || 'true').toLowerCase() !== 'false';

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const USE_PG = /^postgres(ql)?:\/\//i.test(DATABASE_URL);

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ================= 工具 ================= */
function hash(pwd) {
  return crypto.createHash('sha256').update('thai$' + pwd).digest('hex');
}
function nowStr(d) {
  const t = d || new Date();
  const p = n => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}
function ok(res, extra) { res.json(Object.assign({ code: 0 }, extra || {})); }
function bad(res, msg) { res.json({ code: 1, msg: msg || '操作失败' }); }
// 包一层，保证 async 路由里的异常不会把进程搞挂
const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(err => {
  console.error('接口出错：', err && err.message);
  if (!res.headersSent) bad(res, '服务器错误');
});

/* ================= 数据库（Postgres 优先，缺失时退回 SQLite） ================= */
let pool = null;
let lite = null;

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + (++i));
}
async function all(sql, params) {
  const args = params || [];
  if (USE_PG) {
    const r = await pool.query(toPg(sql), args);
    return r.rows || [];
  }
  return new Promise((resolve, reject) => {
    lite.all(sql, args, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}
async function one(sql, params) {
  const rows = await all(sql, params);
  return rows[0] || null;
}
async function run(sql, params) {
  await all(sql, params);
}

async function initDb() {
  if (USE_PG) {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 4,
      idleTimeoutMillis: 30000
    });
    await all(`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      progress TEXT DEFAULT '{}',
      wrongList TEXT DEFAULT '[]',
      created_at TEXT,
      last_active TEXT,
      ip TEXT
    )`);
    // 找回密码申请：用户提交新密码，管理员批准后生效
    await all(`CREATE TABLE IF NOT EXISTS resets (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      newpass TEXT NOT NULL,
      ip TEXT,
      created_at TEXT,
      handled INTEGER DEFAULT 0
    )`);
    console.log('数据库已连接：Postgres（数据永久保存）');
  } else {
    const sqlite3 = require('sqlite3');
    lite = await new Promise((resolve, reject) => {
      const d = new sqlite3.Database('./users.db', err => (err ? reject(err) : resolve(d)));
    });
    await run(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      progress TEXT DEFAULT '{}',
      wrongList TEXT DEFAULT '[]',
      created_at TEXT,
      last_active TEXT,
      ip TEXT
    )`);
    for (const col of ['created_at', 'last_active', 'ip']) {
      try { await run(`ALTER TABLE users ADD COLUMN ${col} TEXT`); } catch (e) { }
    }
    await run(`CREATE TABLE IF NOT EXISTS resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      newpass TEXT NOT NULL,
      ip TEXT,
      created_at TEXT,
      handled INTEGER DEFAULT 0
    )`);
    console.log('数据库已连接：本地 SQLite（重新部署会清空）');
  }
}

/* ================= 注册 ================= */
app.post('/register', wrap(async (req, res) => {
  const { username, password, code } = req.body || {};
  if (!OPEN_REGISTER) return bad(res, '暂时关闭注册，请联系管理员');
  const u = String(username || '').trim();
  const p = String(password || '').trim();
  if (!u || !p) return bad(res, '账号和密码不能为空');
  if (u.length < 2 || u.length > 20) return bad(res, '账号需 2–20 个字符');
  if (p.length < 6) return bad(res, '密码至少 6 位');
  if (INVITE_CODE && normCode(code) !== normCode(INVITE_CODE)) return bad(res, '邀请码错误');

  const exists = await one(`SELECT id FROM users WHERE username = ?`, [u]);
  if (exists) return bad(res, '账号已存在');
  const t = nowStr();
  try {
    await run(
      `INSERT INTO users (username,password,created_at,last_active,ip) VALUES (?,?,?,?,?)`,
      [u, hash(p), t, t, clientIp(req)]
    );
  } catch (e) {
    if (String(e && e.code) === '23505') return bad(res, '账号已存在');
    throw e;
  }
  ok(res, { msg: '注册成功', username: u });
}));

/* ================= 登录 ================= */
app.post('/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  const u = String(username || '').trim();
  const p = String(password || '').trim();
  const row = await one(`SELECT * FROM users WHERE username = ?`, [u]);
  if (!row) return bad(res, '账号密码错误');
  // 兼容早期明文密码
  if (row.password !== p && row.password !== hash(p)) return bad(res, '账号密码错误');
  await run(`UPDATE users SET last_active=?, ip=? WHERE id=?`, [nowStr(), clientIp(req), row.id]);
  ok(res, {
    data: {
      username: row.username,
      progress: row.progress,
      // Postgres 会把未加引号的 wrongList 折叠成小写 wronglist，这里兼容两种
      wrongList: row.wrongList || row.wronglist || '[]'
    }
  });
}));

/* ================= 找回密码（提交申请，管理员批准后生效） ================= */
app.post('/forgot', wrap(async (req, res) => {
  const { username, newPassword } = req.body || {};
  const u = String(username || '').trim();
  const p = String(newPassword || '').trim();
  if (!u) return bad(res, '请输入账号');
  if (p.length < 6) return bad(res, '新密码至少 6 位');
  const row = await one(`SELECT id,username FROM users WHERE username = ?`, [u]);
  if (!row) return bad(res, '账号不存在，请检查拼写；没有账号的话用邀请码注册');
  // 同一账号只保留最新一条待处理申请，避免刷屏
  await run(`DELETE FROM resets WHERE username = ? AND handled = 0`, [u]);
  await run(
    `INSERT INTO resets (username,newpass,ip,created_at,handled) VALUES (?,?,?,?,0)`,
    [row.username, hash(p), clientIp(req), nowStr()]
  );
  ok(res, { msg: '申请已提交，等管理员批准后即可用新密码登录' });
}));

/* ================= 保存进度 ================= */
app.post('/saveProgress', wrap(async (req, res) => {
  const { username, progress, wrongList } = req.body || {};
  if (!username) return bad(res, '未登录');
  await run(
    `UPDATE users SET progress=?, wrongList=?, last_active=? WHERE username=?`,
    [progress || '{}', wrongList || '[]', nowStr(), username]
  );
  ok(res);
}));

/* ================= 管理后台接口 ================= */
app.post('/admin/api', wrap(async (req, res) => {
  const { key, action, username } = req.body || {};
  if (String(key || '') !== ADMIN_KEY) return bad(res, '管理员密码错误');

  if (action === 'delete') {
    if (!username) return bad(res, '缺少账号');
    await run(`DELETE FROM users WHERE username = ?`, [username]);
    await run(`DELETE FROM resets WHERE username = ?`, [username]);
    return ok(res, { msg: '已删除 ' + username });
  }

  // 待处理的找回密码申请
  if (action === 'resets') {
    const rs = await all(`SELECT id,username,ip,created_at FROM resets WHERE handled = 0 ORDER BY id DESC`);
    return ok(res, { data: { resets: rs || [] } });
  }

  // 批准：把用户密码改成申请时填的新密码
  if (action === 'approveReset') {
    const id = Number(req.body.id);
    if (!id) return bad(res, '缺少申请编号');
    const r = await one(`SELECT * FROM resets WHERE id = ? AND handled = 0`, [id]);
    if (!r) return bad(res, '申请不存在或已处理');
    const np = r.newpass || r.newPass;
    if (!np) return bad(res, '申请数据不完整');
    await run(`UPDATE users SET password = ? WHERE username = ?`, [np, r.username]);
    await run(`UPDATE resets SET handled = 1 WHERE username = ?`, [r.username]);
    return ok(res, { msg: '已批准：' + r.username + ' 的密码已更新' });
  }

  // 拒绝：不作改动
  if (action === 'rejectReset') {
    const id = Number(req.body.id);
    if (!id) return bad(res, '缺少申请编号');
    await run(`UPDATE resets SET handled = 2 WHERE id = ?`, [id]);
    return ok(res, { msg: '已忽略该申请' });
  }

  // 管理员直接重置某账号密码（留空则生成随机 6 位）
  if (action === 'resetPwd') {
    if (!username) return bad(res, '缺少账号');
    const target = await one(`SELECT id FROM users WHERE username = ?`, [username]);
    if (!target) return bad(res, '账号不存在');
    let np = String(req.body.newPassword || '').trim();
    if (!np) {
      const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
      np = '';
      for (let i = 0; i < 6; i++) np += chars[crypto.randomInt(0, chars.length)];
    }
    if (np.length < 6) return bad(res, '新密码至少 6 位');
    await run(`UPDATE users SET password = ? WHERE username = ?`, [hash(np), username]);
    await run(`UPDATE resets SET handled = 1 WHERE username = ?`, [username]);
    return ok(res, { password: np, msg: '密码已重置' });
  }

  const rows = await all(`SELECT username,created_at,last_active,ip,progress,wrongList FROM users ORDER BY id DESC`);
  const today = nowStr().slice(0, 10);
  let todayNew = 0;
  const users = (rows || []).map(r => {
    let pr = {};
    let wl = [];
    try { pr = JSON.parse(r.progress || '{}'); } catch (e) { }
    try { wl = JSON.parse(r.wronglist || r.wrongList || '[]'); } catch (e) { }
    const created = r.created_at || '';
    if (created.slice(0, 10) === today) todayNew++;
    return {
      username: r.username,
      created_at: created || '（早期账号）',
      last_active: r.last_active || '—',
      ip: r.ip || '—',
      done: pr.done ? Object.keys(pr.done).length : 0,
      fav: pr.fav ? Object.keys(pr.fav).length : 0,
      bad: Array.isArray(wl) ? wl.length : (Array.isArray(pr.bad) ? pr.bad.length : 0)
    };
  });
  const pendingRow = await one(`SELECT COUNT(*) AS n FROM resets WHERE handled = 0`);
  const pendingResets = Number((pendingRow && (pendingRow.n || pendingRow.count)) || 0);
  ok(res, {
    data: {
      users,
      total: users.length,
      todayNew,
      pendingResets,
      inviteOn: !!INVITE_CODE,
      registerOpen: OPEN_REGISTER,
      storage: USE_PG ? 'postgres' : 'sqlite'
    }
  });
}));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/admin.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/index.html'));
});

/* ================= 启动 ================= */
initDb()
  .then(() => {
    app.listen(port, () => {
      console.log(`服务启动，端口：${port}`);
      console.log(`注册：${OPEN_REGISTER ? (INVITE_CODE ? '需邀请码' : '开放') : '已关闭'}`);
      console.log(`存储：${USE_PG ? 'Postgres（持久）' : 'SQLite（临时）'}`);
    });
  })
  .catch(err => {
    console.error('数据库初始化失败：', err && err.message);
    process.exit(1);
  });
