const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const FARMER_PIN = String(process.env.FARMER_PIN || '1234').trim();
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');

let cachedHtml = '';

let offer = {
  variety: 'Malina jesienna (Polana)',
  pricePerKg: 24,
  availableKg: 40,
  nextDelivery: 'Najbliższy piątek, 8:00–13:00',
  photoUrl: 'https://images.unsplash.com/photo-1577069861033-55d04cec4ef5?auto=format&fit=crop&w=900&q=80'
};

const orders = [];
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

function acceptOrder(order) {
  if (order.status === 'oczekuje_na_akceptacje') {
    if (order.quantityKg > offer.availableKg) {
      return { ok: false, error: `Za mało malin (zostało ${offer.availableKg} kg).` };
    }
    offer.availableKg = Number((offer.availableKg - order.quantityKg).toFixed(2));
  }
  order.status = 'potwierdzone';
  return { ok: true };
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
      return sendJson(res, 200, offer);
    }

    if (req.method === 'GET' && pathname === '/api/my-orders') {
      const name = String(urlObj.searchParams.get('customerName') || '').trim().toLowerCase();
      if (!name) return sendJson(res, 200, []);
      return sendJson(res, 200, orders.filter((o) => o.customerName.toLowerCase() === name));
    }

    if (req.method === 'GET' && pathname === '/api/orders') {
      if (!isFarmerAuthorized(req)) return sendJson(res, 401, { error: 'Brak autoryzacji.' });
      return sendJson(res, 200, orders);
    }

    if (req.method === 'POST' && pathname === '/api/orders') {
      const body = await readJsonBody(req);
      const customerName = String(body.customerName || '').trim();
      const phone = String(body.phone || '').trim();
      const address = String(body.address || '').trim();
      const qty = Number(body.quantityKg);
      const notes = String(body.notes || '').trim();

      if (!customerName || !phone || !address || !qty || qty <= 0) {
        return sendJson(res, 400, { error: 'Wypełnij poprawnie wymagane pola.' });
      }
      if (qty > offer.availableKg) {
        return sendJson(res, 400, { error: `Dostępne jest tylko ${offer.availableKg} kg malin.` });
      }

      const newOrder = {
        id: nextId++,
        customerName,
        phone,
        address,
        quantityKg: qty,
        totalPrice: Number((qty * offer.pricePerKg).toFixed(2)),
        notes,
        status: 'oczekuje_na_akceptacje',
        createdAt: new Date().toISOString()
      };

      orders.unshift(newOrder);
      console.log('Nowe zamówienie:', JSON.stringify(newOrder));
      await sendOrderEmail(newOrder);

      return sendJson(res, 201, { order: newOrder, availableKg: offer.availableKg });
    }

    const confirmMatch = pathname.match(/^\/confirm\/(\d+)$/);
    if (req.method === 'GET' && confirmMatch) {
      const orderId = Number(confirmMatch[1]);
      const order = orders.find((o) => o.id === orderId);
      if (!order) return sendHtml(res, 404, '<h1>Nie znaleziono zamówienia</h1>');

      const result = acceptOrder(order);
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
      const order = orders.find((o) => o.id === orderId);
      if (!order) return sendJson(res, 404, { error: 'Nie znaleziono zamówienia.' });

      const body = await readJsonBody(req);
      const status = String(body.status || '');
      const allowed = ['oczekuje_na_akceptacje', 'potwierdzone', 'odrzucone', 'w_drodze', 'dostarczone'];
      if (!allowed.includes(status)) {
        return sendJson(res, 400, { error: 'Nieprawidłowy status.' });
      }

      if (status === 'potwierdzone' && order.status === 'oczekuje_na_akceptacje') {
        const result = acceptOrder(order);
        if (!result.ok) return sendJson(res, 400, { error: result.error });
      } else {
        order.status = status;
      }

      return sendJson(res, 200, { order, availableKg: offer.availableKg });
    }

    sendJson(res, 404, { error: 'Nie znaleziono zasobu.' });
  } catch (err) {
    console.error('SERVER ERR:', err.message);
    sendJson(res, 500, { error: 'Błąd serwera.' });
  }
});

server.listen(PORT, () => {
  console.log(`Serwer HTTP działa na porcie ${PORT}`);
});
