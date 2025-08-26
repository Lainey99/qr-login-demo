const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const { v4: uuidv4 } = require('uuid');
const jwt = require('jsonwebtoken');
const os = require('os');

const app = express();
const PORT = 3001;

// JWT 密钥（实际项目中应该用环境变量）
const JWT_SECRET = 'qr-login-demo-secret-key-2024';

// 获取本机IP地址
function getLocalIPAddress() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const interface of interfaces[name]) {
      // 跳过内部地址和非IPv4地址
      if ('IPv4' !== interface.family || interface.internal !== false) {
        continue;
      }
      return interface.address;
    }
  }
  return 'localhost'; // 如果获取不到IP，回退到localhost
}

const LOCAL_IP = getLocalIPAddress();

// 中间件
app.use(cors());
app.use(express.json());
// 提供静态文件服务，让移动端页面可以通过服务器访问
app.use(express.static('../frontend'));

// 内存存储（生产环境建议使用Redis）
const qrSessions = new Map();
// 长轮询等待队列
const longPollWaiters = new Map(); // token -> Set of response objects
// 模拟用户数据库（包含用户名和密码）
const users = new Map([
  ['admin', { id: 'admin', username: 'admin', password: '123456', name: '管理员', avatar: '👨‍💼' }],
  ['zhangsan', { id: 'zhangsan', username: 'zhangsan', password: '123456', name: '张三', avatar: '👤' }],
  ['lisi', { id: 'lisi', username: 'lisi', password: '123456', name: '李四', avatar: '👩' }]
]);

// JWT 工具函数
function generateJWT(user) {
  return jwt.sign(
    {
      userId: user.id,
      username: user.username,
      name: user.name,
      avatar: user.avatar
    },
    JWT_SECRET,
    { expiresIn: '24h' } // 24小时过期
  );
}

function verifyJWT(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (error) {
    return null;
  }
}

// 用户认证中间件
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ success: false, message: '缺少认证token' });
  }

  const user = verifyJWT(token);
  if (!user) {
    return res.status(403).json({ success: false, message: 'token无效或已过期' });
  }

  req.user = user;
  next();
}

// 通知长轮询等待者
function notifyWaiters(token, response) {
  const waiters = longPollWaiters.get(token);
  if (waiters && waiters.size > 0) {
    console.log(`通知 ${waiters.size} 个等待者: ${token}, 状态: ${response.status}`);
    for (const res of waiters) {
      if (!res.headersSent) {
        res.json(response);
      }
    }
    longPollWaiters.delete(token);
    
    // 如果是confirmed状态，也清理会话（因为已经通过长轮询返回了完整信息）
    if (response.status === 'confirmed') {
      const session = qrSessions.get(token);
      if (session) {
        session.usedAt = Date.now(); // 标记为已使用
        qrSessions.delete(token); // 清理会话
      }
    }
  }
}

// 清理过期的二维码会话
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of qrSessions.entries()) {
    if (now > session.expiresAt) {
      // 通知等待者会话过期
      notifyWaiters(token, { success: true, status: 'expired' });
      qrSessions.delete(token);
      console.log(`清理过期会话: ${token}`);
    }
  }
}, 30000); // 每30秒清理一次

// 0. 用户登录接口
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;
  
  if (!username || !password) {
    return res.status(400).json({ success: false, message: '用户名和密码不能为空' });
  }
  
  // 查找用户
  const user = Array.from(users.values()).find(u => u.username === username);
  
  if (!user || user.password !== password) {
    return res.status(401).json({ success: false, message: '用户名或密码错误' });
  }
  
  // 生成JWT token
  const token = generateJWT(user);
  
  console.log(`用户登录成功: ${username}`);
  
  res.json({
    success: true,
    message: '登录成功',
    token: token,
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      avatar: user.avatar
    }
  });
});

