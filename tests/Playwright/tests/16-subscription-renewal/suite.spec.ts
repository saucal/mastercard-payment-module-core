import { test, expect } from '../../fixtures/test';
import { switchCheckoutMode, configureGateway, verifyOrderViaAPI, getOrderMeta, getLogEntryCount, getLogs } from '../../helpers/wc-api';
import { waitForUnblock } from '../../helpers/block-ui';
import { addToCartAndCheckout } from '../../helpers/cart';
import {
  fillBilling,
  selectPaymentMethod,
  clickPlaceOrder,
  extractOrderTotal,
  extractSessionId,
} from '../../helpers/checkout';
import { fillHostedSessionCC } from '../../helpers/hosted-session';
import { collectOrderReceivedData, type CheckoutContext } from '../../helpers/flows';
import { handle3DSChallenge } from '../../helpers/three-ds';
import { adminLogin, registerUser } from '../../helpers/wp-login';
import { triggerSubscriptionRenewal, extractRenewalOrderNumber, navigateToOrder } from '../../helpers/admin-orders';
import {
  assertOrderStatus,
  assertPaymentMethodMeta,
  assertCapturedNote,
  assertAuthorizedNote,
  verifySessionPost,
  verifySessionGet,
  verifyAuthorizeCaptureLog,
  verifyAgreement,
  verifyOrderEmails,
  verifyAdminEmail,
  assertOrderReceived,
  verifySubscription,
} from '../../helpers/assertions';
import {
  assertSubscriptionProduct,
  checkoutSubscription,
  assertSubscriptionRenews,
  expectedPaymentFrequency,
} from '../../helpers/subscriptions';
import config from '../../plugin-config';
import { cards } from '../../fixtures/cards';
import { billing, uniqueEmail } from '../../fixtures/billing';
import { logOrderContext } from '../../helpers/debug';

/**
 * Covers includes/GatewayAddons/Subscriptions.php.
 *
 * A subscription is a stored-credential flow. The first payment is
 * cardholder-initiated: the payer is present, authenticates, and the card is
 * stored while a RECURRING agreement is opened. Every automatic renewal is
 * merchant-initiated: the stored card is charged under that agreement with no
 * payer, no session and no 3DS.
 *
 * Renewals are driven through the subscription's admin "Process renewal"
 * action, which fires the same `woocommerce_scheduled_subscription_payment_<gateway>`
 * hook as the scheduler.
 */

/** The gateway config every checkout here shares; the cases vary card and checkout mode. */
const SETTINGS = {
  _3d_secure: 'yes',
  saved_cards: 'yes',
  transaction_mode: 'PURCHASE',
  checkout_mode: 'hosted_session',
  // Pinned off: site-global, and an unanswered DCC offer blocks place-order
  // (see suite 01). visaChallenge and visaFrictionless both draw one.
  currency_conversion: 'no',
} as const;

