const express = require('express');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const jwksClient = require('jwks-rsa');
const { URLSearchParams } = require('url');

const db = require('./db');
const { generateState, generatePKCE, safeCompare, generateUsernameHint } = require('./utils/oauth');

require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 4000;
const isProduction = process.env.NODE_ENV === 'production';

// Middleware
app.use(express.json());
app.use(cookieParser());
app.use(
  cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true,
  })
);

// Google JWKS client for validating ID tokens securely
const googleClient = jwksClient({
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
  cache: true,
  rateLimit: true,
});

function getGoogleSigningKey(header, callback) {
  googleClient.getSigningKey(header.kid, (err, key) => {
    if (err) return callback(err);
    const signingKey = key.publicKey || key.rsaPublicKey;
    callback(null, signingKey);
  });
}

/* ==========================================
   AUTHENTICATION MIDDLEWARE
   ================================          */
function requireAuth(req, res, next) {
  const token = req.cookies.session;
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: No session token provided' });
  }

  try {
    const decoded = jwt.verify(token, process.env.SESSION_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired session' });
  }
}

/* ==========================================
   STEP 2: OAUTH INITIATION ENDPOINTS
   ================================          */

// GET /auth/github
app.get('/auth/github', (req, res) => {
  const state = generateState();
  
  res.cookie('__Host-oauth_state', state, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    maxAge: 5 * 60 * 1000,
    path: '/',
  });

  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID,
    redirect_uri: `${process.env.BACKEND_BASE_URL}/auth/github/callback`,
    scope: 'read:user user:email',
    state: state,
  });

  res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
});