// 1. 生成二维码
app.post('/api/qr/generate', async (req, res) => {
  try {
    const token = uuidv4();
    const expiresAt = Date.now() + 1 * 60 * 1000; // 1分钟后过期
    
    // 存储会话信息
    qrSessions.set(token, {
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: expiresAt,
      userId: null,
      usedAt: null, // 记录使用时间，防重放
      attempts: 0   // 记录尝试次数，防暴力破解
    });

    // 生成二维码内容：指向移动端页面的完整URL
    // 使用局域网IP地址，这样手机可以访问
    const mobileUrl = `http://${LOCAL_IP}:${PORT}/mobile.html?token=${token}&action=scan`;
    const qrCodeDataURL = await QRCode.toDataURL(mobileUrl);

    console.log(`生成二维码会话: ${token}`);
    
    res.json({
      success: true,
      token: token,
      qrCode: qrCodeDataURL,
      expiresAt: expiresAt
    });
  } catch (error) {
    res.status(500).json({ success: false, message: '生成二维码失败' });
  }
});

// 2. 轮询登录状态（支持长轮询）
app.get('/api/qr/status', (req, res) => {
  const { token, longPoll } = req.query;
  
  if (!token) {
    return res.status(400).json({ success: false, message: '缺少token参数' });
  }

  const session = qrSessions.get(token);
  
  if (!session) {
    return res.json({ success: true, status: 'expired' });
  }

  // 检查是否过期
  if (Date.now() > session.expiresAt) {
    qrSessions.delete(token);
    return res.json({ success: true, status: 'expired' });
  }

  // 如果已确认，返回用户信息和JWT认证token
  if (session.status === 'confirmed') {
    // 防重放：检查是否已被使用
    if (session.usedAt) {
      qrSessions.delete(token);
      return res.json({ success: false, message: '该确认链接已被使用' });
    }
    
    const user = users.get(session.userId);
    if (!user) {
      return res.json({ success: false, message: '用户不存在' });
    }
    
    // 标记为已使用
    session.usedAt = Date.now();
    
    // 生成JWT认证token
    const authToken = generateJWT(user);
    
    // 清理已使用的会话
    qrSessions.delete(token);
    
    return res.json({
      success: true,
      status: 'confirmed',
      authToken: authToken,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        avatar: user.avatar
      }
    });
  }

  // 如果是长轮询且状态为pending或scanned，则等待状态变化
  if (longPoll === 'true' && (session.status === 'pending' || session.status === 'scanned')) {
    // 初始化等待队列
    if (!longPollWaiters.has(token)) {
      longPollWaiters.set(token, new Set());
    }
    
    // 添加到等待队列
    longPollWaiters.get(token).add(res);
    console.log(`长轮询等待: ${token}, 当前等待者: ${longPollWaiters.get(token).size}`);
    
    // 设置超时（15秒）
    const timeout = setTimeout(() => {
      const waiters = longPollWaiters.get(token);
      if (waiters && waiters.has(res)) {
        waiters.delete(res);
        if (waiters.size === 0) {
          longPollWaiters.delete(token);
        }
        
        if (!res.headersSent) {
          console.log(`长轮询超时: ${token}`);
          res.json({
            success: true,
            status: session.status,
            longPoll: true,
            timeout: true
          });
        }
      }
    }, 15000); // 15秒超时
    
    // 连接断开时清理
    req.on('close', () => {
      clearTimeout(timeout);
      const waiters = longPollWaiters.get(token);
      if (waiters && waiters.has(res)) {
        waiters.delete(res);
        if (waiters.size === 0) {
          longPollWaiters.delete(token);
        }
      }
    });
    
    return; // 不立即返回响应
  }

  // 非长轮询或状态非pending，立即返回
  res.json({
    success: true,
    status: session.status,
    longPoll: false
  });
});

