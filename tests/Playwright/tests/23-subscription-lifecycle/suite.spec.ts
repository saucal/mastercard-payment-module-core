import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures/test';
import {
  switchCheckoutMode,
  configureGateway,
  getLogs,
  getLogEntryCount,
  getOrder,
  getOrderMeta,
  getSubscription,
  updateOrderMeta,
  type LogEntry,
} from '../../helpers/wc-api';
import { frontendLogin } from '../../helpers/wp-login';
import { checkoutHostedSession, type CheckoutContext } from '../../helpers/flows';
import { navigateToOrder, refundPayment } from '../../helpers/admin-orders';
import { assertOrderStatus, assertOrderNoteContains, verifyRefundLog } from '../../helpers/assertions';
import { selectPaymentMethod } from '../../helpers/checkout';
import { fillHostedSessionCC } from '../../helpers/hosted-session';
import { handle3DSChallenge } from '../../helpers/three-ds';
import {
  assertSubscriptionProduct,
  checkoutSubscription,
  assertSubscriptionRenews,
  renewSubscription,
  renewalAgreementId,
  type SubscriptionCheckout,
} from '../../helpers/subscriptions';
import config from '../../plugin-config';
import { cards } from '../../fixtures/cards';

/**
 * Covers what happens to a subscription after it is bought: refunds against its
 * orders, a renewal the gateway declines, the customer paying that renewal, the
 * automatic renewal after that, and the customer cancelling. From the beta3
 * manual pass (TS-044..047, TS-G042, TS-G044, TS-G043) and ClickUp 1dfmcez8jke.
 *
 * One subscription runs through every case, in order, so the suite is serial.
 *
 * The test gateway decides by card and expiry, and a card that declines also
 * fails the VERIFY that stores it, so no stored card declines only later. To
 * make a renewal fail, the subscription's stored token is swapped for one the
 * gateway refuses, as PO-006 does for a pre-order.
 */

const CARD = cards.mastercard;
/** The card the customer pays the failed renewal with: a different one, so the token change is visible. */
const RECOVERY_CARD = cards.mastercard2;
const BAD_TOKEN = '9999999999999999';

const SETTINGS = {
  _3d_secure: 'yes',
  saved_cards: 'yes',
  transaction_mode: 'PURCHASE',
  checkout_mode: 'hosted_session',
  // Pinned off: site-global, and an unanswered DCC offer blocks place-order (see suite 01).
  currency_conversion: 'no',
} as const;

/** Refund through the admin order screen and return the REFUND the gateway logged. */
async function refund(adminPage: Page, orderNumber: string, amount: string): Promise<LogEntry> {
  const payDate = new Date().toISOString().slice(0, 19);
  const logOffset = await getLogEntryCount(payDate);
  const gatewayOrderId = getOrderMeta(await getOrder(orderNumber), config.transactionIdMetaKey);
  expect(gatewayOrderId, `order ${orderNumber} has no gateway order id`).toBeTruthy();

  await navigateToOrder(adminPage, orderNumber);
  await refundPayment(adminPage, amount);

  // refundPayment returns once a "Refund of" note shows, and on a second refund
  // the first one's note already does — so wait for this REFUND's response.
  let log: LogEntry | undefined;
  await expect.poll(async () => {
    const logs: LogEntry[] = (await getLogs(payDate, '/transaction', logOffset)).logs[0]?.content ?? [];
    log = logs.find((l) => l.request?.body?.apiOperation === 'REFUND'
      && l.request?.url?.includes(gatewayOrderId!) && l.response?.body?.result);
    return Boolean(log);
  }, { message: `REFUND for order ${orderNumber} not answered`, timeout: 30_000 }).toBe(true);
  return log!;
}

async function expectSubscriptionStatus(subscriptionId: string, status: string, why: string): Promise<any> {
  const subscription = await getSubscription(subscriptionId);
  expect(subscription.status, why).toBe(status);
  return subscription;
}

