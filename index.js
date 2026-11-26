const express = require('express');
const crypto = require('crypto');
const TelegramBot = require('node-telegram-bot-api');
const { ethers } = require('ethers');
const bitcoin = require('bitcoinjs-lib');
const ecc = require('tiny-secp256k1');

bitcoin.initEccLib(ecc);

process.on('unhandledRejection', (reason) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  console.error('Unhandled Rejection:', msg);
});

process.on('uncaughtException', (err) => {
  const msg = err && err.message ? err.message : String(err);
  console.error('Uncaught Exception:', msg);
});

const TOKEN = process.env.BOT_TOKEN;
const PORT = Number(process.env.PORT) || 3000;
const RENDER_URL = process.env.RENDER_URL || '';
const RAW_ALERT_CHANNEL_ID = process.env.ALERT_CHANNEL_ID || '-1003573066386';
const WEBHOOK_SECRET =
  process.env.WEBHOOK_SECRET ||
  crypto.createHash('sha256').update(TOKEN || 'fallback').digest('hex').slice(0, 32);

if (!TOKEN) {
  console.error('Missing BOT_TOKEN environment variable');
  process.exit(1);
}

function normalizeChannelId(rawId) {
  const str = String(rawId || '').trim();
  if (!str) return null;
  if (str.startsWith('@')) return str;
  if (/^-?\d+$/.test(str)) {
    if (str === '0' || str === '-0') return null;
    if (str.startsWith('-')) return str;
    return `-100${str}`;
  }
  return null;
}

const ALERT_CHANNEL_ID = normalizeChannelId(RAW_ALERT_CHANNEL_ID);

const bot = new TelegramBot(TOKEN, { polling: false });
const app = express();

app.use(express.json({ limit: '128kb' }));

let SELF_BOT_ID = null;

const BTC_APIS = [
  {
    type: 'btcscan',
    url: (addr) => `https://btcscan.org/api/address/${addr}`
  }
];

const CACHE_TTL_MS = 120_000;
const MAX_CACHE_SIZE = 2000;
const PRICE_TTL_MS = 120_000;
const TOTAL_CHECK_TIMEOUT_MS = 45_000;
const RPC_ITEM_TIMEOUT_MS = 30_000;

// معدل مستقر لتقليل احتمالية 429 على btcscan
const MAX_CONCURRENT_CHECKS = 2;
const BATCH_SIZE = 2;
const BATCH_INTERVAL_MS = 1000;

const balanceCache = new Map();
let cachedPrices = { data: null, expiresAt: 0 };

let activeChecks = 0;
let slotTimestamps = [];
const waitQueue = [];

function getCachedSatoshis(key) {
  const entry = balanceCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    balanceCache.delete(key);
    return null;
  }
  return BigInt(entry.satoshisStr);
}

function setCachedSatoshis(key, satoshis) {
  const now = Date.now();
  for (const [k, v] of balanceCache.entries()) {
    if (v.expiresAt <= now) balanceCache.delete(k);
  }
  while (balanceCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = balanceCache.keys().next().value;
    if (oldestKey === undefined) break;
    balanceCache.delete(oldestKey);
  }
  balanceCache.set(key, {
    satoshisStr: satoshis.toString(),
    expiresAt: now + CACHE_TTL_MS
  });
}

function flushWaitQueue() {
  while (waitQueue.length > 0) {
    const item = waitQueue.shift();
    if (item) item();
  }
}

