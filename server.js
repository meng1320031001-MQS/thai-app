const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const cors = require('cors');
const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 打开数据库
const db = new sqlite3.Database('./users.db', (err) => {
  if (err) console.error('数据库连接失败：', err.message);
  else console.log('数据库已连接');
});

// 创建用户表
db.run(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  progress TEXT DEFAULT '{}',
  wrongList TEXT DEFAULT '[]'
)`);

// 注册接口
app.post('/register', (req, res) => {
  const { username, password } = req.body;
  db.get(`SELECT * FROM users WHERE username = ?`, [username], (err, row) => {
    if (row) return res.json({code:1,msg:"账号已存在"});
    db.run(`INSERT INTO users (username,password) VALUES (?,?)`,[username,password],err=>{
      if(err) return res.json({code:1,msg:"注册失败"});
      res.json({code:0,msg:"注册成功"});
    })
  })
})

// 登录接口
app.post('/login', (req, res) => {
  const { username, password } = req.body;
  db.get(`SELECT * FROM users WHERE username = ? AND password = ?`,[username,password],(err,row)=>{
    if(!row) return res.json({code:1,msg:"账号密码错误"});
    res.json({code:0,data:{username:row.username,progress:row.progress,wrongList:row.wrongList}})
  })
})

// 保存进度
app.post('/saveProgress', (req, res) => {
  const { username, progress, wrongList } = req.body;
  db.run(`UPDATE users SET progress=?, wrongList=? WHERE username=?`,[progress,wrongList,username],err=>{
    if(err) return res.json({code:1});
    res.json({code:0})
  })
})

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/index.html'));
});

app.listen(port, () => {
  console.log(`服务启动，端口：${port}`);
});
