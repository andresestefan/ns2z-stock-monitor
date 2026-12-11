const DEFAULT_URL =
  'https://www.nintendo.com/us/store/products/nintendo-switch-2-the-legend-of-zelda-40th-anniversary-edition-121642/';
const DEFAULT_SKU = '121642';

async function sendTelegram(env, text) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      disable_web_page_preview: false,
    }),
  });
  if (!res.ok) {
    throw new Error(`Telegram API ${res.status}: ${await res.text()}`);
  }
}

async function checkStock(env) {
  const url = env.PRODUCT_URL || DEFAULT_URL;
  const sku = env.PRODUCT_SKU || DEFAULT_SKU;

  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Cache-Control': 'no-cache',
    },
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} al consultar Nintendo Store`);
  }

  const html = await res.text();
  const marker = '<script id="__NEXT_DATA__" type="application/json">';
  const start = html.indexOf(marker);
  if (start === -1) {
    throw new Error('No se encontró __NEXT_DATA__');
  }

  const end = html.indexOf('</script>', start);
  const nextData = JSON.parse(html.slice(start + marker.length, end));
  const state = nextData?.props?.pageProps?.initialApolloState;
  const product = state?.[`Product:{"sku":"${sku}"}`];

  if (!product) {
    throw new Error(`SKU ${sku} no encontrado`);
  }

  const priceObj = product['prices({"personalized":false})'];
  return {
    name: product.name,
    sku: product.sku,
    url,
    inStock: Boolean(product.isSalableQty),
    price: priceObj?.finalPrice ?? null,
    currency: priceObj?.currency ?? 'USD',
  };
}

function formatLocalTime(iso = new Date().toISOString()) {
  return new Date(iso).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
}

async function runMonitor(env) {
  const prev = await env.STOCK_KV.get('state', 'json');
  const status = await checkStock(env);
  const label = status.inStock ? 'DISPONIBLE' : 'AGOTADO';
  const now = new Date().toISOString();

  if (!prev || status.inStock !== prev.inStock) {
    const history = (await env.STOCK_KV.get('history', 'json')) || [];
    const entry = !prev
      ? `[${formatLocalTime(now)}] INICIO | SKU ${status.sku} | ${label} | $${status.price} ${status.currency}`
      : `[${formatLocalTime(now)}] CAMBIO | SKU ${status.sku} | ${prev.inStock ? 'DISPONIBLE' : 'AGOTADO'} -> ${label} | $${status.price} ${status.currency}`;
    history.push(entry);
    await env.STOCK_KV.put('history', JSON.stringify(history.slice(-50)));
    await env.STOCK_KV.put('state', JSON.stringify({ inStock: status.inStock, updatedAt: now }));
  }

  if (status.inStock && prev?.inStock !== true) {
    const msg =
      `🚨 ¡HAY STOCK AHORA EN NINTENDO STORE! 🚨\n\n` +
      `¡Entra YA a comprarla!\n` +
      `${status.name}\n` +
      `Precio: $${status.price} ${status.currency}\n\n` +
      `${status.url}`;
    await sendTelegram(env, msg);
  }

  return status;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runMonitor(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === `/webhook/${env.WEBHOOK_SECRET}`) {
      const update = await request.json().catch(() => null);
      const msg = update?.message;
      const text = (msg?.text || '').trim();

      if (String(msg?.chat?.id) === String(env.TELEGRAM_CHAT_ID) && /^\/?status\b/i.test(text)) {
        const status = await checkStock(env);
        const label = status.inStock ? 'DISPONIBLE' : 'AGOTADO';
        const history = (await env.STOCK_KV.get('history', 'json')) || [];
        const recent = history.length ? history.slice(-5).join('\n') : 'Sin registros aún.';
        const reply =
          `Estado actual (SKU ${status.sku}): ${label}\n` +
          `Precio: $${status.price} ${status.currency}\n` +
          `Chequeado: ${formatLocalTime()}\n` +
          `${status.url}\n\n` +
          `Últimos cambios:\n${recent}`;
        await sendTelegram(env, reply);
      }
      return new Response('ok');
    }

    return new Response('Nintendo Stock Monitor OK');
  },
};