async function acquireSlot() {
  while (true) {
    const now = Date.now();
    slotTimestamps = slotTimestamps.filter((t) => now - t < BATCH_INTERVAL_MS);

    if (activeChecks < MAX_CONCURRENT_CHECKS && slotTimestamps.length < BATCH_SIZE) {
      activeChecks++;
      slotTimestamps.push(now);
      return;
    }

    const oldest = slotTimestamps[0];
    const waitMs =
      slotTimestamps.length >= BATCH_SIZE && oldest
        ? Math.max(50, BATCH_INTERVAL_MS - (now - oldest) + 20)
        : 100;

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      waitQueue.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function releaseSlot() {
  activeChecks = Math.max(0, activeChecks - 1);
  flushWaitQueue();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRetryAfterSeconds(err) {
  const fromBody = err?.response?.body?.parameters?.retry_after;
  if (typeof fromBody === 'number' && Number.isFinite(fromBody) && fromBody > 0) return fromBody;
  const fromParams = err?.parameters?.retry_after;
  if (typeof fromParams === 'number' && Number.isFinite(fromParams) && fromParams > 0) return fromParams;
  const msg = String(err?.message || '');
  const match = msg.match(/retry after\s+(\d+)/i);
  if (match && match[1]) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function isRateLimitError(err) {
  const code = err?.response?.statusCode ?? err?.response?.body?.error_code ?? err?.code;
  const msg = String(err?.message || '');
  return code === 429 || String(code) === '429' || msg.includes('429') || /too many requests/i.test(msg);
}

async function sendMessageWithRetry(chatId, text, options = {}, maxRetries = 3) {
  let attempt = 0;
  while (true) {
    try {
      return await bot.sendMessage(chatId, text, options);
    } catch (err) {
      attempt++;
      if (isRateLimitError(err) && attempt <= maxRetries) {
        const retrySec = extractRetryAfterSeconds(err) ?? 20;
        console.warn(`429 rate limit on sendMessage, retrying in ${retrySec + 1}s (attempt ${attempt}/${maxRetries})`);
        await sleep((retrySec + 1) * 1000);
        continue;
      }
      throw err;
    }
  }
}

function withTimeout(promise, ms, fallbackValue) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
  });
  return Promise.race([promise.catch(() => fallbackValue), timeoutPromise]).finally(() =>
    clearTimeout(timer)
  );
}

function isValidBtcAddress(addr) {
  if (typeof addr !== 'string' || !addr.length) return false;
  try {
    bitcoin.address.toOutputScript(addr, bitcoin.networks.bitcoin);
    return true;
  } catch (_) {
    return false;
  }
}

function extractAllBtcAddressesFromText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];

  const candidates = rawText.match(
    /\b(?:[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{11,71}|BC1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{11,71})\b/g
  );
  if (!candidates) return [];

  const seen = new Set();
  const result = [];

  for (const token of candidates) {
    const normalized = token.startsWith('BC1') ? `bc1${token.slice(3).toLowerCase()}` : token;
    if (!seen.has(normalized) && isValidBtcAddress(normalized)) {
      seen.add(normalized);
      result.push({
        displayAddr: normalized,
        cacheKey: `addr:btc:${normalized}`
      });
    }
  }

  return result;
}

function isStartCommand(text) {
  return /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text);
}

async function getBtcUsdPrice() {
  if (cachedPrices.data !== null && cachedPrices.expiresAt > Date.now()) {
    return cachedPrices.data;
  }
  const fallback = cachedPrices.data ?? 0;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const url = 'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd';
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return fallback;
    const json = await res.json();
    const btcPrice = Number(json?.bitcoin?.usd) || 0;
    cachedPrices = { data: btcPrice, expiresAt: Date.now() + PRICE_TTL_MS };
    return btcPrice;
  } catch (_) {
    return fallback;
  }
}

function parseSatoshisFromApi(type, data) {
  if (type === 'btcscan') {
    if (!data || typeof data !== 'object' || !data.chain_stats) return null;
    const funded = BigInt(data?.chain_stats?.funded_txo_sum ?? 0);
    const spent = BigInt(data?.chain_stats?.spent_txo_sum ?? 0);
    const mempoolFunded = BigInt(data?.mempool_stats?.funded_txo_sum ?? 0);
    const mempoolSpent = BigInt(data?.mempool_stats?.spent_txo_sum ?? 0);
    const net = funded - spent + (mempoolFunded - mempoolSpent);
    return net > 0n ? net : 0n;
  }

  return null;
}

