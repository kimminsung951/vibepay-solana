import { paidRoute, devnetPayments } from '@vibepay/merchant';
import type { Payments } from '@vibepay/merchant';
declare const payments: Payments;
const route: (req: Request) => Promise<Response> = paidRoute({
  url: 'https://example.org/item', seller: 'public-key', amount: 1, payments,
  read: ({ transaction }) => ({ transaction }),
});
void route;
void devnetPayments;
