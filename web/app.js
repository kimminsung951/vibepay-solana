const el = id => document.getElementById(id);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const amount = units => (Number(units ?? 0) / 1e6).toLocaleString('en-US', {
  minimumFractionDigits: 2, maximumFractionDigits: 6,
});
const units = input => Math.round(Number(input) * 1e6);
const short = value => value ? value.slice(0, 8) + '…' + value.slice(-6) : '';
const time = value => new Date(value).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
const dateTime = value => new Intl.DateTimeFormat('ko-KR', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
}).format(value);
const labels = { paid: '정산 완료', denied: '결제 차단', pending: '확인 중' };

let state;
let selected = new Set();
let last = null;
let busy = false;
let backgroundRefresh;
let pendingOrders = new Set();
let noticeOrders = [];
let actionNotice;
let refreshFailed = false;

async function request(path, body) {
  const res = await fetch('/api/' + path, body === undefined ? {
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
  } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok && !data.status) throw Error(data.error || '요청에 실패했습니다.');
  return data;
}

function activePolicy() {
  const policy = state?.policy;
  return policy?.active && policy.expiresAt > Date.now() ? policy : null;
}

function notice(text, tone = '') {
  noticeOrders = [];
  actionNotice = { text, tone };
  renderNotice();
}

function renderNotice() {
  const message = refreshFailed
    ? { text: '주문 상태를 불러오지 못했어요. 잠시 후 다시 확인합니다.', tone: 'error' }
    : actionNotice;
  if (!message) return;
  el('notice').textContent = message.text;
  el('notice').dataset.tone = message.tone;
}

function showOrderNotice(orders, text, tone = '') {
  notice(text, tone);
  if (orders.some(order => order.status === 'pending')) {
    noticeOrders = orders.map(order => order.id);
  }
}

async function tick() {
  updateControls();
  if (busy || backgroundRefresh || !pendingOrders.size) return;
  backgroundRefresh = refresh(true);
  try {
    await backgroundRefresh;
  } catch {
    if (!busy) {
      refreshFailed = true;
      renderNotice();
    }
  } finally {
    backgroundRefresh = undefined;
  }
}

function updateControls() {
  if (!state) return;
  const policy = state.policy;
  const active = activePolicy();
  const sameScope = active && selected.size === active.products.length &&
    active.products.every(id => selected.has(id));
  const chosen = state.products.filter(product => selected.has(product.id));
  const total = chosen.reduce((sum, product) => sum + product.price, 0);

  el('approve').disabled = busy || !chosen.length;
  el('approve').textContent = active ? '10분간 권한 다시 승인' : '10분간 예산 승인';
  el('revoke').hidden = !active;
  el('revoke').disabled = busy;
  el('batch').disabled = busy || !active || !chosen.length;
  el('retry').disabled = busy || !last;
  el('open-register').disabled = busy;
  el('connect-merchant').hidden = state.mode !== 'local';
  el('connect-merchant').disabled = busy;
  el('submit-register').disabled = busy;
  el('selection-total').textContent = chosen.length + '개 선택 · ' + amount(total) + ' demoUSD';
  el('selection-state').textContent = !chosen.length ? '상품을 선택해 주세요.' :
    !active ? '결제하려면 먼저 예산을 승인해 주세요.' :
    !sameScope ? '선택 목록과 현재 승인 범위가 달라요.' :
    total > active.remaining || chosen.some(product => product.price > active.perCall) ?
      '한도를 넘는 주문은 자동으로 차단돼요.' : '선택한 상품을 마켓 순서대로 결제해요.';

  const status = active ? '승인 활성' : policy?.revokedAt ? '권한 철회' : policy ? '기간 만료' : '승인 대기';
  el('policy-status').textContent = status;
  el('policy-status').classList.toggle('active', Boolean(active));
  el('balance-label').textContent = policy && !active ? '종료 시 남은 예산' : '남은 승인 예산';
  el('remaining').textContent = amount(policy?.remaining);
  el('budget-fill').style.width = policy ? Math.min(100, (policy.spent + policy.reserved) / policy.total * 100) + '%' : '0%';
  el('spent').textContent = policy
    ? '사용 ' + amount(policy.spent) + ' / ' + amount(policy.total) +
      (policy.reserved ? ' · 처리 중 ' + amount(policy.reserved) : '')
    : '예산을 승인하면 여기에서 잔액을 확인할 수 있어요.';
  el('scope').textContent = active
    ? '승인 상품 ' + active.products.length + '개 · 건당 ' + amount(active.perCall) + ' · ' + time(active.expiresAt) + ' 만료'
    : '마켓에서 상품을 선택해 주세요.';

  for (const row of el('catalog').querySelectorAll('.product')) {
    const id = row.dataset.product;
    const allowed = active?.products.includes(id);
    row.querySelector('.scope-tag').textContent = allowed ? '승인 범위' : active ? '범위 밖' : '승인 전';
    row.querySelector('.scope-tag').classList.toggle('allowed', Boolean(allowed));
    row.querySelector('[data-buy]').disabled = busy || !active;
    row.querySelector('[data-select]').disabled = busy;
  }
}