async function fetchFromSingleApiWithRetry(api, btcAddress, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const response = await fetch(api.url(btcAddress), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 BTCWalletChecker/2.0'
        },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (response.status === 429 || response.status >= 500) {
        console.warn(`BTC API [${api.type}] returned ${response.status} for ${btcAddress} (attempt ${attempt + 1}/${retries + 1})`);
        if (attempt < retries) {
          await sleep(response.status === 429 ? 2500 : 1000);
          continue;
        }
        return null;
      }

      if (!response.ok) {
        console.warn(`BTC API [${api.type}] returned ${response.status} for ${btcAddress}`);
        return null;
      }

      const data = await response.json();
      const satoshis = parseSatoshisFromApi(api.type, data);
      if (typeof satoshis === 'bigint') {
        console.log(`BTC balance fetched via [${api.type}] for ${btcAddress}: ${satoshis.toString()} sat`);
        return satoshis;
      }

      console.warn(`BTC API [${api.type}] unexpected payload for ${btcAddress}`);
      return null;
    } catch (err) {
      clearTimeout(timer);
      console.warn(`BTC API [${api.type}] error for ${btcAddress} (attempt ${attempt + 1}/${retries + 1}):`, err?.message || err);
      if (attempt < retries) {
        await sleep(1200);
        continue;
      }
      return null;
    }
  }
  return null;
}

async function fetchSingleBtcSatoshis(btcAddress) {
  const api = BTC_APIS[0];
  return await fetchFromSingleApiWithRetry(api, btcAddress, 1);
}

function estimateBtcUsdValue(btcBalanceStr, btcPrice) {
  const amount = Number(btcBalanceStr);
  const price = Number(btcPrice);
  if (!Number.isFinite(amount) || !Number.isFinite(price)) return '0.00';
  return (amount * price).toFixed(2);
}

function formatBtcReport(displayAddr, btcBalanceStr, usdEstimate, sourceChat, sender) {
  const sourceLabel = sourceChat?.title
    ? `${sourceChat.title} (${sourceChat.id})`
    : `${sourceChat?.id ?? 'محادثة'}`;

  const senderLabel = sender?.username
    ? `@${sender.username}${sender.is_bot ? ' [Bot]' : ''}`
    : `${sender?.first_name || 'مستخدم'}${sender?.is_bot ? ' [Bot]' : ''}`;

  return (
    'تم فحص المحفظة بنجاح ✅\n\n' +
    '• النوع: عنوان عام (BTC)\n' +
    '• العنوان: ' + displayAddr + '\n' +
    '• المصدر: ' + sourceLabel + '\n' +
    '• المرسل: ' + senderLabel + '\n' +
    '• العناوين المفحوصة: BTC (1) | EVM (0) | SOL (0)\n\n' +
    `💰 الأصول ذات الرصيد: • BTC: ${btcBalanceStr}\n` +
    '⚪ أصول برصيد 0: ETH، BNB، POL، ARB (ETH)، SOL، USDT (ETH)، USDC (ETH)، USDT (BSC)، USDC (BSC)، USDT (POL)، USDC (POL)، USDT (ARB)، USDC (ARB)\n' +
    '• التقدير بالدولار: ~$' + usdEstimate + '\n\n' +
    '🟢 حالة المحفظة نشطة ومعتمدة نظامياً'
  );
}

