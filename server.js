const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const FARMER_PIN = String(process.env.FARMER_PIN || '1234').trim();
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
    `<p><b>Klient:</b> ${order.customerName} (${order.phone})</p>` +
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

    if (req.method === 'GET' && pathname === '/api/offer') {
      return sendJson(res, 200, await getOffer());
    }

    if (req.method === 'GET' && pathname === '/api/my-orders') {
      const name = String(urlObj.searchParams.get('customerName') || '').trim().toLowerCase();
      if (!name) return sendJson(res, 200, []);
      const all = await getOrders();
      return sendJson(res, 200, all.filter((o) => o.customerName.toLowerCase() === name));
    }

    if (req.method === 'GET' && pathname === '/api/orders') {
      if (!isFarmerAuthorized(req)) return sendJson(res, 401, { error: 'Brak autoryzacji.' });
      return sendJson(res, 200, await getOrders());
    }

    if (req.method === 'POST' && pathname === '/api/orders') {
      const body = await readJsonBody(req);
      const customerName = String(body.customerName || '').trim();
      const phone = String(body.phone || '').trim();
      const address = String(body.address || '').trim();
      const qty = Number(body.quantityKg);
      const notes = String(body.notes || '').trim();

      const currentOffer = await getOffer();
      if (!customerName || !phone || !address || !qty || qty <= 0) {
        return sendJson(res, 400, { error: 'Wypełnij poprawnie wymagane pola.' });
      }
      if (qty > currentOffer.availableKg) {
        return sendJson(res, 400, { error: `Dostępne jest tylko ${currentOffer.availableKg} kg malin.` });
      }

      const all = await getOrders();
      const newOrder = {
        id: nextId++,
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