function receipt(order) {
  const product = state.products.find(item => item.id === order.productId);
  const signature = order.transaction;
  const received = Number.isSafeInteger(order.balanceAfter) && Number.isSafeInteger(order.balanceBefore)
    ? order.balanceAfter - order.balanceBefore : null;
  const checked = order.status === 'paid' && product?.address === order.address &&
    received === order.amount && Boolean(signature);
  const explorer = state.mode === 'devnet' && signature ?
    '<a class="outline explorer" href="https://explorer.solana.com/tx/' + encodeURIComponent(signature) +
    '?cluster=devnet" target="_blank" rel="noopener noreferrer">Solana Explorer ↗</a>' : '';
  const timestamp = order.status === 'pending' ? order.createdAt : order.updatedAt;
  const hasContent = checked && Object.hasOwn(order, 'content');
  return `<details class="receipt" data-order="${escape(order.id)}">
    <summary>
      <span class="tag ${escape(order.status)}">${labels[order.status] || labels.pending}</span>
      <span class="order-title"><strong>${escape(order.name || product?.name)}</strong><span>${escape(order.seller || product?.seller)}</span></span>
      <span class="receipt-time" data-order-time>${escape(dateTime(timestamp))}</span>
      <span class="order-amount">${amount(order.amount)} <small>demoUSD</small></span>
      <span aria-hidden="true" class="chevron">⌄</span>
    </summary>
    <div class="receipt-body">
      ${checked ? `<div class="receipt-proof"><div><p class="confirmation">판매자 입금 확인</p><p class="receipt-caption">등록된 테스트 지갑이 ${amount(received)} demoUSD를 받았습니다.</p></div>
        ${order.entitlement ? `<button class="entitlement-button" data-open-entitlement="${escape(order.id)}">구매 확인서 열기 <span aria-hidden="true">↗</span></button>` : ''}
      </div>` : ''}
      ${checked && order.instruction ? `<section class="chain-proof" aria-label="Solana 거래 증빙">
        <div class="chain-proof-heading"><strong>Solana 거래 증빙</strong><span>${state.mode === 'local' ? '로컬 LiteSVM' : 'Devnet'}</span></div>
        <dl>
          <div><dt>토큰 명령</dt><dd><code>${escape(order.instruction)}</code></dd></div>
          <div><dt>판매자 계정 잔액</dt><dd>${amount(order.balanceBefore)} → <strong>${amount(order.balanceAfter)} demoUSD</strong></dd></div>
          <div><dt>수취 토큰 계정</dt><dd><code>${escape(order.sellerTokenAccount)}</code></dd></div>
        </dl>
        ${order.programLogs?.length ? `<details class="chain-logs"><summary>실행 로그 보기</summary><pre>${escape(order.programLogs.join('\n'))}</pre></details>` : ''}
      </section>` : ''}
      ${order.reason ? '<p class="receipt-reason">' + escape(order.reason) + '</p>' : ''}
      <dl>
        <div><dt>구매 유형</dt><dd data-purchase-type>${escape(product?.kind || '개별 상품 구매')}</dd></div>
        <div><dt>${order.status === 'paid' ? '정산 시각' : '주문 시각'}</dt><dd>${escape(dateTime(timestamp))}</dd></div>
        <div><dt>판매자 수취 지갑</dt><dd><code>${escape(order.address) || '—'}</code></dd></div>
        ${received === null ? '' : `<div><dt>수취 지갑 잔액</dt><dd data-settlement-balance>${amount(order.balanceBefore)} → <strong>${amount(order.balanceAfter)}</strong> demoUSD</dd></div>`}
        <div><dt>요청 금액</dt><dd>${amount(order.amount)} demoUSD</dd></div>
        ${received === null ? '' : '<div><dt>수취 잔액 증가</dt><dd data-received>' + amount(received) + ' demoUSD</dd></div>'}
        <div><dt>거래 서명</dt><dd><code data-signature>${escape(signature) || '—'}</code></dd></div>
        ${checked && order.sellerReceiptUrl ? `<div><dt>판매자 측 기록</dt><dd><a data-seller-receipt href="${escape(order.sellerReceiptUrl)}" target="_blank" rel="noopener noreferrer">이 거래의 수취 기록 열기 ↗</a></dd></div>` : ''}
        <div><dt>요청 ID</dt><dd><code>${escape(order.id)}</code></dd></div>
        ${product?.resourceUrl ? `<div><dt>콘텐츠 출처</dt><dd><code data-resource-url>${escape(product.resourceUrl)}</code></dd></div>` : ''}
      </dl>
      ${hasContent ? `<div class="receipt-content"><h3>판매자가 전달한 콘텐츠</h3><pre data-order-content>${escape(JSON.stringify(order.content, null, 2))}</pre></div>`
        : checked && order.deliveryError ? `<p class="receipt-reason" data-delivery-error>콘텐츠 수신 실패 · ${escape(order.deliveryError)}</p>` : ''}
      ${signature && state.mode !== 'devnet' ? '<small>로컬 Solana 실행 환경에서 생성한 거래 서명입니다.</small>' : ''}
      ${explorer}
    </div>
  </details>`;
}