// GET /auth/google
app.get('/auth/google', (req, res) => {
  const state = generateState();
  const { codeVerifier, codeChallenge } = generatePKCE();
  const nonce = generateState();

  const cookieData = JSON.stringify({ state, codeVerifier, nonce });
  res.cookie('__Host-oauth_state', cookieData, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    maxAge: 5 * 60 * 1000,
    path: '/',
  });

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: `${process.env.BACKEND_BASE_URL}/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state: state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    nonce: nonce,
  });

  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

/* ==========================================
   STEP 3: CALLBACK HANDLERS
   ================================          */

// GitHub Callback Handler
app.get('/auth/github/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const storedCookie = req.cookies['__Host-oauth_state'];

  res.clearCookie('__Host-oauth_state', { path: '/' });

  if (error) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=access_denied`);
  }

  if (!code || !state || !storedCookie) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=invalid_request`);
  }

  if (!safeCompare(state, storedCookie)) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=csrf_mismatch`);
  }

  try {
    const tokenResponse = await axios.post(
      'https://github.com/login/oauth/access_token',
      {
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: `${process.env.BACKEND_BASE_URL}/auth/github/callback`,
      },
      {
        headers: { Accept: 'application/json' },
      }
    );

    const accessToken = tokenResponse.data.access_token;
    if (!accessToken) {
      throw new Error('Failed to obtain access token from GitHub');
    }

    const userResponse = await axios.get('https://api.github.com/user', {
      headers: { Authorization: `token ${accessToken}` },
    });
    const githubUser = userResponse.data;

    const emailsResponse = await axios.get('https://api.github.com/user/emails', {
      headers: { Authorization: `token ${accessToken}` },
    });
    
    const primaryEmailObj = emailsResponse.data.find(
      (e) => e.primary && e.verified
    );
    const email = primaryEmailObj ? primaryEmailObj.email : githubUser.email;

    if (!email) {
      return res.redirect(`${process.env.FRONTEND_URL}/login?error=email_not_verified`);
    }

    const githubUserId = String(githubUser.id);
    const name = githubUser.name || githubUser.login;
    const avatarUrl = githubUser.avatar_url;

    const client = await db.pool.connect();
    let userId;
    try {
      await client.query('BEGIN');

      const existingOAuth = await client.query(
        'SELECT user_id FROM oauth_accounts WHERE provider = $1 AND provider_user_id = $2',
        ['github', githubUserId]
      );

      if (existingOAuth.rows.length > 0) {
        userId = existingOAuth.rows[0].user_id;
      } else {
        const existingUser = await client.query(
          'SELECT id FROM users WHERE email = $1',
          [email]
        );

        if (existingUser.rows.length > 0) {
          userId = existingUser.rows[0].id;
        } else {
          const username = generateUsernameHint(name || email.split('@')[0]);
          const newUser = await client.query(
            'INSERT INTO users (username, email, email_verified, name, avatar_url, rating) VALUES ($1, $2, $3, $4, $5, 1200) RETURNING id',
            [username, email, true, name, avatarUrl]
          );
          userId = newUser.rows[0].id;
        }

        await client.query(
          'INSERT INTO oauth_accounts (user_id, provider, provider_user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [userId, 'github', githubUserId]
        );
      }
      await client.query('COMMIT');
    } catch (dbErr) {
      await client.query('ROLLBACK');
      throw dbErr;
    } finally {
      client.release();
    }

    const sessionToken = jwt.sign({ userId, email }, process.env.SESSION_SECRET, {
      expiresIn: '7d',
    });

    res.cookie('session', sessionToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    return res.redirect(`${process.env.FRONTEND_URL}/dashboard`);
  } catch (err) {
    console.error('GitHub OAuth Error:', err.response?.data || err.message);
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=oauth_failed`);
  }
});

// Google Callback Handler
app.get('/auth/google/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const storedCookieRaw = req.cookies['__Host-oauth_state'];

  res.clearCookie('__Host-oauth_state', { path: '/' });

  if (error) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=access_denied`);
  }

  if (!code || !state || !storedCookieRaw) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=invalid_request`);
  }

  let storedCookie;
  try {
    storedCookie = JSON.parse(storedCookieRaw);
  } catch (e) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=invalid_request`);
  }

  if (!safeCompare(state, storedCookie.state)) {
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=csrf_mismatch`);
  }

  try {
    const tokenResponse = await axios.post('https://oauth2.googleapis.com/token', {
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${process.env.BACKEND_BASE_URL}/auth/google/callback`,
      grant_type: 'authorization_code',
      code_verifier: storedCookie.codeVerifier,
    });

    const { id_token } = tokenResponse.data;
    if (!id_token) {
      throw new Error('Failed to obtain ID token from Google');
    }

    const decodedToken = await new Promise((resolve, reject) => {
      jwt.verify(
        id_token,
        getGoogleSigningKey,
        {
          audience: process.env.GOOGLE_CLIENT_ID,
          issuer: ['https://accounts.google.com', 'accounts.google.com'],
        },
        (err, decoded) => {
          if (err) reject(err);
          else resolve(decoded);
        }
      );
    });

    if (decodedToken.nonce !== storedCookie.nonce) {
      throw new Error('Nonce validation failed');
    }

    if (!decodedToken.email_verified) {
      return res.redirect(`${process.env.FRONTEND_URL}/login?error=email_not_verified`);
    }

    const googleUserId = decodedToken.sub;
    const email = decodedToken.email;
    const name = decodedToken.name;
    const avatarUrl = decodedToken.picture;

    const client = await db.pool.connect();
    let userId;
    try {
      await client.query('BEGIN');

      const existingOAuth = await client.query(
        'SELECT user_id FROM oauth_accounts WHERE provider = $1 AND provider_user_id = $2',
        ['google', googleUserId]
      );

      if (existingOAuth.rows.length > 0) {
        userId = existingOAuth.rows[0].user_id;
      } else {
        const existingUser = await client.query(
          'SELECT id FROM users WHERE email = $1',
          [email]
        );

        if (existingUser.rows.length > 0) {
          userId = existingUser.rows[0].id;
        } else {
          const username = generateUsernameHint(name || email.split('@')[0]);
          const newUser = await client.query(
            'INSERT INTO users (username, email, email_verified, name, avatar_url, rating) VALUES ($1, $2, $3, $4, $5, 1200) RETURNING id',
            [username, email, true, name, avatarUrl]
          );
          userId = newUser.rows[0].id;
        }

        await client.query(
          'INSERT INTO oauth_accounts (user_id, provider, provider_user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [userId, 'google', googleUserId]
        );
      }
      await client.query('COMMIT');
    } catch (dbErr) {
      await client.query('ROLLBACK');
      throw dbErr;
    } finally {
      client.release();
    }

    const sessionToken = jwt.sign({ userId, email }, process.env.SESSION_SECRET, {
      expiresIn: '7d',
    });

    res.cookie('session', sessionToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    return res.redirect(`${process.env.FRONTEND_URL}/dashboard`);
  } catch (err) {
    console.error('Google OAuth Error:', err.message);
    return res.redirect(`${process.env.FRONTEND_URL}/login?error=oauth_failed`);
  }
});

/* ==========================================
   STEP 5: SESSION MANAGEMENT & LOGOUT API
   ================================          */

