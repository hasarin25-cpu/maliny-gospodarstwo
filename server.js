const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const FARMER_PIN = String(process.env.FARMER_PIN || '5654').trim();
const FIREBASE_DB_URL = String(process.env.FIREBASE_DB_URL || '').trim().replace(/\/$/, '');
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');

let cachedHtml = '';

let memoryOffer = {
  variety: 'Malina jesienna (Polana)',
  pricePerKg: 24,
  availableKg: 40,
  nextDelivery: 'Najbliższy piątek, 8:00–13:00',
  photoUrl: 'https://images.unsplash.com/photo-1577069861033-55d04cec4ef5?auto=format&fit=crop&w=900&q=80'
};

let memoryOrders = [];
let memoryUsers = {};
let nextId = 1;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 100_000) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function isFarmerAuthorized(req) {
  return String(req.headers['x-farmer-pin'] || '').trim() === FARMER_PIN;
}

function emailToKey(email) {
  return Buffer.from(String(email || '').trim().toLowerCase(), 'utf8').toString('base64url');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function sanitizeUser(user) {
  return {
    email: user.email,
    fullName: user.fullName,
    phone: user.phone,
    address: user.address,
    createdAt: user.createdAt
  };
}

async function fbGet(subPath) {
  if (!FIREBASE_DB_URL) return null;
  const resp = await fetch(`${FIREBASE_DB_URL}/${subPath}.json`);
  if (!resp.ok) throw new Error(`Firebase GET ${subPath}: ${resp.status}`);
  return resp.json();
}

async function fbPut(subPath, data) {
  if (!FIREBASE_DB_URL) return data;
  const resp = await fetch(`${FIREBASE_DB_URL}/${subPath}.json`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!resp.ok) throw new Error(`Firebase PUT ${subPath}: ${resp.status}`);
  return resp.json();
}

async function getOffer() {
  if (!FIREBASE_DB_URL) return memoryOffer;
  const data = await fbGet('offer');
  if (!data) {
    await fbPut('offer', memoryOffer);
    return memoryOffer;
  }
  memoryOffer = data;
  return data;
}

async function saveOffer(newOffer) {
  memoryOffer = newOffer;
  if (FIREBASE_DB_URL) await fbPut('offer', newOffer);
}

async function getOrders() {
  if (!FIREBASE_DB_URL) return memoryOrders;
  const raw = await fbGet('orders');
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw.filter(Boolean) : Object.values(raw);
  list.sort((a, b) => Number(b.id) - Number(a.id));
  memoryOrders = list;
  const maxId = list.reduce((m, o) => Math.max(m, Number(o.id || 0)), 0);
  if (maxId >= nextId) nextId = maxId + 1;
  return list;
}

async function saveOrder(order) {
  const existing = await getOrders();
  const idx = existing.findIndex((o) => Number(o.id) === Number(order.id));
  if (idx >= 0) existing[idx] = order;
  else existing.unshift(order);
  memoryOrders = existing;

  if (FIREBASE_DB_URL) {
    await fbPut(`orders/${order.id}`, order);
  }
}

async function getUserByEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return null;
  const key = emailToKey(normalized);

  if (!FIREBASE_DB_URL) {
    return memoryUsers[key] || null;
  }
  const data = await fbGet(`users/${key}`);
  if (data) memoryUsers[key] = data;
  return data || null;
}

async function saveUser(user) {
  const key = emailToKey(user.email);
  memoryUsers[key] = user;
  if (FIREBASE_DB_URL) {
    await fbPut(`users/${key}`, user);
  }
}