// 3. 移动端扫码确认（需要登录）
app.post('/api/qr/scan', authenticateToken, (req, res) => {
  const { token } = req.body;
  const userId = req.user.userId; // 从JWT token中获取用户ID
  
  if (!token) {
    return res.status(400).json({ success: false, message: '缺少二维码token' });
  }

  const session = qrSessions.get(token);
  
  if (!session) {
    return res.json({ success: false, message: '二维码不存在或已过期' });
  }

  if (Date.now() > session.expiresAt) {
    qrSessions.delete(token);
    return res.json({ success: false, message: '二维码已过期' });
  }

  // 防暴力破解：限制尝试次数
  session.attempts = (session.attempts || 0) + 1;
  if (session.attempts > 3) {
    qrSessions.delete(token);
    return res.json({ success: false, message: '尝试次数过多，二维码已失效' });
  }

  // 更新会话状态为已扫描
  session.status = 'scanned';
  session.userId = userId;
  
  console.log(`二维码被扫描: ${token}, 用户: ${userId}`);
  
  // 通知长轮询等待者状态变化
  notifyWaiters(token, {
    success: true,
    status: 'scanned'
  });
  
  res.json({ success: true, message: '扫描成功' });
});

// 4. 移动端确认登录（需要登录）
app.post('/api/qr/confirm', authenticateToken, (req, res) => {
  const { token, confirm } = req.body;
  const userId = req.user.userId; // 从JWT token中获取用户ID
  
  if (!token) {
    return res.status(400).json({ success: false, message: '缺少二维码token' });
  }

  const session = qrSessions.get(token);
  
  if (!session) {
    return res.json({ success: false, message: '会话不存在或已过期' });
  }

  if (Date.now() > session.expiresAt) {
    qrSessions.delete(token);
    return res.json({ success: false, message: '会话已过期' });
  }

  if (confirm) {
    session.status = 'confirmed';
    session.confirmedAt = Date.now();
    console.log(`登录确认: ${token}, 用户: ${userId}`);
    
    // 获取用户信息
    const user = users.get(userId);
    if (user) {
      // 生成JWT认证token
      const authToken = generateJWT(user);
      
      // 通知长轮询等待者登录确认，包含完整的用户信息
      notifyWaiters(token, {
        success: true,
        status: 'confirmed',
        authToken: authToken,
        user: {
          id: user.id,
          username: user.username,
          name: user.name,
          avatar: user.avatar
        }
      });
    } else {
      // 用户不存在，通知取消
      notifyWaiters(token, {
        success: true,
        status: 'cancelled'
      });
    }
    
    res.json({ success: true, message: '登录确认成功' });
  } else {
    session.status = 'cancelled';
    console.log(`登录取消: ${token}, 用户: ${userId}`);
    
    // 通知长轮询等待者登录取消
    notifyWaiters(token, {
      success: true,
      status: 'cancelled'
    });
    
    res.json({ success: true, message: '登录已取消' });
  }
});

// 5. 获取用户信息（需要JWT认证）
app.get('/api/user/profile', authenticateToken, (req, res) => {
  // 直接从JWT token中获取用户信息
  res.json({
    success: true,
    user: {
      id: req.user.userId,
      username: req.user.username,
      name: req.user.name,
      avatar: req.user.avatar
    },
    message: '这是一个需要JWT认证的接口'
  });
});

// 6. 获取用户列表（演示接口）
app.get('/api/users', (req, res) => {
  const userList = Array.from(users.values()).map(user => ({
    username: user.username,
    name: user.name,
    avatar: user.avatar
  }));
  
  res.json({
    success: true,
    users: userList,
    message: '可用的测试账号'
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 服务器运行在:`);
  console.log(`   本机访问: http://localhost:${PORT}`);
  console.log(`   局域网访问: http://${LOCAL_IP}:${PORT}`);
  console.log(`📱 手机可以访问: http://${LOCAL_IP}:${PORT}/mobile.html`);
  console.log(`🖥️  网页端访问: http://${LOCAL_IP}:${PORT}/index.html`);
  console.log('📱 可以开始测试扫码登录了！');
});
