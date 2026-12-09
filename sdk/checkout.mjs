// A display convention for this test mint only. No KRW is collected or exchanged.
function won(atoms) {
  return Number(BigInt(atoms) * 1_500n / 1_000_000n);
}

export function openCheckout({ merchant, chain, ledger, payment, now }) {
  const orders = new Map();

  function productView(p) {
    return { id: p.id, name: p.displayName || p.name, seller: p.seller, priceKRW: won(p.price),
      description: p.description || '' };
  }

  async function shop() {
    const p = productView(await merchant());
    return { product: p, availableKRW: won(await chain.balance(chain.info.buyer)) };
  }

  function view(order) {
    let paymentStatus = order.state;
    let deliveryStatus = 'waiting';
    const settled = ledger.getOrder(order.orderId);
    if (settled?.status === 'paid') {
      paymentStatus = 'approved';
      deliveryStatus = Object.hasOwn(settled, 'content') ? 'delivered' : 'attention';
    } else if (settled?.status === 'denied') {
      paymentStatus = 'declined';
    } else if (settled?.status === 'pending') {
      paymentStatus = 'confirming';
      deliveryStatus = 'pending';
    } else if (paymentStatus === 'ready' && now() >= order.expiresAt) {
      paymentStatus = 'declined';
    }
    const { orderId, priceKRW, name, seller } = order;
    const result = { orderId, priceKRW, name, seller, paymentStatus, deliveryStatus };
    if (deliveryStatus === 'delivered') result.content = settled.content;
    return result;
  }

  async function create({ requestId, productId, priceKRW }) {
    if (typeof requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) {
      return { code: 400, body: { error: '주문 번호를 확인해 주세요.' } };
    }
    const p = await merchant();
    const quote = productView(p);
    if (p.id !== productId || !Number.isSafeInteger(priceKRW) || priceKRW < 1 || priceKRW !== quote.priceKRW) {
      return { code: 409, body: { code: 'QUOTE_CHANGED', error: '상품 정보가 변경됐어요. 가격을 다시 확인해 주세요.' } };
    }
    const orderId = 'co_' + requestId;
    if (!orders.has(orderId)) {
      orders.set(orderId, { ...quote, orderId, product: p, state: 'ready', expiresAt: now() + 600_000 });
    }
    return { code: 200, body: view(orders.get(orderId)) };
  }

  async function handle(action, orderId) {
    const order = orders.get(orderId);
    if (!order) return { code: 404, body: { error: '주문을 찾을 수 없어요. 구매 내역을 확인해 주세요.' } };
    const status = view(order).paymentStatus;
    if (action === 'cancel' && status === 'ready') order.state = 'canceled';
    if (action === 'confirm' && status === 'ready') {
      order.state = 'confirming';
      try {
        const amount = order.product.price;
        if (await chain.balance(chain.info.buyer) < amount || now() >= order.expiresAt) {
          order.state = 'declined';
        } else {
          ledger.reserve(orderId, order.product, { singlePurchase: true });
          await payment.run(orderId);
        }
      } catch {
        // Once reserved, reconciliation recovers the original transfer. Never submit a new one here.
        if (!ledger.getOrder(orderId)) order.state = 'ready';
        return { code: 503, body: { error: '결제 결과를 확인하고 있어요. 잠시 후 주문 상태를 확인해 주세요.' } };
      }
    }
    const body = view(order);
    return { code: body.paymentStatus === 'confirming' ? 202 : 200, body };
  }

  return { shop, create, handle };
}