// Username/Password Registration
app.post('/api/auth/register', async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'Username, email and password are required' });
  }

  try {
    const existing = await db.query(
      'SELECT id FROM users WHERE username = $1 OR email = $2',
      [username, email]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Username or email already exists' });
    }

    // In production, use bcrypt. For demo simplicity or standard hash:
    const passwordHash = password; // simple demo or hash

    const newUser = await db.query(
      'INSERT INTO users (username, email, email_verified, password_hash, name, rating) VALUES ($1, $2, $3, $4, $5, 1200) RETURNING id, username, email, rating',
      [username, email, true, passwordHash, username]
    );

    const user = newUser.rows[0];
    const sessionToken = jwt.sign({ userId: user.id, email: user.email }, process.env.SESSION_SECRET, {
      expiresIn: '7d',
    });

    res.cookie('session', sessionToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    res.status(201).json({ success: true, user });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Username/Password Login
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  try {
    const result = await db.query(
      'SELECT id, username, email, password_hash, rating FROM users WHERE username = $1 OR email = $1',
      [username]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const user = result.rows[0];
    if (user.password_hash !== password) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const sessionToken = jwt.sign({ userId: user.id, email: user.email }, process.env.SESSION_SECRET, {
      expiresIn: '7d',
    });

    res.cookie('session', sessionToken, {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    res.json({ success: true, user: { id: user.id, username: user.username, email: user.email, rating: user.rating } });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Dynamic Match & Elo Update API
app.post('/api/matches', requireAuth, async (req, res) => {
  const { opponentId, result } = req.body; // result: 'win', 'loss', 'draw'
  const userId = req.user.userId;

  if (!opponentId || !['win', 'loss', 'draw'].includes(result)) {
    return res.status(400).json({ error: 'Valid opponentId and result (win, loss, draw) required' });
  }

  if (userId === opponentId) {
    return res.status(400).json({ error: 'Cannot play a match against yourself' });
  }

  try {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      const p1Res = await client.query('SELECT id, username, rating FROM users WHERE id = $1', [userId]);
      const p2Res = await client.query('SELECT id, username, rating FROM users WHERE id = $1', [opponentId]);

      if (p1Res.rows.length === 0 || p2Res.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Player or opponent not found' });
      }

      const p1 = p1Res.rows[0];
      const p2 = p2Res.rows[0];

      // Dynamic Elo calculation (K-factor = 32)
      const K = 32;
      const expectedP1 = 1 / (1 + Math.pow(10, (p2.rating - p1.rating) / 400));
      const expectedP2 = 1 / (1 + Math.pow(10, (p1.rating - p2.rating) / 400));

      let scoreP1 = 0.5;
      let scoreP2 = 0.5;
      let winnerId = null;

      if (result === 'win') {
        scoreP1 = 1.0;
        scoreP2 = 0.0;
        winnerId = p1.id;
      } else if (result === 'loss') {
        scoreP1 = 0.0;
        scoreP2 = 1.0;
        winnerId = p2.id;
      }

      const deltaP1 = Math.round(K * (scoreP1 - expectedP1));
      const deltaP2 = Math.round(K * (scoreP2 - expectedP2));

      const newRatingP1 = Math.max(100, p1.rating + deltaP1);
      const newRatingP2 = Math.max(100, p2.rating + deltaP2);

      await client.query('UPDATE users SET rating = $1 WHERE id = $2', [newRatingP1, p1.id]);
      await client.query('UPDATE users SET rating = $1 WHERE id = $2', [newRatingP2, p2.id]);

      const matchRes = await client.query(
        'INSERT INTO matches (player1_id, player2_id, winner_id, player1_rating_change, player2_rating_change) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at',
        [p1.id, p2.id, winnerId, deltaP1, deltaP2]
      );

      await client.query('COMMIT');

      res.json({
        success: true,
        match: matchRes.rows[0],
        player1: { username: p1.username, oldRating: p1.rating, newRating: newRatingP1, delta: deltaP1 },
        player2: { username: p2.username, oldRating: p2.rating, newRating: newRatingP2, delta: deltaP2 }
      });
    } catch (dbErr) {
      await client.query('ROLLBACK');
      throw dbErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Match error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Leaderboard / Players list for dynamic matchmaking
app.get('/api/players', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, username, email, rating, avatar_url, created_at FROM users ORDER BY rating DESC'
    );
    res.json({ players: result.rows });
  } catch (err) {
    console.error('Failed to fetch players:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, username, email, email_verified, name, avatar_url, rating, created_at FROM users WHERE id = $1',
      [req.user.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ user: result.rows.shift() });
  } catch (err) {
    console.error('Failed to fetch user session profile:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('session', { path: '/' });
  res.json({ success: true, message: 'Logged out successfully' });
});

app.listen(PORT, () => {
  console.log(`Backend server running on http://localhost:${PORT}`);
});