test.describe.serial('Subscription Lifecycle', () => {
  let baseline: SubscriptionCheckout | undefined;
  let failedRenewal: string | undefined;
  /** The customer's payment of it, which the next renewal follows. */
  let recovery: CheckoutContext | undefined;

  test.beforeAll(async () => {
    await assertSubscriptionProduct(config.products.subscription);
  });

  test('MC-080 - Subscription frictionless', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...SETTINGS });

    baseline = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: CARD, threeDS: 'never',
    });
  });

  // === TS-045 / TS-047: partial refunds of the parent order ===

  test('MC-081 - Two partial refunds of the parent order', async ({ adminPage }) => {
    expect(baseline, 'MC-080 must have run first').toBeTruthy();
    const { ctx } = baseline!;

    verifyRefundLog(await refund(adminPage, ctx.orderNumber, '5.00'),
      { total: '5.00', currency: 'USD', isPartial: true, partialAmount: '5.00' });
    // The second is its own REFUND, and the gateway order now holds both.
    verifyRefundLog(await refund(adminPage, ctx.orderNumber, '7.50'),
      { total: '7.50', currency: 'USD', isPartial: true, partialAmount: '7.50', totalRefunded: '12.50' });

    await navigateToOrder(adminPage, ctx.orderNumber);
    await assertOrderStatus(adminPage, 'Processing');
    await expectSubscriptionStatus(ctx.subscriptionId!, 'active', 'a partial refund must not touch the subscription');
  });

  // === TS-046: refund of a renewal order ===

  test('MC-082 - Full refund of a renewal order', async ({ adminPage }) => {
    expect(baseline, 'MC-080 must have run first').toBeTruthy();
    const { ctx } = baseline!;

    const renewalNumber = await assertSubscriptionRenews(adminPage, config, ctx);
    const total = String((await getOrder(renewalNumber)).total);

    verifyRefundLog(await refund(adminPage, renewalNumber, total),
      { total, currency: 'USD', isPartial: false });

    await navigateToOrder(adminPage, renewalNumber);
    await assertOrderStatus(adminPage, 'Refunded');
    await expectSubscriptionStatus(ctx.subscriptionId!, 'active', 'refunding a renewal must not cancel the subscription');
  });

  // === Issue 2 regression: a declined card at payment-method change ===

  test('MC-083 - A declined card at payment-method change leaves the subscription alone', async ({ page }) => {
    expect(baseline, 'MC-080 must have run first').toBeTruthy();
    const { ctx, email, password } = baseline!;
    const tokenBefore = getOrderMeta(await getSubscription(ctx.subscriptionId!), config.paymentTokenMetaKey);

    await frontendLogin(page, email, password);
    await page.goto(`/my-account/view-subscription/${ctx.subscriptionId}/`);
    await page.locator('a.change_payment_method').first().click();
    await page.waitForLoadState('load');

    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.declined, config);
    await page.locator('#place_order').click();
    await handle3DSChallenge(page, { urlPattern: /view-subscription|my-account/ }).catch(() => {});
    await expect(page.locator('.woocommerce-error, .woocommerce-NoticeGroup-checkout, .wc-block-components-notice-banner.is-error').first(),
      'the decline is shown to the customer').toBeVisible({ timeout: 60000 });

    // It used to call update_status('failed') on the subscription, which Subscriptions maps to Pending.
    const subscription = await expectSubscriptionStatus(ctx.subscriptionId!, 'active',
      'a declined change must not move the subscription');
    expect(getOrderMeta(subscription, config.paymentTokenMetaKey), 'the old card is still the one renewed')
      .toBe(tokenBefore);
  });

  // === TS-G042: a declined renewal puts the subscription On hold ===

  test('MC-084 - A declined renewal puts the subscription on hold', async ({ adminPage }) => {
    expect(baseline, 'MC-080 must have run first').toBeTruthy();
    const { ctx } = baseline!;

    await updateOrderMeta(ctx.subscriptionId!, config.paymentTokenMetaKey, BAD_TOKEN, 'subscriptions');
    failedRenewal = await renewSubscription(adminPage, ctx.subscriptionId!);

    await navigateToOrder(adminPage, failedRenewal);
    await assertOrderStatus(adminPage, 'Failed');
    await assertOrderNoteContains(adminPage, 'Error processing scheduled_subscription_payment');
    expect((await getOrder(failedRenewal)).date_paid, 'a declined renewal is not paid').toBeFalsy();
    await expectSubscriptionStatus(ctx.subscriptionId!, 'on-hold', 'a failed renewal puts the subscription on hold');
  });

  // === TS-G044: the customer pays the failed renewal with a new card ===

  test('MC-085 - The customer pays the failed renewal and the subscription reactivates', async ({ page, adminPage }) => {
    test.skip(!failedRenewal, 'MC-084 did not produce a failed renewal.');
    const { ctx, email, password } = baseline!;

    const failed = await getOrder(failedRenewal!);
    expect(failed.payment_url, 'a failed renewal can be paid by the customer').toBeTruthy();

    // A declined first try must not spoil the second: both establish the same agreement.
    const declineDate = new Date().toISOString().slice(0, 19);
    const declineOffset = await getLogEntryCount(declineDate);
    await frontendLogin(page, email, password);
    await page.goto(failed.payment_url);
    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.declined, config);
    await page.locator('#place_order').click();
    await handle3DSChallenge(page, { urlPattern: /order-pay/ }).catch(() => {});
    await expect(page.locator('.woocommerce-error, .wc-block-components-notice-banner.is-error').first(),
      'the decline is shown to the customer').toBeVisible({ timeout: 60000 });
    const agreementId = renewalAgreementId(config.paymentMethodSlug, ctx.subscriptionId!, failedRenewal!);
    const declineLogs: LogEntry[] = (await getLogs(declineDate, '', declineOffset)).logs[0]?.content ?? [];
    expect(declineLogs.some((l) => l.request?.body?.apiOperation === 'PAY'
      && l.request.body.agreement?.id === agreementId
      && l.response?.body?.result === 'FAILURE'), 'the first try reached the gateway and was declined').toBe(true);

    const paid = await checkoutHostedSession(page, config, {
      payForOrder: { url: failed.payment_url },
      card: RECOVERY_CARD,
      useNewToken: true,
      threeDS: 'maybe',
    });
    expect(paid.orderNumber).toBe(failedRenewal);

    const logs: LogEntry[] = (await getLogs(paid.payDate, '', paid.logOffset)).logs[0]?.content ?? [];
    const pay = logs.find((l) => l.request?.body?.apiOperation === 'PAY' && l.response?.body?.result === 'SUCCESS');
    expect(pay, 'the renewal is charged now').toBeTruthy();
    expect(pay!.request.body.transaction?.source, 'paid by the customer').toBe('INTERNET');
    expect(pay!.request.body.agreement?.id, 'under the same agreement as the declined try').toBe(agreementId);

    await navigateToOrder(adminPage, failedRenewal!);
    await assertOrderStatus(adminPage, 'Processing');
    const subscription = await expectSubscriptionStatus(ctx.subscriptionId!, 'active', 'paying the renewal reactivates it');
    expect(getOrderMeta(subscription, config.paymentTokenMetaKey), 'the subscription renews with the card that paid')
      .not.toBe(BAD_TOKEN);
    recovery = paid;
  });

  // === The renewal after it charges the new card ===

  test('MC-088 - The next automatic renewal charges the card that paid the failed one', async ({ adminPage }) => {
    /**
     * The gateway only charges, merchant-initiated, the card of the agreement's
     * last cardholder-initiated payment. Paying the failed renewal used to move
     * the subscription to the new card but leave it on the old card's agreement,
     * so this renewal was rejected and the subscription went back on hold
     * (ClickUp 1dfmcez8jke).
     */
    test.skip(!recovery, 'MC-085 did not pay the failed renewal.');
    const { ctx } = baseline!;

    const payDate = new Date().toISOString().slice(0, 19);
    const logOffset = await getLogEntryCount(payDate);
    await assertSubscriptionRenews(adminPage, config, ctx, {
      id: renewalAgreementId(config.paymentMethodSlug, ctx.subscriptionId!, failedRenewal!),
      referenceOrderId: recovery!.transactionId,
    });
    const logs: LogEntry[] = (await getLogs(payDate, '', logOffset)).logs[0]?.content ?? [];
    const pay = logs.find((l) => l.request?.body?.apiOperation === 'PAY'
      && l.request?.body?.transaction?.source === 'MERCHANT');
    expect(pay?.response?.body?.sourceOfFunds?.provided?.card?.number, 'the renewal charges the new card')
      .toContain(RECOVERY_CARD.number.slice(-4));
  });

  // === TS-044: the rest of the parent order refunded ===

  test('MC-086 - Refunding the rest of the parent order keeps the subscription', async ({ adminPage }) => {
    expect(baseline, 'MC-080 must have run first').toBeTruthy();
    const { ctx } = baseline!;
    const total = Number(ctx.order.total);
    const rest = (total - 12.5).toFixed(2); // MC-081 refunded 12.50

    verifyRefundLog(await refund(adminPage, ctx.orderNumber, rest),
      { total: rest, currency: 'USD', isPartial: false, totalRefunded: total.toFixed(2) });

    await navigateToOrder(adminPage, ctx.orderNumber);
    await assertOrderStatus(adminPage, 'Refunded');
    await expectSubscriptionStatus(ctx.subscriptionId!, 'active', 'a refunded parent must not cancel the subscription');
  });

  // === TS-G043: the customer cancels from My Account ===

  test('MC-087 - The customer cancels the subscription', async ({ page }) => {
    expect(baseline, 'MC-080 must have run first').toBeTruthy();
    const { ctx, email, password } = baseline!;

    await frontendLogin(page, email, password);
    await page.goto(`/my-account/view-subscription/${ctx.subscriptionId}/`);
    await page.locator('a.button.cancel').first().click();
    await expect(page.locator('.woocommerce-message')).toContainText(/cancelled/i);
    await expect(page.locator('a.button.cancel'), 'nothing left to cancel').toHaveCount(0);

    // Paid-up time remains, so Subscriptions holds it in pending-cancel until then.
    const subscription = await getSubscription(ctx.subscriptionId!);
    expect(subscription.status, 'paid-up time remains, so it waits in pending-cancel').toBe('pending-cancel');
    expect(subscription.next_payment_date_gmt, 'no renewal is scheduled').toBeFalsy();
  });
});
