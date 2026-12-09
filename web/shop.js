const $ = (id) => document.getElementById(id);
const krw = (value) => `${new Intl.NumberFormat('ko-KR').format(value)}원`;
const storageKey = 'vibepay-shop-checkout';
const views = ['product', 'order', 'result'];
let catalog;
let saved = {};
let busy = false;
let activeView = 'product';
let quotedProduct;
let shouldPoll = false;
let statusTimer;

try {
  const previous = JSON.parse(sessionStorage.getItem(storageKey));
  if (previous && typeof previous.requestId === 'string') saved = previous;
} catch {
  // Start with the storefront if the browser cannot read the previous session.
}

function save(next) {
  if (next.requestId) sessionStorage.setItem(storageKey, JSON.stringify(next));
  else sessionStorage.removeItem(storageKey);
  saved = next;
}

async function api(path, body) {
  const response = await fetch(path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  });
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw Object.assign(new Error('Checkout request failed'), { status: response.status, code: details?.code ?? details?.error?.code });
  }
  return response.json();
}

function show(view) {
  const changed = activeView !== view;
  activeView = view;
  for (const id of views) $(id).hidden = id !== view;
  if (changed) {
    const heading = $(view === 'product' ? 'product-name' : `${view}-title`);
    heading.tabIndex = -1;
    heading.focus();
    window.scrollTo(0, 0);
  }
}

function updateButtons() {
  for (const id of ['buy', 'shop-retry', 'pay', 'back', 'cancel-order', 'check-status', 'retry-order']) {
    $(id).disabled = busy || (id === 'buy' && !catalog) || (id === 'pay' && !quotedProduct);
  }
}

async function run(operation) {
  if (busy) return;
  clearTimeout(statusTimer);
  busy = true;
  updateButtons();
  try {
    await operation();
  } finally {
    busy = false;
    updateButtons();
    if (shouldPoll) statusTimer = setTimeout(() => run(readStatus), 2500);
  }
}

function showOrder(order = saved.quote ?? catalog?.product) {
  quotedProduct = order;
  $('order-name').textContent = order?.name ?? $('product-name').textContent;
  $('order-seller').textContent = order?.seller ?? $('seller').textContent;
  const price = order ? krw(order.priceKRW) : $('product-price').textContent;
  $('order-price').textContent = price;
  $('pay').textContent = `${price} 결제하기`;
  const available = catalog?.availableKRW;
  $('available').hidden = !Number.isSafeInteger(available);
  $('available').textContent = Number.isSafeInteger(available) ? `사용 가능 ${krw(available)}` : '';
  const insufficient = order && Number.isSafeInteger(available) && available < order.priceKRW;
  $('order-message').textContent = insufficient ? '사용 가능한 테스트 잔액이 부족해요.' : '';
  $('pay').hidden = Boolean(insufficient);
  $('pay').disabled = busy || !order;
  $('cancel-order').hidden = !saved.orderId;
  $('back').hidden = Boolean(saved.requestId);
  show('order');
}

function showResult(title, message, action) {
  $('result-title').textContent = title;
  $('result-message').textContent = message;
  for (const id of ['view-data', 'check-status', 'retry-order']) $(id).hidden = id !== action;
  if (action !== 'view-data') {
    $('delivery-content').hidden = true;
    $('view-data').setAttribute('aria-expanded', 'false');
  }
  show('result');
}

function showUncertain() {
  shouldPoll = Boolean(saved.orderId);
  showResult('결제 상태 확인', '연결이 잠시 지연됐어요. 결제 결과를 자동으로 확인하고 있어요.', 'check-status');
}

function renderOrder(order) {
  const { paymentStatus, deliveryStatus, content } = order;
  shouldPoll = paymentStatus === 'confirming' || (paymentStatus === 'approved' && ['waiting', 'pending'].includes(deliveryStatus));
  if (paymentStatus === 'ready') {
    showOrder(order);
  } else if (paymentStatus === 'canceled') {
    showResult('주문이 취소됐어요', '상품을 구매하려면 주문을 다시 시작해 주세요.', 'retry-order');
  } else if (paymentStatus === 'declined') {
    showResult('결제가 완료되지 않았어요', '결제를 다시 시도하려면 새 주문을 시작해 주세요.', 'retry-order');
  } else if (paymentStatus === 'approved') {
    if (deliveryStatus === 'delivered' && Array.isArray(content?.coordinates) &&
        content.coordinates.length === 2 && content.coordinates.every(Number.isFinite)) {
      $('city').textContent = content.city ?? '부산';
      const [latitude, longitude] = content.coordinates;
      $('latitude').textContent = latitude;
      $('longitude').textContent = longitude;
      $('map-link').href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${latitude},${longitude}`)}`;
      showResult('구매 완료', `${order.seller}에서 테스트 잔액으로 ${krw(order.priceKRW)}을 결제했어요.`, 'view-data');
    } else {
      const message = deliveryStatus === 'attention'
        ? '테스트 결제가 완료됐어요. 데이터 제공 상태를 다시 확인해 주세요.'
        : '테스트 결제가 완료됐어요. 구매한 데이터를 준비하고 있어요.';
      showResult('데이터 제공 확인', message, 'check-status');
    }
  } else {
    showResult('결제 확인 중', '결제 결과를 자동으로 확인하고 있어요. 잠시만 기다려 주세요.', 'check-status');
  }
}