test.describe.serial('Subscription Renewal', () => {
  /** Each checkout's context, for the renewal case that follows it. */
  let mc060: CheckoutContext | undefined;
  let mc061: CheckoutContext | undefined;

  test.beforeAll(async () => {
    await assertSubscriptionProduct(config.products.subscription);
  });

  // === MC-060: Subscription with challenge (classic) ===

  test('MC-060 - Subscription with challenge (classic)', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...SETTINGS });

    ({ ctx: mc060 } = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: cards.visaChallenge, threeDS: 'always',
    }));
  });

  test('MC-060 - Renewal', async ({ adminPage }) => {
    expect(mc060, 'MC-060 must have run first').toBeTruthy();
    await assertSubscriptionRenews(adminPage, config, mc060!);
  });

  // === MC-061: Subscription frictionless (classic) ===

  test('MC-061 - Subscription frictionless (classic)', async ({ page, adminPage, emailPage }) => {
    // Authenticated without an ACS prompt; the AUTHENTICATE_PAYER that opens
    // the agreement still runs, and checkoutSubscription asserts it.
    ({ ctx: mc061 } = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: cards.visaFrictionless, threeDS: 'never',
    }));
  });

  test('MC-061 - Renewal', async ({ adminPage }) => {
    expect(mc061, 'MC-061 must have run first').toBeTruthy();
    await assertSubscriptionRenews(adminPage, config, mc061!);
  });

  // === MC-062 / MC-063: the same checkouts through the block checkout ===

  test('MC-062 - Subscription with challenge (blocks)', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('blocks');
    // Settings again rather than trusting MC-060's: a retry or --grep can start
    // here, after another suite left 3DS off.
    await configureGateway(config, { ...SETTINGS });
    await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: cards.visaChallenge, threeDS: 'always',
    });
  });

  test('MC-063 - Subscription frictionless (blocks)', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('blocks');
    await configureGateway(config, { ...SETTINGS });
    await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: cards.visaFrictionless, threeDS: 'never',
    });
  });

  // === MC-066: Hosted checkout is not offered for subscriptions ===

  test('MC-066 - Hosted checkout does not offer the gateway for subscriptions', async ({ page }) => {
    // Renewals charge a stored card, and hosted checkout cannot store one for
    // merchant-initiated use, so the gateway must not claim 'subscriptions'
    // there and WooCommerce Subscriptions hides it for the cart.
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...SETTINGS, checkout_mode: 'hosted_checkout', hosted_checkout_mode: 'embedded' });
    try {
      await addToCartAndCheckout(page, config.products.subscription);
      await fillBilling(page, billing);
      await expect(
        page.locator(`li.payment_method_${config.paymentMethodSlug}`),
        'gateway must not be offered for a subscription in hosted-checkout mode',
      ).toHaveCount(0);
    } finally {
      // checkout_mode is site-global; leaving hosted checkout on breaks every
      // later suite.
      await configureGateway(config, { ...SETTINGS });
    }
  });
});

// ============================================================================
// MC-060 variant: 3DS Inactive (moved from suite 07-hosted-session-3ds-inactive)
// ----------------------------------------------------------------------------
// The subscription addon's gateway-support filter currently rejects the gateway
// when _3d_secure: 'no'. Skipped pending addon-side investigation; sources
// preserved verbatim from the original suite-07 port for future reactivation.
// ============================================================================