async function sendOrderEmail(order) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const toEmail = String(process.env.FARMER_EMAIL || '').trim();
  const fromEmail = String(process.env.FROM_EMAIL || 'onboarding@resend.dev').trim();
  const baseUrl = String(process.env.APP_URL || '').trim().replace(/\/$/, '');

  if (!apiKey || !toEmail) {
    console.warn('EMAIL SKIPPED: brak RESEND_API_KEY lub FARMER_EMAIL.');
    return;
  }

  const confirmLink = baseUrl ? `${baseUrl}/confirm/${order.id}` : `/confirm/${order.id}`;
  const html = `<h2>Nowe zamówienie malin #${order.id}</h2>` +
    `<p><b>Klient:</b> ${order.customerName} (${order.customerEmail || 'brak e-maila'})</p>` +
    `<p><b>Telefon:</b> ${order.phone}</p>` +
    `<p><b>Adres:</b> ${order.address}</p>` +
    `<p><b>Ilość:</b> ${order.quantityKg} kg (${order.totalPrice} zł)</p>` +
    `<p><b>Uwagi:</b> ${order.notes || 'brak'}</p>` +
    `<p><a href="${confirmLink}">Zaakceptuj zamówienie</a></p>`;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [toEmail],
        subject: `Zamówienie malin #${order.id} — ${order.customerName}`,
        html
      })
    });
    const text = await resp.text();
    console.log(resp.ok ? `RESEND OK (#${order.id}):` : `RESEND ERR ${resp.status}:`, text);
  } catch (err) {
    console.error('RESEND EXC:', err.message);
  }
}