async function loadShop() {
  $('shop-message').textContent = '구매 가능 여부를 확인하고 있어요.';
  $('shop-retry').hidden = true;
  try {
    catalog = await api('/api/shop');
    $('seller').textContent = catalog.product.seller;
    $('product-name').textContent = catalog.product.name;
    $('product-description').textContent = catalog.product.description;
    $('product-price').textContent = krw(catalog.product.priceKRW);
    $('shop-message').textContent = '';
  } catch {
    catalog = undefined;
    $('shop-message').textContent = '지금은 구매 정보를 불러올 수 없어요.';
    $('shop-retry').hidden = false;
  }
}

async function readStatus() {
  if (!saved.orderId) {
    if (!saved.quote && !catalog) return;
    showOrder();
    $('order-message').textContent = '같은 주문으로 연결을 다시 시도할 수 있어요.';
    return;
  }

  try {
    renderOrder(await api(`/api/checkout/status?id=${encodeURIComponent(saved.orderId)}`));
  } catch (error) {
    if (error.status === 404) {
      shouldPoll = false;
      showResult('이전 주문을 찾을 수 없어요', '현재 주문 기록에서 결제 결과를 확인할 수 없어요.');
      return;
    }
    showUncertain();
  }
}

async function pay() {
  if (!quotedProduct) return;
  if (!saved.requestId) {
    try {
      const { id, name, seller, priceKRW } = quotedProduct;
      save({ requestId: crypto.randomUUID(), quote: { id, name, seller, priceKRW } });
    } catch {
      $('order-message').textContent = '주문 정보를 저장할 수 없어요. 브라우저 설정을 확인해 주세요.';
      return;
    }
  }

  $('order-message').textContent = '결제 상태를 확인하고 있어요.';
  $('back').hidden = true;
  try {
    if (!saved.orderId) {
      const { id: productId, priceKRW } = saved.quote ?? quotedProduct;
      const order = await api('/api/checkout/order', { requestId: saved.requestId, productId, priceKRW });
      save({ ...saved, orderId: order.orderId });
      if (order.paymentStatus !== 'ready') {
        renderOrder(order);
        return;
      }
      if (krw(order.priceKRW) !== $('order-price').textContent) {
        showOrder(order);
        $('order-message').textContent = '상품 정보가 변경됐어요. 상품과 결제 금액을 확인해 주세요.';
        return;
      }
    }

    renderOrder(await api('/api/checkout/confirm', { orderId: saved.orderId }));
  } catch (error) {
    if (saved.orderId) {
      // Resolve ambiguous confirmation on the server before allowing another confirm.
      await readStatus();
      if (activeView === 'order') $('order-message').textContent = '결제가 완료되지 않았어요. 같은 주문에서 다시 시도할 수 있어요.';
    } else if (error.status === 409 && (!error.code || error.code === 'QUOTE_CHANGED')) {
      try {
        save({});
      } catch {
        $('order-message').textContent = '변경된 주문을 저장할 수 없어요. 브라우저 설정을 확인해 주세요.';
        return;
      }
      await loadShop();
      if (catalog) {
        showOrder();
        $('order-message').textContent = '상품 정보가 변경됐어요. 상품과 결제 금액을 확인해 주세요.';
      } else {
        show('product');
      }
    } else {
      $('order-message').textContent = '주문 정보를 받지 못했어요. 같은 주문으로 다시 시도해 주세요.';
    }
  }
}

$('buy').addEventListener('click', () => {
  if (!busy && catalog) showOrder();
});
$('shop-retry').addEventListener('click', () => run(loadShop));
$('back').addEventListener('click', () => show('product'));
$('pay').addEventListener('click', () => run(pay));
$('check-status').addEventListener('click', () => run(readStatus));
$('cancel-order').addEventListener('click', () => run(async () => {
  try {
    renderOrder(await api('/api/checkout/cancel', { orderId: saved.orderId }));
  } catch {
    await readStatus();
    if (activeView === 'order') $('order-message').textContent = '주문 취소가 완료되지 않았어요. 다시 시도해 주세요.';
  }
}));
$('retry-order').addEventListener('click', () => run(async () => {
  try {
    save({});
  } catch {
    $('result-message').textContent = '새 주문을 저장할 수 없어요. 브라우저 설정을 확인해 주세요.';
    return;
  }
  show('product');
  await loadShop();
  if (catalog) showOrder();
}));
$('view-data').addEventListener('click', () => {
  const isOpen = !$('delivery-content').hidden;
  $('delivery-content').hidden = isOpen;
  $('view-data').setAttribute('aria-expanded', String(!isOpen));
  if (!isOpen) $('delivery-title').focus();
});

await run(async () => {
  await loadShop();
  if (saved.requestId) await readStatus();
});
