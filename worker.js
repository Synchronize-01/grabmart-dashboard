import { neon } from '@neondatabase/serverless';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== '/api/orders') {
      return new Response('Not Found', { status: 404 });
    }

    const method = request.method;

    if (!env.DATABASE_URL) {
      return jsonResponse({ error: 'DATABASE_URL belum diatur di Cloudflare' }, 500);
    }

    const sql = neon(env.DATABASE_URL);

    try {
      // 1. GET: Ambil daftar order aktif untuk layar tablet & admin
      if (method === 'GET') {
        const orders = await sql`
          SELECT id, order_code, status, est_minutes, target_ready_at, note, created_at
          FROM grabmart_orders
          WHERE status IN ('PICKING', 'READY')
          ORDER BY 
            CASE WHEN status = 'READY' THEN 0 ELSE 1 END,
            created_at ASC
        `;
        return jsonResponse({ orders });
      }

      // Validasi PIN Admin untuk POST & PUT
      const clientPin = request.headers.get('x-admin-pin');
      const validPin = env.ADMIN_PIN || '1234';
      if (clientPin !== validPin) {
        return jsonResponse({ error: 'PIN Admin salah' }, 401);
      }

      // Cek login PIN saja
      if (request.headers.get('x-auth-check') === 'true') {
        return jsonResponse({ ok: true });
      }

      // 2. POST: Tambah pesanan baru dari panel CSO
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
        return jsonResponse({ order: inserted[0] }, 201);
      }

      // 3. PUT: Update status (READY, ADD_TIME, atau DONE)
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
          await sql`
            DELETE FROM grabmart_orders
            WHERE id = ${id}
          `;
        }

        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: 'Method tidak didukung' }, 405);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  },
};
