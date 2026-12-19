require('dotenv').config();
const express = require('express');
const session = require('express-session');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');

const app = express();
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
const DB_FILE = path.join(__dirname, 'db.json');

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'agencia-24h-secret-key',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: BASE_URL.startsWith('https://'),
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users: {} }, null, 2));
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function saveDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

const PLANS = {
  free_starter: { id: 'free_starter', name: 'Gratuito Start', credits: 875, price: 'R$ 0/mês' },
  heavy_byok:   { id: 'heavy_byok',   name: 'Chave API Própria (BYOK)', credits: 999999, price: 'R$ 0 (Sua API)' },
  pro_agency:   { id: 'pro_agency',   name: 'Agência Pro 24h', credits: 500000, price: 'R$ 97/mês' },
  studio_ia:    { id: 'studio_ia',    name: 'Studio Games & Web', credits: 50000000, price: 'R$ 297/mês' },
  enterprise:   { id: 'enterprise',   name: 'Enterprise 2.2B', credits: 2200000000, price: 'Sob Consulta' }
};

function upsertUser({ email, name, provider, avatar }) {
  const db = loadDB();
  if (!db.users[email]) {
    db.users[email] = {
      email,
      name: name || email.split('@')[0],
      provider,
      avatar: avatar || '',
      plan: 'free_starter',
      credits: 875,
      projects: [],
      createdAt: new Date().toISOString()
    };
  } else {
    db.users[email].lastLogin = new Date().toISOString();
  }
  saveDB(db);
  return db.users[email];
}

// LOGIN REAL GOOGLE
app.get('/auth/google', (req, res) => {
  if (!process.env.GOOGLE_CLIENT_ID) {
    return res.status(400).send('Configure GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET nas Environment Variables do Render.');
  }
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: `${BASE_URL}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    prompt: 'select_account'
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

app.get('/auth/google/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.redirect('/?auth_error=google_cancelled');

  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${BASE_URL}/auth/google/callback`,
        grant_type: 'authorization_code'
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) throw new Error('Falha ao obter token do Google');

    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const profile = await userRes.json();

    const user = upsertUser({
      email: profile.email,
      name: profile.name,
      provider: 'google',
      avatar: profile.picture
    });

    req.session.userEmail = user.email;
    res.redirect('/');
  } catch (err) {
    console.error('Erro Google OAuth:', err);
    res.redirect('/?auth_error=google_failed');
  }
});

// LOGIN REAL APPLE
app.get('/auth/apple', (req, res) => {
  if (!process.env.APPLE_CLIENT_ID) {
    return res.status(400).send('Configure APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID e APPLE_PRIVATE_KEY no Render.');
  }
  const params = new URLSearchParams({
    client_id: process.env.APPLE_CLIENT_ID,
    redirect_uri: `${BASE_URL}/auth/apple/callback`,
    response_type: 'code',
    scope: 'name email',
    response_mode: 'form_post'
  });
  res.redirect(`https://appleid.apple.com/auth/authorize?${params.toString()}`);
});

app.post('/auth/apple/callback', async (req, res) => {
  const { code, user: appleUserJson } = req.body;
  if (!code) return res.redirect('/?auth_error=apple_cancelled');

  try {
    const privateKey = process.env.APPLE_PRIVATE_KEY.replace(/\\n/g, '\n');
    const clientSecret = jwt.sign(
      {
        iss: process.env.APPLE_TEAM_ID,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
        aud: 'https://appleid.apple.com',
        sub: process.env.APPLE_CLIENT_ID
      },
      privateKey,
      { algorithm: 'ES256', header: { kid: process.env.APPLE_KEY_ID } }
    );

    const tokenRes = await fetch('https://appleid.apple.com/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.APPLE_CLIENT_ID,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: `${BASE_URL}/auth/apple/callback`
      })
    });

    const tokenData = await tokenRes.json();
    if (!tokenData.id_token) throw new Error('Falha ao validar código Apple');

    const decoded = jwt.decode(tokenData.id_token);
    let fullName = '';
    if (appleUserJson) {
      try {
        const parsed = JSON.parse(appleUserJson);
        fullName = [parsed.name?.firstName, parsed.name?.lastName].filter(Boolean).join(' ');
      } catch {}
    }

    const user = upsertUser({
      email: decoded.email,
      name: fullName || decoded.email.split('@')[0],
      provider: 'apple'
    });

    req.session.userEmail = user.email;
    res.redirect('/');
  } catch (err) {
    console.error('Erro Apple OAuth:', err);
    res.redirect('/?auth_error=apple_failed');
  }
});