// TODO: before unskipping, turn each `if (log) { verify… }` below into
// `expect(log).toBeTruthy()` + verify: a missing log now passes silently.
test.describe.skip('Subscription Order - Challenge with 3DS Inactive (from suite 07)', () => {
  test.beforeAll(async () => {
    await switchCheckoutMode('classic');
    await configureGateway(config, {
      _3d_secure: 'no',
      saved_cards: 'yes',
      transaction_mode: 'PURCHASE',
      checkout_mode: 'hosted_session',
    });
  });

  let orderNumber: string;
  let subscriptionId: string;
  let mc060Total: string;
  let mc060Session: string;
  let mc060PayDate: string;

  test('MC-060 - Subscription order with Challenge', async ({ page }) => {
    await addToCartAndCheckout(page, config.products.subscription);
    await fillBilling(page, billing);
    mc060Total = await extractOrderTotal(page);
    await selectPaymentMethod(page, config);
    mc060Session = await extractSessionId(page);
    await fillHostedSessionCC(page, cards.visaChallenge, config);

    await clickPlaceOrder(page);
    await handle3DSChallenge(page);
    const result = await collectOrderReceivedData(page);
    await assertOrderReceived(page, { displayName: config.displayName, expectedTotal: mc060Total }, result);
    orderNumber = result.orderNumber;
    mc060PayDate = new Date().toISOString().slice(0, 19);
    expect(orderNumber).toBeTruthy();
    expect(result.subscriptionId).toBeTruthy();
    subscriptionId = result.subscriptionId!;
  });

  test('MC-060 - Subscription Admin', async ({ page, emailPage }) => {
    expect(orderNumber).toBeTruthy();
    const { order, transactionId } = await verifyOrderViaAPI(orderNumber, config);
    await logOrderContext(test.info().title, { orderNumber: orderNumber, transactionId });
    expect(order.payment_method).toBe(config.paymentMethodSlug);
    expect(order.payment_method_title).toBe(config.displayName);
    expect(transactionId).toBeTruthy();

    const allLogs = await getLogs(mc060PayDate, '');
    const sessionPostLogs = await getLogs(mc060PayDate, '/session');
    const sessionGetLogs = await getLogs(mc060PayDate, `/session/${mc060Session}`);

    const sessionPostLog = sessionPostLogs.logs[0]?.content[0];
    if (sessionPostLog) {
      verifySessionPost(sessionPostLog, {
        session: mc060Session,
        total: mc060Total,
        currency: 'USD',
        transactionId: transactionId!,
        orderNumber,
        apiOperation: 'CREATE_SESSION',
      });
    }

    const sessionGetLog = sessionGetLogs.logs[0]?.content[0];
    if (sessionGetLog) {
      verifySessionGet(sessionGetLog, { session: mc060Session, card: cards.visaChallenge });
    }

    const allContent = allLogs.logs[0]?.content ?? [];
    const initiateLog = allContent.find((e: any) => e.request?.body?.apiOperation === 'INITIATE_AUTHENTICATION');
    const payerLog = allContent.find((e: any) => e.request?.body?.apiOperation === 'AUTHENTICATE_PAYER');
    expect(initiateLog).toBeUndefined();
    expect(payerLog).toBeUndefined();

    const captureLog = allContent.find((e: any) => e.request?.body?.apiOperation === 'PAY');
    if (captureLog) {
      verifyAuthorizeCaptureLog(captureLog, {
        apiOperation: 'PAY',
        session: mc060Session,
        total: mc060Total,
        currency: 'USD',
        transactionId: transactionId!,
        orderNumber,
        card: cards.visaChallenge,
      });
    }

    const agreementLog = allContent.find(
      (e: any) => e.request?.body?.agreement !== undefined || e.response?.body?.agreement !== undefined,
    );
    if (agreementLog && subscriptionId) {
      verifyAgreement(agreementLog, {
        subscriptionId,
        frequency: await expectedPaymentFrequency(subscriptionId),
        payDate: mc060PayDate,
        slug: config.paymentMethodSlug,
      });
    }

    await verifyOrderEmails(orderNumber, { paymentMethodTitle: config.displayName, page: emailPage });

    await adminLogin(page);
    await navigateToOrder(page, orderNumber);
    await assertOrderStatus(page, 'Processing');
    await assertPaymentMethodMeta(page, config, transactionId!);
    await assertCapturedNote(page, config, transactionId!);

    expect(subscriptionId).toBeTruthy();
    await verifySubscription(page, subscriptionId, {
      expectedStatus: 'Active',
      displayName: config.displayName,
    });
  });

  test('MC-060 - Subscription Renewal', async ({ page }) => {
    expect(subscriptionId).toBeTruthy();

    await adminLogin(page);
    await triggerSubscriptionRenewal(page, subscriptionId);

    const renewalOrderNumber = await extractRenewalOrderNumber(page);
    expect(renewalOrderNumber).toBeTruthy();

    const { order, transactionId } = await verifyOrderViaAPI(renewalOrderNumber, config);
    await logOrderContext(test.info().title, { orderNumber: renewalOrderNumber, transactionId });
    expect(order.payment_method).toBe(config.paymentMethodSlug);
    expect(transactionId).toBeTruthy();
  });
});

// ============================================================================
// MC-060 variant: Save CC Deactivated (moved from suite 11-save-cc-deactivated)
// ----------------------------------------------------------------------------
// Subscriptions need a saved card to renew; with saved_cards: 'no' the addon's
// gateway-support filter rejects the gateway. Skipped pending addon-side
// investigation; sources preserved verbatim from the original suite-11 port.
// ============================================================================