async function acceptOrder(order) {
  const currentOffer = await getOffer();
  if (order.status === 'oczekuje_na_akceptacje') {
    if (order.quantityKg > currentOffer.availableKg) {
      return { ok: false, error: `Za mało malin (zostało ${currentOffer.availableKg} kg).` };
    }
    currentOffer.availableKg = Number((currentOffer.availableKg - order.quantityKg).toFixed(2));
    await saveOffer(currentOffer);
  }
  order.status = 'potwierdzone';
  await saveOrder(order);
  return { ok: true, availableKg: currentOffer.availableKg };
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'GET' && pathname === '/') {
      if (!cachedHtml) {
        cachedHtml = await fs.readFile(INDEX_PATH, 'utf8');
      }
      return sendHtml(res, 200, cachedHtml);
    }

    // Rejestracja konta zamawiającego
    if (req.method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const fullName = String(body.fullName || '').trim();
      const phone = String(body.phone || '').trim();
      const address = String(body.address || '').trim();

      if (!email || !email.includes('@') || password.length < 4 || !fullName || !phone || !address) {
        return sendJson(res, 400, {
          error: 'Podaj poprawny e-mail, hasło (min. 4 znaki), imię i nazwisko, telefon oraz adres dostawy.'
        });
      }

      const existing = await getUserByEmail(email);
      if (existing) {
        return sendJson(res, 409, { error: 'Konto na ten adres e-mail już istnieje. Zaloguj się.' });
      }

      const newUser = {
        email,
        passwordHash: hashPassword(password),
        fullName,
        phone,
        address,
        createdAt: new Date().toISOString()
      };

      await saveUser(newUser);
      return sendJson(res, 201, { user: sanitizeUser(newUser) });
    }

    // Logowanie konta zamawiającego
    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!email || !password) {
        return sendJson(res, 400, { error: 'Wpisz adres e-mail i hasło.' });
      }

      const user = await getUserByEmail(email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return sendJson(res, 401, { error: 'Nieprawidłowy e-mail lub hasło.' });
      }

      return sendJson(res, 200, { user: sanitizeUser(user) });
    }

    // Aktualizacja danych dostawy na koncie zamawiającego
    if (req.method === 'PATCH' && pathname === '/api/auth/profile') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const fullName = String(body.fullName || '').trim();
      const phone = String(body.phone || '').trim();
      const address = String(body.address || '').trim();

      const user = await getUserByEmail(email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return sendJson(res, 401, { error: 'Brak autoryzacji konta.' });
      }
      if (!fullName || !phone || !address) {
        return sendJson(res, 400, { error: 'Imię i nazwisko, telefon oraz adres są wymagane.' });
      }

      user.fullName = fullName;
      user.phone = phone;
      user.address = address;
      await saveUser(user);

      return sendJson(res, 200, { user: sanitizeUser(user) });
    }

    if (req.method === 'GET' && pathname === '/api/offer') {
      return sendJson(res, 200, await getOffer());
    }

    if (req.method === 'GET' && pathname === '/api/my-orders') {
      const email = String(urlObj.searchParams.get('email') || '').trim().toLowerCase();
      if (!email) return sendJson(res, 200, []);
      const all = await getOrders();
      return sendJson(res, 200, all.filter((o) => String(o.customerEmail || '').toLowerCase() === email));
    }

    if (req.method === 'GET' && pathname === '/api/orders') {
      if (!isFarmerAuthorized(req)) return sendJson(res, 401, { error: 'Brak autoryzacji.' });
      return sendJson(res, 200, await getOrders());
    }

    if (req.method === 'POST' && pathname === '/api/orders') {
      const body = await readJsonBody(req);
      const customerEmail = String(body.customerEmail || '').trim().toLowerCase();
      const customerName = String(body.customerName || '').trim();
      const phone = String(body.phone || '').trim();
      const address = String(body.address || '').trim();
      const qty = Number(body.quantityKg);
      const notes = String(body.notes || '').trim();

      if (!customerEmail) {
        return sendJson(res, 401, { error: 'Zaloguj się na konto zamawiającego, aby złożyć zamówienie.' });
      }

      const currentOffer = await getOffer();
      if (!customerName || !phone || !address || !qty || qty <= 0) {
        return sendJson(res, 400, { error: 'Wypełnij poprawnie wymagane pola.' });
      }
      if (qty > currentOffer.availableKg) {
        return sendJson(res, 400, { error: `Dostępne jest tylko ${currentOffer.availableKg} kg malin.` });
      }

      await getOrders();
      const newOrder = {
        id: nextId++,
        customerEmail,
        customerName,
        phone,
        address,
        quantityKg: qty,
        totalPrice: Number((qty * currentOffer.pricePerKg).toFixed(2)),
        notes,
        status: 'oczekuje_na_akceptacje',
        createdAt: new Date().toISOString()
      };

      await saveOrder(newOrder);
      console.log('Nowe zamówienie:', JSON.stringify(newOrder));
      await sendOrderEmail(newOrder);

      return sendJson(res, 201, { order: newOrder, availableKg: currentOffer.availableKg });
    }

    const confirmMatch = pathname.match(/^\/confirm\/(\d+)$/);
    if (req.method === 'GET' && confirmMatch) {
      const orderId = Number(confirmMatch[1]);
      const all = await getOrders();
      const order = all.find((o) => Number(o.id) === orderId);
      if (!order) return sendHtml(res, 404, '<h1>Nie znaleziono zamówienia</h1>');

      const result = await acceptOrder(order);
      if (!result.ok) {
        return sendHtml(res, 400, `<h1>Błąd</h1><p>${result.error}</p><p><a href="/">Powrót</a></p>`);
      }

      return sendHtml(
        res,
        200,
        `<h1>Zaakceptowano zamówienie #${order.id}</h1><p>Klient: ${order.customerName} (${order.quantityKg} kg)</p><p><a href="/">Powrót</a></p>`
      );
    }

    const patchMatch = pathname.match(/^\/api\/orders\/(\d+)$/);
    if (req.method === 'PATCH' && patchMatch) {
      if (!isFarmerAuthorized(req)) return sendJson(res, 401, { error: 'Brak autoryzacji.' });

      const orderId = Number(patchMatch[1]);
      const all = await getOrders();
      const order = all.find((o) => Number(o.id) === orderId);
      if (!order) return sendJson(res, 404, { error: 'Nie znaleziono zamówienia.' });

      const body = await readJsonBody(req);
      const status = String(body.status || '');
      const allowed = ['oczekuje_na_akceptacje', 'potwierdzone', 'odrzucone', 'w_drodze', 'dostarczone'];
      if (!allowed.includes(status)) {
        return sendJson(res, 400, { error: 'Nieprawidłowy status.' });
      }

      const currentOffer = await getOffer();
      if (status === 'potwierdzone' && order.status === 'oczekuje_na_akceptacje') {
        const result = await acceptOrder(order);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
        return sendJson(res, 200, { order, availableKg: result.availableKg });
      }

      order.status = status;
      await saveOrder(order);
      return sendJson(res, 200, { order, availableKg: currentOffer.availableKg });
    }

    sendJson(res, 404, { error: 'Nie znaleziono zasobu.' });
  } catch (err) {
    console.error('SERVER ERR:', err.message);
    sendJson(res, 500, { error: 'Błąd serwera.' });
  }
});

server.listen(PORT, () => {
  console.log(`Serwer HTTP działa na porcie ${PORT} (Firebase: ${FIREBASE_DB_URL ? 'ON' : 'OFF'})`);
});