// SESSÃO, PLANOS E CRÉDITOS
app.get('/api/me', (req, res) => {
  if (!req.session.userEmail) {
    return res.json({ authenticated: false, plans: PLANS });
  }
  const db = loadDB();
  const user = db.users[req.session.userEmail];
  if (!user) return res.json({ authenticated: false, plans: PLANS });
  res.json({ authenticated: true, user, plans: PLANS });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.post('/api/select-plan', (req, res) => {
  if (!req.session.userEmail) return res.status(401).json({ error: 'Entre com Google ou Apple primeiro.' });
  const { planId } = req.body;
  const plan = PLANS[planId];
  if (!plan) return res.status(400).json({ error: 'Plano inválido.' });

  const db = loadDB();
  const user = db.users[req.session.userEmail];
  user.plan = plan.id;
  user.credits = plan.credits;
  saveDB(db);
  res.json({ ok: true, user });
});

// AGENTE AUTÔNOMO MULTI-IA
app.post('/api/generate', async (req, res) => {
  const { prompt, mode, agency, provider, model, customApiKey } = req.body;
  if (!prompt) return res.status(400).json({ error: 'Descreva o site ou jogo que deseja criar.' });

  const db = loadDB();
  const user = req.session.userEmail ? db.users[req.session.userEmail] : null;
  const usingOwnKey = Boolean(customApiKey && customApiKey.trim().length > 10);

  if (!usingOwnKey) {
    if (!user) {
      return res.status(401).json({
        error: 'Entre com Google/Apple (para ganhar 875 créditos) ou clique em Chave API Própria.'
      });
    }
    if (user.credits < 25) {
      return res.status(403).json({ error: 'Créditos insuficientes. Escolha outro plano ou use sua Chave API Própria.' });
    }
  }

  const systemInstruction = `Você é o Agente Autônomo 24h da Agência "${agency || 'Web & Games'}".
Modo: ${mode === 'game' ? 'JOGO HTML5 INTERATIVO (Canvas/JS jogável no toque/teclado, pontuação e botão reiniciar)' : 'SITE COMPLETO RESPONSIVO (Tailwind CSS CDN, moderno, funciona bem no celular e PC)'}.
REGRAS:
1. Retorne APENAS o código HTML completo (<!DOCTYPE html> até </html>).
2. Sem markdown (\`\`\`html) e sem explicações fora do HTML.`;

  try {
    let generatedHtml = '';

    if (provider === 'gemini') {
      const apiKey = customApiKey || process.env.SERVER_GEMINI_API_KEY;
      if (!apiKey) throw new Error('Chave API do Gemini não configurada.');
      const targetModel = model || 'gemini-2.5-flash';
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `${systemInstruction}\n\nPEDIDO: ${prompt}` }] }]
        })
      });
      const data = await resp.json();
      if (data.error) throw new Error(data.error.message);
      generatedHtml = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    } else {
      let endpoint = 'https://api.openai.com/v1/chat/completions';
      let apiKey = customApiKey || process.env.SERVER_OPENAI_API_KEY;
      if (provider === 'openrouter') {
        endpoint = 'https://openrouter.ai/api/v1/chat/completions';
        apiKey = customApiKey || process.env.SERVER_OPENROUTER_API_KEY;
      } else if (provider === 'groq') {
        endpoint = 'https://api.groq.com/openai/v1/chat/completions';
        apiKey = customApiKey;
      }
      if (!apiKey) throw new Error(`Chave API para ${provider} não informada.`);

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: model || 'gpt-4o-mini',
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: prompt }
          ],
          temperature: 0.7
        })
      });
      const data = await resp.json();
      if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
      generatedHtml = data.choices?.[0]?.message?.content || '';
    }

    generatedHtml = generatedHtml.replace(/^```html\s*/i, '').replace(/```$/i, '').trim();

    if (user && !usingOwnKey) {
      user.credits -= 25;
      user.projects.unshift({ id: Date.now(), prompt, mode, model, createdAt: new Date().toISOString() });
      user.projects = user.projects.slice(0, 20);
      saveDB(db);
    }

    res.json({
      html: generatedHtml,
      creditsRemaining: user ? user.credits : 'BYOK (Ilimitado)'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => console.log(`Rodando em ${BASE_URL}`));