// TODO: before unskipping, turn each `if (log) { verify… }` below into
// `expect(log).toBeTruthy()` + verify: a missing log now passes silently.
test.describe.skip('Subscription Order - Challenge with Save CC Deactivated (from suite 11)', () => {
  test.beforeAll(async () => {
    await switchCheckoutMode('classic');
    await configureGateway(config, {
      _3d_secure: 'yes',
      saved_cards: 'no',
      transaction_mode: 'PURCHASE',
      checkout_mode: 'hosted_session',
    });
  });

  let mc060OrderNumber: string;
  let mc060SubscriptionId: string;
  let mc060PayDate: string;
  let mc060Session: string;
  let mc060Total: string;

  test('MC-060 - Subscription with challenge', async ({ page }) => {
    await addToCartAndCheckout(page, config.products.subscription);
    await fillBilling(page, billing);
    mc060Total = await extractOrderTotal(page);
    await selectPaymentMethod(page, config);
    await fillHostedSessionCC(page, cards.visaChallenge, config);

    // Save card checkbox must NOT be visible (saved_cards: 'no')
    await expect(
      page.locator(`label[for="wc-${config.paymentMethodSlug}-new-payment-method"]`),
    ).not.toBeVisible();

    mc060PayDate = new Date().toISOString().slice(0, 19);
    await clickPlaceOrder(page);
    await handle3DSChallenge(page);
    const result = await collectOrderReceivedData(page);
    await assertOrderReceived(page, { displayName: config.displayName, expectedTotal: mc060Total }, result);
    mc060OrderNumber = result.orderNumber;
    expect(mc060OrderNumber).toBeTruthy();
    expect(result.subscriptionId).toBeTruthy();
    mc060SubscriptionId = result.subscriptionId!;
  });

  test('MC-060 - Subscription Admin', async ({ page, emailPage }) => {
    expect(mc060OrderNumber).toBeTruthy();
    const { order, transactionId } = await verifyOrderViaAPI(mc060OrderNumber, config);
    await logOrderContext(test.info().title, { orderNumber: mc060OrderNumber, transactionId });
    expect(order.payment_method).toBe(config.paymentMethodSlug);
    expect(order.payment_method_title).toBe(config.displayName);
    expect(transactionId).toBeTruthy();

    mc060Session = getOrderMeta(order, config.sessionIdMetaKey) || '';

    const sessionGetLogs = await getLogs(mc060PayDate, `/session/${mc060Session}`);
    const allLogs = await getLogs(mc060PayDate, '');

    if (sessionGetLogs.logs[0]?.content?.length) {
      const sessionGetLog = sessionGetLogs.logs[0].content[0];
      verifySessionGet(sessionGetLog, { session: mc060Session, card: cards.visaChallenge });
    }

    if (allLogs.logs[0]?.content?.length) {
      const agreementLog = allLogs.logs[0].content.find(
        (l: any) => l.request?.body?.agreement,
      );
      if (agreementLog) {
        verifyAgreement(agreementLog, {
          subscriptionId: mc060SubscriptionId,
          frequency: await expectedPaymentFrequency(mc060SubscriptionId),
          payDate: mc060PayDate,
          slug: config.paymentMethodSlug,
        });
      }
    }

    await verifyOrderEmails(mc060OrderNumber, { paymentMethodTitle: config.displayName, page: emailPage });

    await adminLogin(page);
    await navigateToOrder(page, mc060OrderNumber);
    await assertOrderStatus(page, 'Processing');
    await assertPaymentMethodMeta(page, config, transactionId!);
    await assertCapturedNote(page, config, transactionId!);

    expect(mc060SubscriptionId).toBeTruthy();
    await verifySubscription(page, mc060SubscriptionId, {
      expectedStatus: 'Active',
      displayName: config.displayName,
    });
  });

  test('MC-060 - Subscription Renewal', async ({ page }) => {
    expect(mc060SubscriptionId).toBeTruthy();

    await adminLogin(page);

    const hposUrl = `/wp-admin/admin.php?page=wc-orders--shop_subscription&action=edit&id=${mc060SubscriptionId}`;
    const classicUrl = `/wp-admin/post.php?post=${mc060SubscriptionId}&action=edit`;

    const hposMenuLink = page.locator('a[href*="wc-orders--shop_subscription"]');
    const hposEnabled = await hposMenuLink.isVisible({ timeout: 3000 }).catch(() => false);

    if (hposEnabled) {
      await page.goto(hposUrl);
    } else {
      await page.goto(classicUrl);
    }

    await page.waitForLoadState('load');

    const actionSelect = page.locator('#order_action, select[name="wc_order_action"]');
    await actionSelect.selectOption('wcs_process_renewal');

    const updateBtn = page.locator('#post-preview, button[name="save"], input[name="save"], button.components-button.is-primary').first();
    const classicUpdateBtn = page.locator('#publish');
    const wooUpdateBtn = page.locator('button.save_order, button[name="save_order"]');

    if (await classicUpdateBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await classicUpdateBtn.click();
    } else if (await wooUpdateBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await wooUpdateBtn.click();
    } else {
      await updateBtn.click();
    }

    await waitForUnblock(page);
    await page.waitForLoadState('load');

    await expect(page.locator('h1, .woocommerce-page-title, #title')).toBeVisible();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Moved from suite 14 (authorize-capture-void): MC-061 — subscription order
// charged with the gateway in transaction_mode=AUTHORIZE, then renewed.
// Source suite 14 (canonical port commit pending): subscription products need
// a registered customer + their own iframe-mount sequence; running it inside
// suite 14's serial flow after MC-022 didn't reliably mount the hosted-session
// iframe. Belongs in subscription suite 16 once 16 is canonically ported.
// Wrapped in describe.skip per the "subscription tests move, don't delete"
// rule; activate when suite 16 is ported.
// ─────────────────────────────────────────────────────────────────────────────

test.describe.skip('Subscription Order with Authorize Mode (from suite 14)', () => {
  test('MC-061 - Subscription frictionless', async ({ page, emailPage }) => {
    await switchCheckoutMode('classic');
    await configureGateway(config, {
      _3d_secure: 'yes',
      transaction_mode: 'AUTHORIZE',
      checkout_mode: 'hosted_session',
    });

    const subscriptionEmail = uniqueEmail();
    await registerUser(page, subscriptionEmail, billing.password);

    const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
    const payDate = await addToCartAndCheckout(page, config.products.subscription);

    await fillBilling(page, billing);
    await selectPaymentMethod(page, config);
    await fillHostedSessionCC(page, cards.mastercard, config);
    const session = await extractSessionId(page);

    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });
    const result = await collectOrderReceivedData(page);
    await assertOrderReceived(page, { displayName: config.displayName }, result);
    const orderNumber = result.orderNumber;
    expect(orderNumber).toBeTruthy();
    expect(result.subscriptionId, 'subscription id should be on the order-received page').toBeTruthy();
    const subscriptionId = result.subscriptionId!;

    const { order, transactionId } = await verifyOrderViaAPI(orderNumber, config);
    await logOrderContext(test.info().title, { orderNumber: orderNumber, transactionId, session, payDate, logOffset });
    expect(order.payment_method).toBe(config.paymentMethodSlug);
    expect(transactionId).toBeTruthy();
    const orderSession = getOrderMeta(order, config.sessionIdMetaKey) || session;

    const sessionGetLogs = await getLogs(payDate, `/session/${session}`, logOffset);
    expect(sessionGetLogs.logs[0]?.content.length, 'session GET logs should not be empty').toBeGreaterThan(0);
    const sessionPut = sessionGetLogs.logs[0].content.find(
      (l: any) => l.request?.type === 'PUT'
        && l.response?.body?.session?.updateStatus === 'SUCCESS'
    );
    expect(sessionPut, 'UPDATE_SESSION PUT log entry not found').toBeTruthy();
    verifySessionGet(sessionPut!, { session: orderSession, card: cards.mastercard });

    const allLogs = await getLogs(payDate, '', logOffset);
    const agreementLog = allLogs.logs[0]?.content.find(
      (l: any) => l.request?.body?.agreement
    );
    expect(agreementLog, 'agreement log not found').toBeTruthy();
    verifyAgreement(agreementLog!, {
      subscriptionId, frequency: await expectedPaymentFrequency(subscriptionId), payDate,
      slug: config.paymentMethodSlug,
    });

    await verifyAdminEmail(orderNumber, { paymentMethodTitle: config.displayName, page: emailPage });

    await adminLogin(page);
    await navigateToOrder(page, orderNumber);
    await assertOrderStatus(page, 'On hold');
    await assertAuthorizedNote(page, config, transactionId!);

    await verifySubscription(page, subscriptionId, {
      expectedStatus: 'Active', displayName: config.displayName,
    });

    await triggerSubscriptionRenewal(page, subscriptionId);
    const renewalOrderNumber = await extractRenewalOrderNumber(page);
    expect(renewalOrderNumber).toBeTruthy();

    const { order: renewalOrder, transactionId: renewalTxn } = await verifyOrderViaAPI(renewalOrderNumber, config);
    await logOrderContext(test.info().title, { orderNumber: renewalOrderNumber, transactionId: renewalTxn, session, payDate, logOffset });
    expect(renewalOrder.payment_method).toBe(config.paymentMethodSlug);
    expect(renewalTxn).toBeTruthy();
  });
});