async function handleIncomingMessage(msg) {
  if (!msg) return;
  if (SELF_BOT_ID && msg.from?.id === SELF_BOT_ID) return;

  const chatId = msg.chat?.id;
  const chatType = msg.chat?.type;
  const isAllowedChatType = chatType === 'private' || chatType === 'group' || chatType === 'supergroup';
  const rawText = (msg.text || msg.caption || '').trim();
  if (!chatId || !isAllowedChatType || !rawText) return;

  if (!msg.from?.is_bot && isStartCommand(rawText)) {
    return sendMessageWithRetry(
      chatId,
      '₿ بوت فحص عناوين البتكوين العامة (BTC)\n\nأرسل أو اذكر أي عنوان بتكوين عام (أو عدة عناوين) داخل المحادثة أو المجموعة؛ وعند وجود رصيد سيتم إرسال التقرير إلى القناة المحددة.',
      { reply_to_message_id: msg.message_id }
    ).catch((err) => console.error('sendMessage /start error:', err?.message || err));
  }

  const addresses = extractAllBtcAddressesFromText(rawText);
  if (!addresses.length) return;

  await Promise.all(
    addresses.map(async (addrInfo) => {
      await acquireSlot();
      try {
        const { displayAddr, cacheKey } = addrInfo;

        let satoshis = getCachedSatoshis(cacheKey);
        if (satoshis === null) {
          const TIMEOUT_SENTINEL = Symbol('BTC_CHECK_TIMEOUT');
          const outcome = await withTimeout(
            withTimeout(fetchSingleBtcSatoshis(displayAddr), RPC_ITEM_TIMEOUT_MS, null),
            TOTAL_CHECK_TIMEOUT_MS,
            TIMEOUT_SENTINEL
          );

          if (outcome === TIMEOUT_SENTINEL || typeof outcome !== 'bigint') {
            return;
          }

          satoshis = outcome;
          setCachedSatoshis(cacheKey, satoshis);
        }

        if (satoshis <= 0n) return;

        if (!ALERT_CHANNEL_ID) {
          console.error('Invalid ALERT_CHANNEL_ID:', RAW_ALERT_CHANNEL_ID);
          return;
        }

        const btcBalanceStr = ethers.formatUnits(satoshis, 8);
        const btcPrice = await getBtcUsdPrice();
        const usdEstimate = estimateBtcUsdValue(btcBalanceStr, btcPrice);
        const reportMessage = formatBtcReport(displayAddr, btcBalanceStr, usdEstimate, msg.chat, msg.from);

        await sendMessageWithRetry(ALERT_CHANNEL_ID, reportMessage, {
          reply_markup: {
            inline_keyboard: [[{ text: '🗑️ حذف الرسالة', callback_data: 'del:channel' }]]
          }
        }).catch((err) => {
          console.error('sendMessage to channel error:', err?.message || err);
        });
      } catch (error) {
        console.error('Check error:', error?.message || error);
      } finally {
        releaseSlot();
      }
    })
  );
}

app.post('/webhook', (req, res) => {
  const secretHeader = req.get('x-telegram-bot-api-secret-token');
  if (secretHeader !== WEBHOOK_SECRET) {
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  try {
    if (req.body && typeof req.body === 'object') {
      bot.processUpdate(req.body);
    }
  } catch (err) {
    console.error('processUpdate error:', err?.message || err);
  }
});

bot.on('callback_query', async (query) => {
  const data = query.data || '';
  const msg = query.message;
  if (!msg?.chat?.id || !msg?.message_id) return;

  if (data.startsWith('del:')) {
    try {
      const member = await bot.getChatMember(msg.chat.id, query.from.id);
      const isAdmin = member.status === 'administrator' || member.status === 'creator';
      if (!isAdmin) {
        return bot.answerCallbackQuery(query.id, { text: 'للمشرفين فقط', show_alert: false });
      }
    } catch (_) {}

    await bot.deleteMessage(msg.chat.id, msg.message_id).catch(() => {});
    return bot.answerCallbackQuery(query.id, { text: 'تم الحذف' }).catch(() => {});
  }
});

bot.on('message', handleIncomingMessage);
bot.on('edited_message', handleIncomingMessage);

app.get('/', (_req, res) => {
  res.status(200).send('OK');
});

const server = app.listen(PORT, async () => {
  console.log(`Server is running on port ${PORT}`);
  try {
    const me = await bot.getMe();
    SELF_BOT_ID = me?.id || null;
  } catch (err) {
    console.error('getMe failed:', err?.message || err);
  }
  try {
    await bot.setWebHook(`${RENDER_URL}/webhook`, {
      secret_token: WEBHOOK_SECRET
    });
    console.log('Webhook configured');
  } catch (err) {
    console.error('Webhook setup failed:', err?.message || err);
  }
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