async function refresh(background = false) {
  const nextState = await request('state');
  if (background && busy) return;
  const openOrders = new Set([...el('orders').querySelectorAll('[open]')].map(row => row.dataset.order));
  const first = !state;
  state = nextState;
  pendingOrders = new Set(state.orders.filter(order => order.status === 'pending').map(order => order.id));
  refreshFailed = false;
  if (noticeOrders.length && noticeOrders.every(id => !pendingOrders.has(id))) {
    const settled = state.orders.filter(order => noticeOrders.includes(order.id));
    const denied = settled.filter(order => order.status === 'denied').length;
    const paid = settled.filter(order => order.status === 'paid').length;
    const result = [paid && `정산 완료 ${paid}건`, denied && `결제 차단 ${denied}건`].filter(Boolean).join(' · ');
    notice(result || '거래 내역에서 주문 상태를 확인해 주세요.', denied ? 'error' : paid ? 'success' : '');
  } else {
    renderNotice();
  }
  if (first) {
    selected = new Set(state.policy?.products ?? state.products.map(product => product.id));
    const latest = state.orders[0];
    if (latest) last = { id: latest.id, productId: latest.productId };
  }

  el('network').textContent = state.mode === 'devnet' ? 'Solana Devnet' : 'Solana · Local LiteSVM';
  el('buyer').textContent = short(state.buyer);
  el('buyer').title = state.buyer;
  const sellers = new Set(state.products.map(product => product.sellerId)).size;
  el('catalog-count').textContent = '판매자 ' + sellers + '곳 · 상품 ' + state.products.length + '개';
  el('catalog').innerHTML = state.products.map((product, index) => `<article class="product" data-product="${escape(product.id)}">
    <label class="choose"><input type="checkbox" data-select="${escape(product.id)}" aria-label="${escape(product.name)} 선택" ${selected.has(product.id) ? 'checked' : ''}></label>
    <div class="merchant-icon icon-${index % 3}" aria-hidden="true"><i></i></div>
    <div class="product-info">
      <div class="product-meta"><span class="purchase-kind">${escape(product.kind || '개별 상품 구매')}</span><span class="scope-tag"></span></div>
      <h3>${escape(product.name)}</h3>
      <div class="seller-line"><span class="merchant-name">${escape(product.seller)}</span><code class="address" title="${escape(product.address)}">${escape(short(product.address))}</code></div>
    </div>
    <div class="payout"><span>판매자 잔액</span><strong>${amount(product.balance)} <small>demoUSD</small></strong></div>
    <button class="outline buy" data-buy="${escape(product.id)}" aria-label="${escape(product.name)} ${amount(product.price)} demoUSD 결제">${amount(product.price)} <span>결제</span></button>
  </article>`).join('');
  const paid = state.orders.filter(order => order.status === 'paid');
  el('history-count').textContent = state.orders.length ? '주문 ' + state.orders.length + '건 · 정산 완료 ' + paid.length +
    '건 · 총 결제 ' + amount(paid.reduce((total, order) => total + order.amount, 0)) + ' demoUSD' :
    '주문을 열어 구매 확인서와 정산 영수증을 확인하세요.';
  el('orders').innerHTML = state.orders.map(receipt).join('') || '<div class="empty">아직 거래 내역이 없어요.</div>';
  for (const row of el('orders').querySelectorAll('.receipt')) row.open = openOrders.has(row.dataset.order);
  updateControls();
}

async function run(action, errorTarget) {
  if (busy) return;
  busy = true;
  updateControls();
  try {
    await backgroundRefresh?.catch(() => {});
    refreshFailed = false;
    await action();
    try {
      await refresh();
    } catch (error) {
      if (!pendingOrders.size) throw error;
      refreshFailed = true;
      renderNotice();
    }
  } catch (error) {
    notice(error.message, 'error');
    if (errorTarget) {
      errorTarget.hidden = false;
      errorTarget.textContent = error.message;
    }
  } finally {
    busy = false;
    updateControls();
  }
}

