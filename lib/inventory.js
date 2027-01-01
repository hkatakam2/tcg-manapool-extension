import { unflattenSvelteKitData } from './depth.js';
import { roundCents } from './format.js';

export function buildTcgplayerManageUrl(productId) {
  const id = Number(productId);
  if (Number.isFinite(id) && id > 0) {
    return `https://store.tcgplayer.com/admin/product/manage/${Math.round(id)}`;
  }
  return 'https://store.tcgplayer.com/admin/product/catalog';
}

export function buildManaPoolManageUrl(sealedMtgjsonId) {
  if (typeof sealedMtgjsonId === 'string' && sealedMtgjsonId.trim()) {
    return `https://manapool.com/seller/inventory/edit/sealed/${encodeURIComponent(sealedMtgjsonId.trim())}`;
  }
  return 'https://manapool.com/seller/inventory';
}

/**
 * Extract the JSON array following `searchResults:` using a balanced-bracket scanner
 * so literal `]` characters inside string descriptions do not break extraction.
 *
 * @param {string} html
 * @returns {Array<Record<string, any>> | null}
 */
function extractSearchResultsArray(html) {
  if (typeof html !== 'string' || !html) return null;
  const markerMatch = /searchResults\s*:\s*\[/.exec(html);
  if (!markerMatch) return null;

  const startIdx = markerMatch.index + markerMatch[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        const jsonText = html.slice(startIdx, i + 1);
        try {
          const parsed = JSON.parse(jsonText);
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/**
 * Parse the authenticated TCGplayer Seller Portal `/admin/product/manage/{id}` HTML
 * to extract the seller's own listed quantity and price.
 *
 * @param {string} html
 * @param {number | string | null} productId
 */
export function parseTcgplayerManageHtml(html, productId = null) {
  const manageUrl = buildTcgplayerManageUrl(productId);
  if (typeof html !== 'string' || !html.trim()) {
    return { status: 'signed_out', manageUrl };
  }

  const rows = extractSearchResultsArray(html);
  if (!rows) {
    return { status: 'signed_out', manageUrl };
  }

  const standardRows = rows.filter(
    (row) => row && typeof row === 'object' && row.IsCustomListing !== true
  );
  const unopenedRows = standardRows.filter(
    (row) => typeof row.ConditionName === 'string' && row.ConditionName.toLowerCase() === 'unopened'
  );
  const targetRows = unopenedRows.length > 0 ? unopenedRows : standardRows;

  let quantity = 0;
  let pendingQuantity = 0;
  let bestRow = null;
  let bestLanded = Infinity;

  for (const row of targetRows) {
    const qty = Math.max(0, Math.round(Number(row.Quantity) || 0));
    const pending = Math.max(0, Math.round(Number(row.PendingQuantity) || 0));
    quantity += qty;
    pendingQuantity += pending;

    if (qty > 0) {
      const price = Number(row.Price);
      const shipping = Number(row.ShippingPrice) || 0;
      if (Number.isFinite(price) && price > 0) {
        const landed = roundCents(price + (Number.isFinite(shipping) ? shipping : 0));
        if (landed < bestLanded) {
          bestLanded = landed;
          bestRow = {
            price: roundCents(price),
            shippingPrice: roundCents(Number.isFinite(shipping) ? shipping : 0),
            landedPrice: landed,
            sellerHasLowestPrice: Boolean(row.SellerHasLowestPrice),
          };
        }
      }
    }
  }

  if (quantity > 0 && bestRow) {
    return {
      status: 'listed',
      quantity,
      pendingQuantity,
      price: bestRow.price,
      shippingPrice: bestRow.shippingPrice,
      landedPrice: bestRow.landedPrice,
      sellerHasLowestPrice: bestRow.sellerHasLowestPrice,
      manageUrl,
    };
  }

  return {
    status: 'not_listed',
    quantity: 0,
    pendingQuantity,
    price: null,
    shippingPrice: 0,
    landedPrice: null,
    sellerHasLowestPrice: false,
    manageUrl,
  };
}

/**
 * Extract signed-in user session info from Mana Pool's SvelteKit `__data.json` NDJSON payload.
 *
 * @param {string} ndjsonText
 * @returns {{ signedIn: boolean, userId: string | null, isSeller: boolean }}
 */
export function parseManaPoolSession(ndjsonText) {
  if (typeof ndjsonText !== 'string' || !ndjsonText.trim()) {
    return { signedIn: false, userId: null, isSeller: false };
  }

  const lines = ndjsonText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'data' || !Array.isArray(obj.nodes)) {
      continue;
    }

    for (const node of obj.nodes) {
      if (
        node &&
        typeof node === 'object' &&
        node.type === 'data' &&
        Array.isArray(node.data) &&
        node.data[0] &&
        typeof node.data[0] === 'object' &&
        !Array.isArray(node.data[0]) &&
        ('user' in node.data[0] || 'session' in node.data[0])
      ) {
        const root = unflattenSvelteKitData(node.data);
        const user = root?.user || root?.session?.user || null;
        const userId = typeof user?.id === 'string' && user.id.trim() ? user.id.trim() : null;
        if (userId) {
          return {
            signedIn: true,
            userId,
            isSeller: Boolean(user?.user_metadata?.is_seller),
          };
        }
      }
    }
  }

  return { signedIn: false, userId: null, isSeller: false };
}

/**
 * Match the signed-in Mana Pool seller's own listings inside the parsed depth payload.
 *
 * @param {string} ndjsonText
 * @param {any} depthPayload
 * @param {string | null} sealedMtgjsonId
 */
export function extractManaPoolSellerInventory(ndjsonOrSession, depthPayload, sealedMtgjsonId = null) {
  const manageUrl = buildManaPoolManageUrl(sealedMtgjsonId || depthPayload?.sealedMtgjsonId || null);
  const session =
    ndjsonOrSession && typeof ndjsonOrSession === 'object' && typeof ndjsonOrSession.signedIn === 'boolean'
      ? ndjsonOrSession
      : parseManaPoolSession(ndjsonOrSession);
  if (!session.signedIn || !session.userId) {
    return { status: 'signed_out', manageUrl };
  }

  const targetId = session.userId.toLowerCase();
  const listings = Array.isArray(depthPayload?.listings) ? depthPayload.listings : [];
  const mine = listings.filter(
    (l) =>
      l &&
      typeof l === 'object' &&
      typeof l.sellerId === 'string' &&
      l.sellerId.toLowerCase() === targetId &&
      Number(l.quantity) > 0
  );

  if (mine.length === 0) {
    return {
      status: 'not_listed',
      quantity: 0,
      price: null,
      shippingPrice: null,
      landedPrice: null,
      country: 'US',
      manageUrl,
    };
  }

  let quantity = 0;
  let best = null;
  for (const item of mine) {
    quantity += Math.max(0, Math.round(Number(item.quantity) || 0));
    if (
      !best ||
      (Number.isFinite(item.landedPrice) && item.landedPrice < best.landedPrice)
    ) {
      best = item;
    }
  }

  return {
    status: 'listed',
    quantity,
    price: typeof best?.price === 'number' ? roundCents(best.price) : null,
    shippingPrice:
      typeof best?.shippingPrice === 'number' ? roundCents(best.shippingPrice) : 0,
    landedPrice:
      typeof best?.landedPrice === 'number' ? roundCents(best.landedPrice) : null,
    country: best?.country || 'US',
    manageUrl,
  };
}

/**
 * Format a compact market-low comparison pill cue (e.g. `At low` or `+$1.50`).
 *
 * @param {number | null} ownLandedPrice
 * @param {number | null} marketLowPrice
 * @returns {{ label: string, tone: 'success' | 'muted', diff: number } | null}
 */
export function formatMarketDeltaCue(ownLandedPrice, marketLowPrice) {
  if (
    typeof ownLandedPrice !== 'number' ||
    !Number.isFinite(ownLandedPrice) ||
    ownLandedPrice <= 0 ||
    typeof marketLowPrice !== 'number' ||
    !Number.isFinite(marketLowPrice) ||
    marketLowPrice <= 0
  ) {
    return null;
  }

  const diff = roundCents(ownLandedPrice - marketLowPrice);
  if (diff <= 0.005) {
    return { label: 'At low', tone: 'success', diff: 0 };
  }
  return { label: `+$${diff.toFixed(2)}`, tone: 'muted', diff };
}
