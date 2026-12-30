import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures/test';
import {
  switchCheckoutMode, configureGateway, getLogs, getLogEntryCount, verifyOrderViaAPI, type LogEntry,
} from '../../helpers/wc-api';
import { checkoutHostedSession, assertOrderComplete } from '../../helpers/flows';
import { assertCaptureLogTrail, assertChargedCard, expectedOrderStatus } from '../../helpers/assertions';
import { addToCartAndCheckout } from '../../helpers/cart';
import { selectPaymentMethod, selectSavedToken, clickPlaceOrder } from '../../helpers/checkout';
import { fillHostedSessionCC, fillHostedSessionCCPartial } from '../../helpers/hosted-session';
import { frontendLogin } from '../../helpers/wp-login';
import config from '../../plugin-config';
import { cards, fourDigits } from '../../fixtures/cards';
import { billing, uniqueEmail } from '../../fixtures/billing';

test.describe.serial('Hosted Session - Capture - Classic', () => {
  const mc005Email = uniqueEmail();
  const mc006Email = uniqueEmail();

  /** The account MC-006 creates and MC-007..MC-010 keep shopping with. */
  const returning = { email: mc006Email, password: billing.password };

  /** MC-006's saved card, still the only card for MC-007 and MC-008. */
  const oneCard = {
    expectedCards: 1,
    cardName: cards.mastercard.name,
    fourDigits: fourDigits(cards.mastercard),
    expiryMonth: cards.mastercard.month,
    expiryYear: cards.mastercard.year,
  };

  /** After MC-009 saves a second card, MC-009 and MC-010 expect both. */
  const twoCards = {
    expectedCards: 2,
    cards: [
      { cardName: cards.mastercard.name, fourDigits: fourDigits(cards.mastercard), expiryMonth: cards.mastercard.month, expiryYear: cards.mastercard.year },
      { cardName: cards.mastercard3.name, fourDigits: fourDigits(cards.mastercard3), expiryMonth: cards.mastercard3.month, expiryYear: cards.mastercard3.year },
    ],
  };

  // Digital product: WooCommerce auto-completes it, so GI expects Completed.
  const downloadStatus = expectedOrderStatus({ product: 'download', transaction: 'capture' });

  // === MC-004: Guest checkout ===

  test('MC-004 - Guest checkout', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('classic');
    await configureGateway(config, {
      _3d_secure: 'yes',
      saved_cards: 'yes',
      transaction_mode: 'PURCHASE',
      checkout_mode: 'hosted_session',
      // Pin DCC off. It is a site-global setting, so leaving it unset means the
      // suite inherits whatever the install has — and with it on, any card MPGS
      // returns an offer for renders Accept/Reject radios that must be answered
      // before place-order will submit. Unanswered, checkout silently never
      // leaves /checkout/ (validate_dcc_data in DynamicCurrencyConversion.php).
      // That made this suite intermittently red depending on which cards drew an
      // offer. DCC has its own coverage in suite 19, including the disabled case.
      currency_conversion: 'no',
    });

    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.mastercard,
      // Guest should NOT see the save-card checkbox.
      expectNoSaveCardCheckbox: true,
    });

    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: true, expectToken: false, expectCardDetailsFetch: true,
    });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
    });
  });

  // === MC-005: New user, NOT saving CC ===

  test('MC-005 - New user not saving CC', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.digital,
      card: cards.mastercard,
      billing: { ...billing, email: mc005Email },
      createAccount: billing.password,
    });

    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: true, expectToken: false, expectCardDetailsFetch: true,
    });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: downloadStatus,
      note: 'captured',
      // Did not save the card, so My Account shows none.
      myAccount: { email: mc005Email, password: billing.password, expectedCards: 0 },
    });
  });

  // === MC-006: New user, saving CC ===

  test('MC-006 - New user saving CC', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.digital,
      card: cards.mastercard,
      billing: { ...billing, email: mc006Email },
      createAccount: billing.password,
      saveCard: true,
    });

    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: true, expectToken: true, expectCardDetailsFetch: true,
    });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: downloadStatus,
      note: 'captured',
      myAccount: { ...returning, ...oneCard },
    });
  });

  // === MC-007: Logged user, pay with saved CC ===
  // AUDIT 2026-04-29 vs GI: JUSTIFIED FIX — saved-token path skips
  // `verifySessionGetCardDetails` (saved-token flow doesn't fetch card
  // details from MPGS — token references the card, no GET /session/{id}
  // for fresh card data).

  test('MC-007 - Logged user pay with saved CC', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      // The card the token stands for — nothing is typed in, but the log
      // assertions still match against it.
      card: cards.mastercard,
      loginAs: returning,
      savedTokenIndex: 1,
    });

    // Saved-token path: no card-details GET, and a session of its own that is not
    // in the DOM, so the composite derives it from the PUT that stores the token.
    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: false, expectToken: false, expectCardDetailsFetch: false,
    });

    // No agreement here, so a saved card is STORED. With one it is TO_BE_STORED (suite 18).
    const logs: LogEntry[] = (await getLogs(ctx.payDate, '', ctx.logOffset)).logs[0]?.content ?? [];
    const pay = logs.find((l) => l.request?.body?.apiOperation === 'PAY'
      && l.request.url?.includes(ctx.transactionId) && l.response?.body?.result === 'SUCCESS');
    expect(pay, 'PAY log not found').toBeTruthy();
    expect(pay!.request.body.agreement).toBeUndefined();
    expect(pay!.request.body.sourceOfFunds?.provided?.card?.storedOnFile).toBe('STORED');

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
      myAccount: { ...returning, ...oneCard },
    });
  });

  // === MC-008: Logged user, pay with new CC (not saving) ===

  test('MC-008 - Logged user pay with new CC', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.mastercard2,
      loginAs: returning,
      useNewToken: true,
    });

    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: true, expectToken: false, expectCardDetailsFetch: true,
    });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
      // Still 1 card — the new one was not saved.
      myAccount: { ...returning, ...oneCard },
    });
  });

  // === MC-009: Logged user, pay with new CC and save it ===

  // AUDIT 2026-04-29 vs GI: JUSTIFIED FIX — challenge card adds
  // `handle3DSChallenge` + `AUTHENTICATION_SUCCESSFUL` log probe (GI's
  // shared-step library handles this conditionally; PW makes it explicit).
  test('MC-009 - Logged user pay with new CC and save it', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.mastercard3,
      loginAs: returning,
      useNewToken: true,
      saveCard: true,
      threeDS: 'always',
    });

    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: true, expectToken: true, expectCardDetailsFetch: true,
    });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
      // 2 cards: MC-006's saved + MC-009's saved.
      myAccount: { ...returning, ...twoCards },
    });
  });

  // === MC-010: Logged user, pay with second saved CC ===

  // AUDIT 2026-04-29 vs GI: JUSTIFIED FIX — saved-token of a challenge card
  // skips `verifySessionGetCardDetails` (saved-token path) and adds
  // conditional 3DS handling (challenge token MAY re-challenge per issuer).
  test('MC-010 - Logged user pay with second saved CC', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.mastercard3,
      loginAs: returning,
      savedTokenIndex: 2,
      // A saved challenge token MAY re-challenge, per issuer.
      threeDS: 'maybe',
    });

    // Saved-token path: no card-details GET, and a session of its own that is not
    // in the DOM, so the composite derives it from the PUT that stores the token.
    await assertCaptureLogTrail({
      ...ctx,
      expectSessionPost: false, expectToken: false, expectCardDetailsFetch: false,
    });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
      myAccount: { ...returning, ...twoCards },
    });
  });

  // === MC-090..092: Changing card after a failed attempt ===

  /** Open the checkout as the returning customer, whose first saved card is MC-006's. */
  async function openCheckout(page: Page): Promise<{ payDate: string; logOffset: number }> {
    await frontendLogin(page, returning.email, returning.password);
    const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
    return { payDate: await addToCartAndCheckout(page, config.products.physical), logOffset };
  }

  /** Place the order without a first name, then put it back. */
  async function failOnFirstName(page: Page): Promise<void> {
    // An earlier error left on the page would pass for this one, and the name be back before the form is sent.
    await page.locator('.woocommerce-error').evaluateAll((errors) => errors.forEach((e) => e.remove()));
    await page.locator('#billing_first_name').fill('');
    await clickPlaceOrder(page);
    await expect(page.locator('.woocommerce-error').first()).toContainText(/First name/i, { timeout: 60000 });
    await page.locator('#billing_first_name').fill(billing.firstName);
  }

  /** Place the order and return the gateway transaction that paid it. */
  async function payAndGetTransaction(page: Page): Promise<string> {
    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });
    const orderNumber = page.url().match(/order-received\/(\d+)/)![1];
    return (await verifyOrderViaAPI(orderNumber, config)).transactionId!;
  }

  test('MC-090 - New card, form error, then a saved card', async ({ page }) => {
    /**
     * The payment session outlives a form error, so it still held the typed
     * card when the customer picked a saved one, and the gateway charges the
     * typed card of a session that holds both (ClickUp 1dfmcez8rzq).
     */
    const window = await openCheckout(page);
    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.mastercard2, config);
    await failOnFirstName(page);

    await selectSavedToken(page, 1);
    const transactionId = await payAndGetTransaction(page);
    await assertChargedCard({ ...window, transactionId, card: cards.mastercard });
  });

  test('MC-091 - Back to the typed card without typing it again', async ({ page }) => {
    const window = await openCheckout(page);
    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.mastercard2, config);
    await failOnFirstName(page);

    await selectSavedToken(page, 1);
    await failOnFirstName(page);

    await selectPaymentMethod(page, config, true);
    const transactionId = await payAndGetTransaction(page);
    await assertChargedCard({ ...window, transactionId, card: cards.mastercard2 });
  });

  test('MC-092 - Abandoned 3DS challenge, then a saved card', async ({ page }) => {
    const window = await openCheckout(page);
    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.mastercard3, config);
    await clickPlaceOrder(page);
    await expect(page, 'the challenge page').toHaveURL(/acs|3ds|threedsecure|prompt/i);

    await page.goto('/checkout/');
    await selectPaymentMethod(page, config, false);
    await selectSavedToken(page, 1);
    // The order still carries the abandoned authentication: the first attempt fails and drops it.
    await clickPlaceOrder(page);
    await expect(page.locator('.woocommerce-error').first()).toContainText(/payment authentication/i, { timeout: 60000 });
    const transactionId = await payAndGetTransaction(page);
    await assertChargedCard({ ...window, transactionId, card: cards.mastercard });
  });

  // === MC-094: A saved card that is not the customer's ===

  test("MC-094 - A saved card that is not the customer's is refused", async ({ page }) => {
    /**
     * The posted id decides which card a subscription or pre-order charges
     * later, so another customer's id would bill their card (ClickUp
     * 1dfmcez8ymx). Edited in the request: the page prepares no payment
     * session for a card the customer does not own.
     */
    const { payDate, logOffset } = await openCheckout(page);
    await selectPaymentMethod(page, config, false);
    await selectSavedToken(page, 1);

    let edited = false;
    await page.route(/wc-ajax=checkout/, async (route) => {
      const body = new URLSearchParams(route.request().postData() ?? '');
      const field = [...body.keys()].find((key) => key.endsWith('-payment-token'));
      if (field) {
        body.set(field, '999999999');
        edited = true;
      }
      await route.continue({ postData: body.toString() });
    });

    await clickPlaceOrder(page);
    await expect(page.locator('.woocommerce-error').first()).toContainText(/saved card is not available/i, { timeout: 60000 });
    expect(edited, 'the checkout request carried the edited card').toBe(true);

    const logs: LogEntry[] = (await getLogs(payDate, '', logOffset)).logs[0]?.content ?? [];
    expect(logs.filter((l) => l.request?.body?.apiOperation === 'PAY'), 'nothing is charged').toHaveLength(0);
  });

  // === MC-095: Two card changes reported at once ===

  test('MC-095 - Two card changes at once do not freeze the card form', async ({ page }) => {
    /**
     * Typing fast starts a check of the card while another one runs, and the
     * gateway script only ever answers the newest (ClickUp 1dfmcez9703).
     * Reporting every change twice makes them overlap each time.
     */
    const pageErrors: string[] = [];
    page.on('pageerror', ({ message }) => {
      // The gateway's own script throws this one, with no effect.
      if (!message.includes('contentWindow')) pageErrors.push(message);
    });
    await page.route(/\/form\/version\/.*\/session\.js/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: `${await response.text()}
          ;(() => {
            const onChange = PaymentSession.onChange;
            PaymentSession.onChange = (fields, callback, ...rest) => onChange(fields, (...change) => {
              window.cardChanges = (window.cardChanges || 0) + 1;
              callback(...change);
              callback(...change);
            }, ...rest);
          })();`,
      });
    });

    await configureGateway(config, { checkout_mode: 'hosted_session', currency_conversion: 'no' });
    await switchCheckoutMode('classic');
    await addToCartAndCheckout(page, config.products.physical);
    await selectPaymentMethod(page, config);
    await fillHostedSessionCCPartial(page, config, { number: cards.mastercard.number });

    expect(await page.evaluate(() => (window as any).cardChanges), 'card changes reported twice').toBeGreaterThan(0);
    await expect(page.locator('#payment .blockUI'), 'the loading overlay').toHaveCount(0, { timeout: 10_000 });
    expect(pageErrors, 'errors on the page').toEqual([]);
  });
});
