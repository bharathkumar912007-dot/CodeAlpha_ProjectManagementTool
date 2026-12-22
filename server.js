require('dotenv').config();
const http = require('http');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const { WebSocketServer } = require('ws');
const db = require('./db');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3003;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-boardflow-secret-change-in-prod';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'), (err) => {
    if (err) {
      res.status(404).json({ error: 'Frontend public/index.html not found' });
    }
  });
});

function broadcast(event, payload) {
  const msg = JSON.stringify({ event, payload });
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(msg);
  });
}

function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

app.post('/api/auth/register', (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
  const hash = bcrypt.hashSync(password, 10);
  db.run(
    'INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)',
    [name.trim(), email.trim().toLowerCase(), hash],
    function (err) {
      if (err) return res.status(409).json({ error: 'Email already registered' });
      const user = { id: this.lastID, name: name.trim(), email: email.trim().toLowerCase() };
      const token = jwt.sign(user, JWT_SECRET, { expiresIn: '7d' });
      res.status(201).json({ token, user });
    }
  );
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  db.get('SELECT * FROM users WHERE email = ?', [email?.trim().toLowerCase()], (err, user) => {
    if (err || !user || !bcrypt.compareSync(password || '', user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const payload = { id: user.id, name: user.name, email: user.email };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: payload });
  });
});

app.get('/api/users', auth, (req, res) => {
  db.all('SELECT id, name, email FROM users ORDER BY name ASC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    res.json(rows);
  });
});

app.get('/api/projects', auth, (req, res) => {
  db.all(
    `SELECT p.*, u.name AS owner_name FROM projects p JOIN users u ON u.id = p.owner_id ORDER BY p.id DESC`,
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      res.json(rows);
    }
  );
});

app.post('/api/projects', auth, (req, res) => {
  const name = (req.body.name || '').trim();
  const description = (req.body.description || '').trim();
  if (!name) return res.status(400).json({ error: 'Project name required' });
  db.run(
    'INSERT INTO projects (name, description, owner_id) VALUES (?, ?, ?)',
    [name, description, req.user.id],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to create project' });
      const project = { id: this.lastID, name, description, owner_id: req.user.id, owner_name: req.user.name };
      broadcast('project_created', project);
      res.status(201).json(project);
    }
  );
});

app.get('/api/projects/:id/tasks', auth, (req, res) => {
  const projectId = Number(req.params.id);
  db.all(
    `SELECT t.*, a.name AS assignee_name
     FROM tasks t
     LEFT JOIN users a ON a.id = t.assignee_id
     WHERE t.project_id = ?
     ORDER BY t.id DESC`,
    [projectId],
    (err, tasks) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      db.all(
        `SELECT c.*, u.name AS author_name
         FROM task_comments c
         JOIN users u ON u.id = c.user_id
         ORDER BY c.id ASC`,
        (cErr, comments) => {
          if (cErr) return res.status(500).json({ error: 'Database error' });
          const map = new Map();
          for (const c of comments) {
            if (!map.has(c.task_id)) map.set(c.task_id, []);
            map.get(c.task_id).push(c);
          }
          res.json(tasks.map((t) => ({ ...t, comments: map.get(t.id) || [] })));
        }
      );
    }
  );
});

app.post('/api/projects/:id/tasks', auth, (req, res) => {
  const projectId = Number(req.params.id);
  const title = (req.body.title || '').trim();
  const assigneeId = req.body.assignee_id ? Number(req.body.assignee_id) : null;
  if (!title) return res.status(400).json({ error: 'Task title required' });
  db.run(
    'INSERT INTO tasks (project_id, title, status, assignee_id, created_by) VALUES (?, ?, ?, ?, ?)',
    [projectId, title, 'todo', assigneeId, req.user.id],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to create task' });
      broadcast('board_updated', { projectId });
      res.status(201).json({ id: this.lastID, project_id: projectId, title, status: 'todo' });
    }
  );
});

app.patch('/api/tasks/:id', auth, (req, res) => {
  const taskId = Number(req.params.id);
  const { status, assignee_id } = req.body;
  db.get('SELECT * FROM tasks WHERE id = ?', [taskId], (err, task) => {
    if (err || !task) return res.status(404).json({ error: 'Task not found' });
    const nextStatus = status || task.status;
    const nextAssignee = assignee_id !== undefined ? (assignee_id ? Number(assignee_id) : null) : task.assignee_id;
    db.run(
      'UPDATE tasks SET status = ?, assignee_id = ? WHERE id = ?',
      [nextStatus, nextAssignee, taskId],
      (uErr) => {
        if (uErr) return res.status(500).json({ error: 'Update failed' });
        broadcast('board_updated', { projectId: task.project_id });
        res.json({ ok: true });
      }
    );
  });
});

app.post('/api/tasks/:id/comments', auth, (req, res) => {
  const taskId = Number(req.params.id);
  const body = (req.body.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Comment required' });
  db.get('SELECT project_id FROM tasks WHERE id = ?', [taskId], (err, task) => {
    if (err || !task) return res.status(404).json({ error: 'Task not found' });
    db.run(
      'INSERT INTO task_comments (task_id, user_id, body) VALUES (?, ?, ?)',
      [taskId, req.user.id, body],
      function (cErr) {
        if (cErr) return res.status(500).json({ error: 'Failed to add comment' });
        broadcast('board_updated', { projectId: task.project_id });
        res.status(201).json({ id: this.lastID, body, author_name: req.user.name });
      }
    );
  });
});

server.listen(PORT, () => {
  console.log(`BoardFlow running at http://localhost:${PORT}`);
});
