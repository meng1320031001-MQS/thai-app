const express = require('express');
const path = require('path');
const cors = require('cors');
const crypto = require('crypto');

// 发信走 Brevo：优先用 IPv4 解析，某些网络下 IPv6 出口会被 Brevo 判成未授权 IP
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (e) { }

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

// 邮件（Brevo 走 HTTPS 接口，Render 免费实例封了 SMTP 端口，所以不能用 nodemailer）
const BREVO_KEY = (process.env.BREVO_KEY || '').trim();
const MAIL_FROM = (process.env.MAIL_FROM || '').trim();
const MAIL_NAME = (process.env.MAIL_NAME || '泰语学习站').trim();
const APP_URL = (process.env.APP_URL || 'https://thai-app-f5vn.onrender.com').replace(/\/+$/, '');
const MAIL_ON = !!(BREVO_KEY && MAIL_FROM);
const TOKEN_TTL = 30 * 60 * 1000; // 重置链接 30 分钟有效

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

/* ================= 发信（Brevo 事务邮件 API，走 443 端口） ================= */
function normMail(s) {
  return String(s || '').trim().toLowerCase();
}
function mailOk(s) {
  return /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(String(s || ''));
}
function maskMail(m) {
  const s = String(m || '');
  const i = s.indexOf('@');
  if (i < 1) return s;
  const head = s.slice(0, Math.min(2, i));
  return head + '***' + s.slice(i);
}
async function sendMail(to, subject, html) {
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: MAIL_NAME, email: MAIL_FROM },
      to: [{ email: to }],
      subject: subject,
      htmlContent: html
    })
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error('发信失败 ' + r.status + ' ' + String(t).slice(0, 300));
  }
  return true;
}
function resetMailHtml(username, link) {
  return `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#222">
  <h2 style="margin:0 0 12px;font-size:18px">重置泰语学习站的登录密码</h2>
  <p style="line-height:1.7;margin:0 0 16px">你好，<b>${username}</b>：<br>有人（应该是你）申请重置这个账号的密码。点下面的按钮设置新密码，链接 <b>30 分钟内有效</b>，且只能用一次。</p>
  <p style="margin:0 0 20px"><a href="${link}" style="display:inline-block;background:#10a37f;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600">设置新密码</a></p>
  <p style="line-height:1.7;margin:0 0 16px;font-size:13px;color:#666">按钮点不开就把下面这行复制到浏览器地址栏：<br><span style="word-break:break-all;color:#10a37f">${link}</span></p>
  <p style="line-height:1.7;margin:0;font-size:13px;color:#666">如果不是你本人操作，忽略这封邮件即可，原来的密码不会变。</p>
</div>`;
}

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
      email TEXT,
      progress TEXT DEFAULT '{}',
      wrongList TEXT DEFAULT '[]',
      created_at TEXT,
      last_active TEXT,
      ip TEXT
    )`);
    // 老库补列（Postgres 支持 IF NOT EXISTS）
    await all(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`);
    // 邮件重置令牌：只存哈希，30 分钟过期，一次有效
    await all(`CREATE TABLE IF NOT EXISTS mail_tokens (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at TEXT,
      expires_at TEXT,
      used INTEGER DEFAULT 0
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
      email TEXT,
      progress TEXT DEFAULT '{}',
      wrongList TEXT DEFAULT '[]',
      created_at TEXT,
      last_active TEXT,
      ip TEXT
    )`);
    for (const col of ['created_at', 'last_active', 'ip', 'email']) {
      try { await run(`ALTER TABLE users ADD COLUMN ${col} TEXT`); } catch (e) { }
    }
    await run(`CREATE TABLE IF NOT EXISTS mail_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      token TEXT NOT NULL,
      created_at TEXT,
      expires_at TEXT,
      used INTEGER DEFAULT 0
    )`);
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
  const { username, password, code, email } = req.body || {};
  if (!OPEN_REGISTER) return bad(res, '暂时关闭注册，请联系管理员');
  const u = String(username || '').trim();
  const p = String(password || '').trim();
  const em = normMail(email);
  if (!u || !p) return bad(res, '账号和密码不能为空');
  if (u.length < 2 || u.length > 20) return bad(res, '账号需 2–20 个字符');
  if (p.length < 6) return bad(res, '密码至少 6 位');
  if (em && !mailOk(em)) return bad(res, '邮箱格式不对');
  if (INVITE_CODE && normCode(code) !== normCode(INVITE_CODE)) return bad(res, '邀请码错误');

  const exists = await one(`SELECT id FROM users WHERE username = ?`, [u]);
  if (exists) return bad(res, '账号已存在');
  const t = nowStr();
  try {
    await run(
      `INSERT INTO users (username,password,email,created_at,last_active,ip) VALUES (?,?,?,?,?,?)`,
      [u, hash(p), em || null, t, t, clientIp(req)]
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

/* ================= 找回密码 =================
   ① 账号绑了邮箱且服务器配了发信 → 发一封信，里面是 30 分钟有效的一次性链接
   ② 没绑邮箱 → 退回老办法：用户填新密码提交申请，管理员批准后生效
   两种情况都先防探测：账号不存在时也不泄露是否存在
*/
app.post('/forgot', wrap(async (req, res) => {
  const b = req.body || {};
  const acc = String(b.account || b.username || b.email || '').trim();
  const p = String(b.newPassword || '').trim();
  if (!acc) return bad(res, '请输入账号或邮箱');

  const row = await one(
    `SELECT id,username,email FROM users WHERE username = ? OR lower(email) = ?`,
    [acc, normMail(acc)]
  );
  if (!row) {
    // 账号不存在：返回和成功一致的文案，避免被拿来探测注册情况
    return ok(res, { mode: 'mail', msg: '如果这个账号绑定了邮箱，重置链接已经发出，30 分钟内有效，请查收（含垃圾箱）。' });
  }

  const email = normMail(row.email);
  if (email && MAIL_ON) {
    const token = crypto.randomBytes(32).toString('hex');
    const th = crypto.createHash('sha256').update(token).digest('hex');
    const link = APP_URL + '/?reset=' + token;
    // 同一账号的旧令牌全部作废，只留最新这条
    await run(`UPDATE mail_tokens SET used = 1 WHERE username = ? AND used = 0`, [row.username]);
    await run(
      `INSERT INTO mail_tokens (username,token,created_at,expires_at,used) VALUES (?,?,?,?,0)`,
      [row.username, th, nowStr(), String(Date.now() + TOKEN_TTL)]
    );
    try {
      await sendMail(email, '重置泰语学习站的登录密码', resetMailHtml(row.username, link));
    } catch (e) {
      console.error(e.message);
      return bad(res, '邮件发送失败，请稍后重试，或者联系管理员重置');
    }
    return ok(res, {
      mode: 'mail',
      msg: '重置链接已发到 ' + maskMail(email) + '，30 分钟内有效，没收到就看看垃圾箱。'
    });
  }

  // 没绑邮箱：走管理员批准
  if (!p) {
    return ok(res, {
      mode: 'needpass',
      msg: '这个账号没绑定邮箱，没法发重置链接。请在下面填一个新密码提交，管理员批准后生效。'
    });
  }
  if (p.length < 6) return bad(res, '新密码至少 6 位');
  await run(`DELETE FROM resets WHERE username = ? AND handled = 0`, [row.username]);
  await run(
    `INSERT INTO resets (username,newpass,ip,created_at,handled) VALUES (?,?,?,?,0)`,
    [row.username, hash(p), clientIp(req), nowStr()]
  );
  ok(res, { mode: 'admin', msg: '申请已提交，等管理员批准后即可用新密码登录' });
}));

/* ================= 点邮件链接后设置新密码 ================= */
app.post('/reset', wrap(async (req, res) => {
  const { token, newPassword } = req.body || {};
  const p = String(newPassword || '').trim();
  if (!token) return bad(res, '链接无效，请重新申请');
  if (p.length < 6) return bad(res, '新密码至少 6 位');
  const th = crypto.createHash('sha256').update(String(token)).digest('hex');
  const t = await one(`SELECT * FROM mail_tokens WHERE token = ? AND used = 0`, [th]);
  if (!t) return bad(res, '链接已失效或已使用过，请重新申请');
  if (Number(t.expires_at || 0) < Date.now()) {
    await run(`UPDATE mail_tokens SET used = 1 WHERE token = ?`, [th]);
    return bad(res, '链接已过期（30 分钟），请重新申请');
  }
  await run(`UPDATE users SET password = ? WHERE username = ?`, [hash(p), t.username]);
  await run(`UPDATE mail_tokens SET used = 1 WHERE username = ?`, [t.username]);
  await run(`UPDATE resets SET handled = 1 WHERE username = ?`, [t.username]);
  ok(res, { msg: '密码已更新，请用新密码登录', username: t.username });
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
    await run(`DELETE FROM mail_tokens WHERE username = ?`, [username]);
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

  const rows = await all(`SELECT username,email,created_at,last_active,ip,progress,wrongList FROM users ORDER BY id DESC`);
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
      email: r.email || '',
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
      mailOn: MAIL_ON,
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
      console.log(`邮件找回：${MAIL_ON ? '已开启（' + MAIL_FROM + '）' : '未配置 BREVO_KEY / MAIL_FROM，回落管理员批准'}`);
    });
  })
  .catch(err => {
    console.error('数据库初始化失败：', err && err.message);
    process.exit(1);
  });
