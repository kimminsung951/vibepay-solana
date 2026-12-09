import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdtempSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function openLedger(initialProducts, now) {
  const directory = mkdtempSync(join(tmpdir(), 'vibepay-ledger-'));
  const file = join(directory, 'journal.json');
  let data = { current: null, policies: {}, products: initialProducts, orders: {} };

  function commit(next) {
    const staging = join(directory, 'journal.next');
    const fd = openSync(staging, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(next));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staging, file);
    data = next;
  }
  commit(data);

  function edit(update) {
    const next = structuredClone(data);
    const result = update(next);
    commit(next);
    return result;
  }

  function policyStatus(policy) {
    if (!policy) return null;
    const { id, total, perCall, spent, reserved, expiresAt, revokedAt, products } = policy;
    return {
      id, total, perCall, spent, reserved, expiresAt, revokedAt, products: [...products],
      remaining: total - spent - reserved,
      active: revokedAt === null && now() < expiresAt,
    };
  }

  function approve({ total, perCall, products, ttl }) {
    return edit((next) => {
      const id = randomUUID();
      const expiresAt = now() + ttl * 1000;
      if (next.current && next.policies[next.current].revokedAt === null) {
        next.policies[next.current].revokedAt = now();
      }
      next.policies[id] = { id, total, perCall, spent: 0, reserved: 0, products, expiresAt, revokedAt: null };
      next.current = id;
      return policyStatus(next.policies[id]);
    });
  }

  function revoke() {
    return edit((next) => {
      const policy = next.policies[next.current];
      if (policy?.revokedAt === null) policy.revokedAt = now();
      return policyStatus(policy);
    });
  }

  function reserve(id, product) {
    return edit((next) => {
      const policy = next.policies[next.current];
      const view = policyStatus(policy);
      const order = {
        id, productId: product.id, policyId: policy?.id ?? null, address: product.address, sellerId: product.sellerId,
        name: product.name, seller: product.seller, amount: product.price,
        status: 'pending', phase: 'reserved', transaction: null, reason: null,
        createdAt: now(), updatedAt: now(),
      };
      if (!view?.active) order.reason = '승인된 활성 예산이 없습니다.';
      else if (!view.products.includes(product.id)) order.reason = '이 상품은 승인 범위에 없습니다.';
      else if (order.amount > view.perCall) order.reason = '건당 결제 한도를 초과했습니다.';
      else if (order.amount > view.remaining) order.reason = '남은 승인 예산을 초과했습니다.';
      if (order.reason) {
        order.status = 'denied';
        order.phase = 'denied';
      } else {
        policy.reserved += order.amount;
      }
      next.orders[id] = order;
      return order;
    });
  }

  function canSubmit(id) {
    const order = getOrder(id);
    if (order?.status !== 'pending') return false;
    if (order.phase === 'submitted') return true;
    const policy = data.policies[order.policyId];
    return data.current === order.policyId && policyStatus(policy)?.active;
  }

  function submitted(id) {
    return edit((next) => {
      next.orders[id].phase = 'submitted';
      next.orders[id].updatedAt = now();
    });
  }

  function note(id, fields) {
    return edit((next) => Object.assign(next.orders[id], fields, { updatedAt: now() }));
  }

  function finish(id, status, fields) {
    return edit((next) => {
      const order = next.orders[id];
      if (order.status !== 'pending') return order;
      const policy = next.policies[order.policyId];
      policy.reserved -= order.amount;
      if (status === 'paid') policy.spent += order.amount;
      return Object.assign(order, fields, { status, phase: status, updatedAt: now() });
    });
  }

  function getOrder(id) {
    return Object.hasOwn(data.orders, id) ? data.orders[id] : null;
  }

  function addProduct(product) {
    return edit((next) => {
      next.products.push(product);
      return product;
    });
  }

  return {
    approve, revoke, reserve, canSubmit, submitted, note, finish, getOrder, addProduct,
    view: () => ({
      policy: policyStatus(data.policies[data.current]),
      products: data.products,
      orders: Object.values(data.orders).reverse(),
    }),
  };
}
