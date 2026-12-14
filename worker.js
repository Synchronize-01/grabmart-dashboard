import { DurableObject } from 'cloudflare:workers';
import { neon } from '@neondatabase/serverless';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

export class BoardHub extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);

    if (request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const payload = await request.text();
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(payload);
        } catch {}
      }
      return new Response('OK');
    }

    return new Response('Not Found', { status: 404 });
  }

  webSocketMessage() {}
  webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {}
  }
}

async function getActiveOrders(sql) {
  return await sql`
    SELECT id, order_code, status, est_minutes, target_ready_at, note, created_at
    FROM grabmart_orders
    WHERE status IN ('PICKING', 'READY')
    ORDER BY 
      CASE WHEN status = 'READY' THEN 0 ELSE 1 END,
      created_at ASC
  `;
}

async function broadcastOrders(env, orders) {
  if (!env.BOARD_HUB) return;
  const id = env.BOARD_HUB.idFromName('main-board');
  const stub = env.BOARD_HUB.get(id);
  await stub.fetch('https://hub/broadcast', {
    method: 'POST',
    body: JSON.stringify({ type: 'SYNC_ORDERS', orders }),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      const id = env.BOARD_HUB.idFromName('main-board');
      const stub = env.BOARD_HUB.get(id);
      return stub.fetch(request);
    }

    if (url.pathname !== '/api/orders') {
      return new Response('Not Found', { status: 404 });
    }

    const method = request.method;

    if (!env.DATABASE_URL) {
      return jsonResponse({ error: 'DATABASE_URL belum diatur di Cloudflare' }, 500);
    }

    const sql = neon(env.DATABASE_URL);
    const clientPin = request.headers.get('x-admin-pin');
    const validPin = env.ADMIN_PIN || '1234';

    try {
      // 1. GET: Ambil daftar order aktif (atau riwayat selesai khusus admin)
      if (method === 'GET') {
        if (url.searchParams.get('history') === 'true') {
          if (clientPin !== validPin) {
            return jsonResponse({ error: 'PIN Admin salah' }, 401);
          }
          const history = await sql`
            SELECT id, order_code, status, est_minutes, target_ready_at, note, created_at
            FROM grabmart_orders
            WHERE status = 'DONE'
            ORDER BY id DESC
            LIMIT 50
          `;
          return jsonResponse({ history });
        }

        const orders = await getActiveOrders(sql);
        return jsonResponse({ orders });
      }

      // Validasi PIN Admin untuk POST & PUT
      if (clientPin !== validPin) {
        return jsonResponse({ error: 'PIN Admin salah' }, 401);
      }

      if (request.headers.get('x-auth-check') === 'true') {
        return jsonResponse({ ok: true });
      }

      // 2. POST: Tambah pesanan baru + broadcast instan
      if (method === 'POST') {
        const body = await request.json();
        const orderCode = (body.order_code || '').trim().toUpperCase();
        const estMinutes = parseInt(body.est_minutes, 10) || 10;
        const note = (body.note || '').trim();

        if (!orderCode) {
          return jsonResponse({ error: 'Kode order wajib diisi' }, 400);
        }

        const inserted = await sql`
          INSERT INTO grabmart_orders (order_code, status, est_minutes, target_ready_at, note)
          VALUES (
            ${orderCode},
            'PICKING',
            ${estMinutes},
            NOW() + (${estMinutes} * INTERVAL '1 minute'),
            ${note}
          )
          RETURNING *
        `;

        const orders = await getActiveOrders(sql);
        await broadcastOrders(env, orders);

        return jsonResponse({ order: inserted[0] }, 201);
      }

      // 3. PUT: Update status (READY, ADD_TIME, atau DONE sebagai history)
      if (method === 'PUT') {
        const body = await request.json();
        const { id, action, extra_minutes } = body;

        if (!id || !action) {
          return jsonResponse({ error: 'Parameter id dan action wajib ada' }, 400);
        }

        if (action === 'READY') {
          await sql`
            UPDATE grabmart_orders
            SET status = 'READY'
            WHERE id = ${id}
          `;
        } else if (action === 'ADD_TIME') {
          const addMin = parseInt(extra_minutes, 10) || 5;
          await sql`
            UPDATE grabmart_orders
            SET 
              status = 'PICKING',
              est_minutes = est_minutes + ${addMin},
              target_ready_at = GREATEST(target_ready_at, NOW()) + (${addMin} * INTERVAL '1 minute')
            WHERE id = ${id}
          `;
        } else if (action === 'DONE') {
          // Disimpan sebagai history di database, tidak dihapus
          await sql`
            UPDATE grabmart_orders
            SET status = 'DONE'
            WHERE id = ${id}
          `;
        }

        const orders = await getActiveOrders(sql);
        await broadcastOrders(env, orders);

        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: 'Method tidak didukung' }, 405);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  },
};