async function buy(productId, id = crypto.randomUUID()) {
  last = { id, productId };
  const order = await request('buy', last);
  if (order.status === 'pending') pendingOrders.add(id);
  return order;
}

el('approval').onsubmit = event => {
  event.preventDefault();
  run(async () => {
    await request('approve', {
      total: units(el('total').value),
      perCall: units(el('cap').value),
      products: [...selected],
      ttl: 600,
    });
    notice('선택한 상품의 결제 권한을 10분간 승인했어요.', 'success');
  });
};

el('revoke').onclick = () => run(async () => {
  await request('revoke', {});
  notice('결제 권한을 철회했어요. 새 결제를 시작하려면 다시 승인해 주세요.');
});

el('catalog').onchange = event => {
  const id = event.target.dataset.select;
  if (!id) return;
  if (event.target.checked) selected.add(id);
  else selected.delete(id);
  updateControls();
};

el('catalog').onclick = event => {
  const id = event.target.closest('[data-buy]')?.dataset.buy;
  if (!id) return;
  run(async () => {
    notice('결제 요청을 처리하고 있어요.');
    const order = await buy(id);
    showOrderNotice([order], order.status === 'paid' ? order.seller + ' 지갑으로 정산했어요.' : order.reason || labels[order.status],
      order.status === 'paid' ? 'success' : order.status === 'denied' ? 'error' : '');
  });
};

el('batch').onclick = () => run(async () => {
  const orders = [];
  const queue = state.products.filter(product => selected.has(product.id)).map(product => product.id);
  for (const id of queue) {
    notice('결제 요청 처리 중 (' + (orders.length + 1) + '/' + queue.length + ')');
    orders.push(await buy(id));
  }
  const counts = Object.keys(labels).map(status => orders.filter(order => order.status === status).length);
  showOrderNotice(orders, counts.map((count, index) => count ? Object.values(labels)[index] + ' ' + count + '건' : '')
    .filter(Boolean).join(' · '), counts[1] ? 'error' : counts[2] ? '' : 'success');
});

el('retry').onclick = () => run(async () => {
  if (!last) return;
  const order = await buy(last.productId, last.id);
  showOrderNotice([order], '같은 요청 ID의 결과 · ' + labels[order.status] + (order.reason ? ' · ' + order.reason : ''),
    order.status === 'paid' ? 'success' : order.status === 'denied' ? 'error' : '');
});

el('orders').onclick = event => {
  const id = event.target.closest('[data-open-entitlement]')?.dataset.openEntitlement;
  if (!id) return;
  const order = state.orders.find(item => item.id === id && item.status === 'paid' && item.entitlement);
  if (!order) return;
  const ticket = order.entitlement;
  el('entitlement-content').innerHTML = `
    <div class="voucher-head"><span class="voucher-state">✓ 발급 완료</span><h2 id="entitlement-title">${escape(order.name)}</h2><p>${escape(ticket.kind)} · ${escape(order.seller)}</p></div>
    <dl class="voucher-details"><div><dt>결제 금액</dt><dd data-entitlement-amount>${amount(order.amount)} <small>demoUSD</small></dd></div>
      <div><dt>발급 시각</dt><dd>${escape(dateTime(ticket.issuedAt))}</dd></div>
      <div><dt>확인서 번호</dt><dd><code data-entitlement-id>${escape(ticket.id)}</code></dd></div></dl>`;
  el('entitlement-dialog').showModal();
};
el('close-entitlement').onclick = () => el('entitlement-dialog').close();

el('open-register').onclick = () => el('seller-dialog').showModal();
el('connect-merchant').onclick = () => run(async () => {
  const { product } = await request('connect-merchant', {});
  selected.add(product.id);
  notice('판매자 상품을 연결하고 선택했어요. 새 상품이 포함된 결제 권한을 승인해 주세요.', 'success');
});
el('close-register').onclick = () => el('seller-dialog').close();
el('register').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const fields = new FormData(form);
  const address = fields.get('address').trim();
  el('register-error').hidden = true;
  run(async () => {
    const { product } = await request('register', {
      seller: fields.get('seller'),
      name: fields.get('name'),
      price: units(fields.get('price')),
      ...(address ? { payoutAddress: address } : {}),
    });
    selected.add(product.id);
    form.reset();
    el('seller-dialog').close();
    notice('상품을 등록했어요. 새 상품이 포함된 결제 권한을 승인해 주세요.', 'success');
  }, el('register-error'));
};

try {
  await refresh();
  notice('시연용 결제 환경이 준비됐어요.');
  setInterval(tick, 1000);
} catch {
  el('network').textContent = '연결 실패';
  notice('결제 서버에 연결할 수 없어요. 서버를 실행한 뒤 페이지를 새로고침해 주세요.', 'error');
}
