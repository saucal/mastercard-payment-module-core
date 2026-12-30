import { test, expect } from '../../fixtures/test';
import {
  switchCheckoutMode, configureGateway, createPendingOrder, findCustomerIdByEmail, getLogEntryCount, verifyOrderViaAPI,
} from '../../helpers/wc-api';
import { addToCartAndCheckout } from '../../helpers/cart';
import {
  fillBilling,
  selectPaymentMethod,
  selectSavedToken,
  clickPlaceOrder,
  getCheckoutError,
  extractOrderTotal,
} from '../../helpers/checkout';
import { fillHostedSessionCC, fillHostedSessionCCPartial, typeNumberAndHoldStore } from '../../helpers/hosted-session';
import { requireDccOffer, answerDccOffer, assertNoDccQuote } from '../../helpers/dcc';
import { waitForUnblock } from '../../helpers/block-ui';
import {
  checkoutHostedSession,
  assertOrderComplete,
  collectOrderReceivedData,
} from '../../helpers/flows';
import {
  assertOrderReceived,
  assertChargedCard,
  assertDccOrderMeta,
  assertDccReceiptRow,
  assertDccAdminPanel,
  assertDccUptakeLog,
  assertDccQuoteInquiryLog,
} from '../../helpers/assertions';
import { navigateToOrder } from '../../helpers/admin-orders';
import { frontendLogin } from '../../helpers/wp-login';
import config from '../../plugin-config';
import { cards } from '../../fixtures/cards';
import { billing, uniqueEmail } from '../../fixtures/billing';
import { describeDccCardCases } from '../_shared/dcc-card-cases';

/**
 * The card that draws a real conversion offer, and the currency MPGS quotes it
 * in. See its comment in fixtures/cards.ts.
 *
 * mastercardEurFrictionless specifically — it quotes AND skips the 3DS challenge, so a DCC
 * failure is never confused with an ACS one. Do NOT swap in `mastercard`: it
 * returns Unavailable, and requireDccOffer would fail with nothing wrong.
 */
const dccCard = cards.mastercardEurFrictionless;
const PAYER_CURRENCY = 'EUR';

/** The gateway config every case here shares, DCC on. */
const DCC_ON = {
  _3d_secure: 'no',
  saved_cards: 'yes',
  transaction_mode: 'PURCHASE',
  checkout_mode: 'hosted_session',
  currency_conversion: 'yes',
} as const;


test.describe.serial('DCC - Hosted Session', () => {
  const dccEmail = uniqueEmail();
  /** The account DCC-001 creates, whose saved card DCC-004 quotes against. */
  const returning = { email: dccEmail, password: billing.password };

  test.beforeAll(() => {
    expect(config.products.physical, 'PRODUCT_PHYSICAL must be set').toBeGreaterThan(0);
  });

  // === DCC-001: Accept the conversion offer ===

  test('DCC-001 - Accept the conversion offer', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...DCC_ON });

    // requireDccOffer makes the offer mandatory rather than incidental: the flow
    // fails if no radios arrive, instead of quietly checking out without a
    // conversion and leaving every assertion below to pass vacuously.
    // Saves the card too, so DCC-004 has a token to quote against.
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: dccCard,
      billing: { ...billing, email: dccEmail },
      createAccount: billing.password,
      saveCard: true,
      requireDccOffer: true,
      dccChoice: 'accept',
    });

    await assertDccUptakeLog({ ...ctx, uptake: 'ACCEPTED' });
    await assertDccOrderMeta(ctx.orderNumber, config, { payerCurrency: PAYER_CURRENCY });

    // Back to the receipt: the flow ends on the cart, having checked it is empty.
    await page.goto(ctx.orderReceivedUrl);
    await assertDccReceiptRow(page, { payerCurrency: PAYER_CURRENCY });

    await navigateToOrder(adminPage, ctx.orderNumber);
    await assertDccAdminPanel(adminPage, { payerCurrency: PAYER_CURRENCY });

    // An accepted conversion changes what the payer is charged, not the order:
    // WooCommerce still records the store-currency total and the ordinary
    // capture trail still applies.
    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
    });
  });

  // === DCC-002: Decline the conversion offer ===

  test('DCC-002 - Decline the conversion offer', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: dccCard,
      requireDccOffer: true,
      dccChoice: 'reject',
    });

    await assertDccUptakeLog({ ...ctx, uptake: 'DECLINED' });

    // process_dcc_data returns early unless uptake is exactly ACCEPTED, so a
    // declined offer must leave no dcc_* meta at all.
    await assertDccOrderMeta(ctx.orderNumber, config, {
      payerCurrency: PAYER_CURRENCY,
      expectAbsent: true,
    });

    // No meta means get_dcc_data_from_order returns null, so neither the receipt
    // row nor the admin panel renders.
    await page.goto(ctx.orderReceivedUrl);
    await expect(
      page.locator('tr:has-text("Paid Amount"), li:has-text("Paid Amount")'),
      'a declined offer must not add the converted-amount row',
    ).toHaveCount(0);

    await navigateToOrder(adminPage, ctx.orderNumber);
    await expect(
      adminPage.locator('h4:has-text("Dynamic Currency Conversion")'),
      'a declined offer must not render the admin DCC panel',
    ).toHaveCount(0);

    // The payer declined, so the charge stays in the store currency.
    expect(ctx.order.currency, 'order currency should be unchanged').toBe('USD');

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
    });
  });

  // === DCC-003: An unanswered offer is rejected at validation ===

  test('DCC-003 - Unanswered offer blocks the order', async ({ page }) => {
    await addToCartAndCheckout(page, config.products.physical);
    await fillBilling(page, billing);
    await selectPaymentMethod(page, config);
    await fillHostedSessionCC(page, dccCard, config);

    // Prove a real offer arrived before refusing to answer it — otherwise this
    // case passes for the wrong reason on a card that never quoted.
    await requireDccOffer(page, config);

    // Deliberately answer nothing. Unchecked radios submit no dccOfferState,
    // which is the condition validate_dcc_data guards
    // (DynamicCurrencyConversion.php:153-160).
    await clickPlaceOrder(page);
    await waitForUnblock(page);

    expect(await getCheckoutError(page)).toContain(
      'accept or reject the currency conversion offer',
    );
    // Validation ran server-side, so the buyer is still on checkout with no order.
    await expect(page).toHaveURL(/checkout/);
  });

  // === DCC-004: Saved-token quote ===

  test('DCC-004 - Quote against a saved token', async ({ page, adminPage, emailPage }) => {
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      // The card DCC-001 saved; the token stands in for it.
      card: dccCard,
      loginAs: returning,
      savedTokenIndex: 1,
      requireDccOffer: true,
      dccChoice: 'accept',
    });

    // The distinguishing assertion for this case. A saved token has no card
    // number in the DOM to quote from, so the browser cannot ask MPGS directly —
    // ajax_dcc_quote fetches the quote server-side through
    // api()->payment_options_inquiry(), which is the only way the inquiry reaches
    // our log at all. On the entered-card path (DCC-001/002) it never appears.
    await assertDccQuoteInquiryLog({ payDate: ctx.payDate, logOffset: ctx.logOffset });

    await assertDccUptakeLog({ ...ctx, uptake: 'ACCEPTED' });
    await assertDccOrderMeta(ctx.orderNumber, config, { payerCurrency: PAYER_CURRENCY });

    await page.goto(ctx.orderReceivedUrl);
    await assertDccReceiptRow(page, { payerCurrency: PAYER_CURRENCY });

    await navigateToOrder(adminPage, ctx.orderNumber);
    await assertDccAdminPanel(adminPage, { payerCurrency: PAYER_CURRENCY });

    await assertOrderComplete(ctx, config, { page, adminPage, emailPage }, {
      status: 'Processing',
      note: 'captured',
      // Still the one card DCC-001 saved — paying with a token does not add another.
      myAccount: { ...returning, expectedCards: 1 },
    });
  });

  // === DCC-028: A quote for a typed card must not make it the card that pays ===

  test('DCC-028 - Quote a new card, then pay with a saved one', async ({ page }) => {
    /**
     * Quoting a typed card stores it in the payment session, so with DCC on no
     * form error is needed for suite 01's MC-090: typing a card was enough.
     */
    await frontendLogin(page, returning.email, returning.password);
    const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
    const payDate = await addToCartAndCheckout(page, config.products.physical);

    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.visaFrictionless, config);
    const typedQuote = await requireDccOffer(page, config);

    await selectSavedToken(page, 1);
    await expect
      .poll(() => requireDccOffer(page, config), { message: 'a new quote, for the saved card', timeout: 30_000 })
      .not.toBe(typedQuote);
    expect(await answerDccOffer(page, config, 'accept')).toBe(true);
    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });

    const orderNumber = page.url().match(/order-received\/(\d+)/)![1];
    const { transactionId } = await verifyOrderViaAPI(orderNumber, config);
    await assertChargedCard({ payDate, logOffset, transactionId: transactionId!, card: dccCard });
    await assertDccOrderMeta(orderNumber, config, { payerCurrency: PAYER_CURRENCY });
  });

  // === DCC-029: Back to the typed card, whose quote must come back with it ===

  test('DCC-029 - Back to a typed card gets its own quote', async ({ page }) => {
    await frontendLogin(page, returning.email, returning.password);
    const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
    const payDate = await addToCartAndCheckout(page, config.products.physical);
    const quoteArea = page.locator(`#${config.paymentMethodSlug}_currency_conversion`);

    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.visaFrictionless, config);
    await expect(quoteArea).toContainText('GBP', { timeout: 30_000 });
    await selectSavedToken(page, 1);
    await expect(quoteArea).toContainText(PAYER_CURRENCY, { timeout: 30_000 });

    await selectPaymentMethod(page, config, true);
    await expect(quoteArea, "the typed card's quote").toContainText('GBP', { timeout: 30_000 });
    expect(await answerDccOffer(page, config, 'accept')).toBe(true);
    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });

    const orderNumber = page.url().match(/order-received\/(\d+)/)![1];
    const { transactionId } = await verifyOrderViaAPI(orderNumber, config);
    await assertChargedCard({ payDate, logOffset, transactionId: transactionId!, card: cards.visaFrictionless });
    await assertDccOrderMeta(orderNumber, config, { payerCurrency: 'GBP' });
  });

  // === DCC-030: Place order while the typed card is still being stored ===

  test('DCC-030 - Pay with a saved card while the typed one is being stored', async ({ page }) => {
    await frontendLogin(page, returning.email, returning.password);
    const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
    const payDate = await addToCartAndCheckout(page, config.products.physical);
    await selectPaymentMethod(page, config, true);

    // No conversion offer for this card, so nothing but the session stops it being charged.
    await fillHostedSessionCC(page, { ...cards.mastercard3, year: '38' }, config);
    await expect(page.locator(`#${config.paymentMethodSlug}_dcc_request_id`)).not.toHaveValue('', { timeout: 30_000 });

    // Hold the typed card's next update until the saved card's session is asked for, and let it answer first.
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    const isCardUpdate = (url: string, method: string) => method === 'PUT' && /\/form\/version\/.*\/session\//.test(url);
    await page.route(/\/form\/version\/.*\/session\//, async (route) => {
      if (isCardUpdate(route.request().url(), route.request().method())) await released;
      await route.continue();
    });
    await page.route(/update_hosted_session_from_token/, async (route) => {
      const stored = page.waitForResponse((r) => isCardUpdate(r.url(), r.request().method()));
      release();
      await stored;
      await page.waitForTimeout(1000);
      await route.continue();
    }, { times: 1 });

    const updating = page.waitForRequest((r) => isCardUpdate(r.url(), r.method()));
    // Correct the year, which stores the whole card again.
    const iframes = page.locator(config.mpgsIframePattern);
    for (let n = 0; n < await iframes.count(); n++) {
      const year = iframes.nth(n).contentFrame().locator('#expiryYear');
      if (await year.count() && await year.isVisible()) await year.focus();
    }
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(cards.mastercard3.year);
    await page.keyboard.press('Tab');
    await updating;
    await page.locator('li.woocommerce-SavedPaymentMethods-token > label').first().click();
    await page.locator('#place_order').click();

    await expect(page.locator('.woocommerce-error').first(), "the saved card's own offer").toContainText(/conversion offer/, { timeout: 30_000 });
    expect(await answerDccOffer(page, config, 'accept')).toBe(true);
    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });

    const orderNumber = page.url().match(/order-received\/(\d+)/)![1];
    const { transactionId } = await verifyOrderViaAPI(orderNumber, config);
    await assertChargedCard({ payDate, logOffset, transactionId: transactionId!, card: dccCard });
  });

  // === DCC-031: The offer follows the card selected when it arrives ===

  test('DCC-031 - Back to the saved card while the typed one is quoted', async ({ page }) => {
    await frontendLogin(page, returning.email, returning.password);
    const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
    const payDate = await addToCartAndCheckout(page, config.products.physical);
    const quoteArea = page.locator(`#${config.paymentMethodSlug}_currency_conversion`);
    const savedCard = page.locator('li.woocommerce-SavedPaymentMethods-token > label').first();

    await selectPaymentMethod(page, config, true);
    await fillHostedSessionCC(page, cards.visaFrictionless, config);
    await expect(quoteArea).toContainText('GBP', { timeout: 30_000 });
    await savedCard.click();
    await expect(quoteArea).toContainText(PAYER_CURRENCY, { timeout: 30_000 });

    // Hold the typed card's new quote until the saved card is selected again.
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/paymentOptionsInquiry/, async (route) => {
      await released;
      await route.continue();
    });
    const quoting = page.waitForRequest(/paymentOptionsInquiry/);
    await page.locator(`label[for="wc-${config.paymentMethodSlug}-payment-token-new"]`).click();
    await quoting;
    await savedCard.click();
    const quoted = page.waitForResponse(/paymentOptionsInquiry/);
    release();
    await quoted;

    await expect(quoteArea, "the saved card's quote").toContainText(PAYER_CURRENCY, { timeout: 30_000 });
    expect(await answerDccOffer(page, config, 'accept')).toBe(true);
    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });

    const orderNumber = page.url().match(/order-received\/(\d+)/)![1];
    const { transactionId } = await verifyOrderViaAPI(orderNumber, config);
    await assertChargedCard({ payDate, logOffset, transactionId: transactionId!, card: dccCard });
    await assertDccOrderMeta(orderNumber, config, { payerCurrency: PAYER_CURRENCY });
  });

  // === DCC-032, DCC-034: The card fields are replaced before the typed card is stored ===

  for (const { id, title, pickSavedFirst } of [
    { id: 'DCC-032', title: 'Pay with a saved card after the typed one lost its fields', pickSavedFirst: true },
    { id: 'DCC-034', title: 'New card fields replaced while storing the card do not freeze', pickSavedFirst: false },
  ]) {
    test(`${id} - ${title}`, async ({ page }) => {
      await frontendLogin(page, returning.email, returning.password);
      const logOffset = await getLogEntryCount(new Date().toISOString().slice(0, 19));
      const payDate = await addToCartAndCheckout(page, config.products.physical);
      const savedCard = page.locator('li.woocommerce-SavedPaymentMethods-token > label').first();
      await selectPaymentMethod(page, config, true);
      await typeNumberAndHoldStore(page, cards.visaFrictionless, config);
      const sessionId = await page.locator(`#${config.paymentMethodSlug}_session_id`).inputValue();
      if (pickSavedFirst) await savedCard.click();

      // A new postcode renders the payment box again.
      const rendered = page.waitForResponse(/wc-ajax=update_order_review/);
      await page.locator('#billing_postcode').clear();
      await page.locator('#billing_postcode').pressSequentially('33127');
      await page.keyboard.press('Tab');
      // Fields of another session are set up in another order, which hides the freeze.
      expect(await (await rendered).text(), 'fields for the same session').toContain(sessionId);

      // A frozen payment box takes no clicks.
      if (!pickSavedFirst) await savedCard.click({ timeout: 30_000 });
      expect(await answerDccOffer(page, config, 'accept', 30_000), "the saved card's offer").toBe(true);
      await clickPlaceOrder(page);
      await page.waitForURL(/order-received/, { timeout: 60000 });

      const orderNumber = page.url().match(/order-received\/(\d+)/)![1];
      const { transactionId } = await verifyOrderViaAPI(orderNumber, config);
      await assertChargedCard({ payDate, logOffset, transactionId: transactionId!, card: dccCard });
    });
  }

  // === DCC-035: The rest of the card is typed while its number is being stored ===

  test('DCC-035 - Offer appears when the card is typed faster than it is stored', async ({ page }) => {
    // Own settings: this must hold when run alone or retried.
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...DCC_ON });
    await addToCartAndCheckout(page, config.products.physical);
    await fillBilling(page, { ...billing, email: uniqueEmail() });
    await selectPaymentMethod(page, config);

    // Keep the gateway's first answer, which misses the expiry date, until the whole card is typed.
    let release = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    let firstAnswer: string | undefined;
    await page.route(/\/form\/version\/.*\/session\//, async (route) => {
      if (route.request().method() !== 'PUT' || firstAnswer !== undefined) return route.continue();
      firstAnswer = '';
      const response = await route.fetch();
      firstAnswer = await response.text();
      await released;
      await route.fulfill({ response });
    });
    await fillHostedSessionCC(page, dccCard, config);
    expect(firstAnswer, 'the first answer misses the expiry date').toContain('fields_in_error');
    release();

    await expect(page.locator(`#${config.paymentMethodSlug}_currency_conversion`), 'the offer')
      .toContainText(PAYER_CURRENCY, { timeout: 30_000 });
  });

  // === DCC-037: The card is stored before its security code is complete ===

  test('DCC-037 - Offer appears after the gateway refused the security code', async ({ page }) => {
    // Own settings: this must hold when run alone or retried.
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...DCC_ON });
    await addToCartAndCheckout(page, config.products.physical);
    await fillBilling(page, { ...billing, email: uniqueEmail() });
    await selectPaymentMethod(page, config);

    // Refuse the code as the gateway does when it stores the card before the code is complete.
    let refuse = true;
    let refused = 0;
    await page.route(/\/form\/version\/.*\/session\//, async (route) => {
      if (route.request().method() !== 'PUT' || !refuse) return route.continue();
      const response = await route.fetch();
      refused++;
      await route.fulfill({
        response, json: { errors: { securityCode: 'invalid' }, status: 'fields_in_error', version: '100' },
      });
    });
    const isStore = (r: { url(): string; request(): { method(): string } }) =>
      r.request().method() === 'PUT' && /\/form\/version\/.*\/session\//.test(r.url());
    await fillHostedSessionCCPartial(page, config, { number: dccCard.number, month: dccCard.month, year: dccCard.year });
    // Let every store the number and expiry date ask for end.
    while (await page.waitForResponse(isStore, { timeout: 5000 }).then(() => true, () => false));
    expect(refused, 'stores refused').toBeGreaterThan(0);
    await expect(page.locator(`#${config.paymentMethodSlug}_dcc_request_id`), 'no offer yet').toHaveValue('');
    refuse = false;
    await fillHostedSessionCCPartial(page, config, { cvv: dccCard.cvv });

    await expect(page.locator(`#${config.paymentMethodSlug}_currency_conversion`), 'the offer')
      .toContainText(PAYER_CURRENCY, { timeout: 30_000 });
  });

  // === DCC-038: The card fields are replaced with an edit still waiting to be stored ===

  test('DCC-038 - New card fields work after an edit was waiting to be stored', async ({ page }) => {
    // Own settings: this must hold when run alone or retried.
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...DCC_ON });
    await addToCartAndCheckout(page, config.products.physical);
    await fillBilling(page, { ...billing, email: uniqueEmail() });
    await selectPaymentMethod(page, config);

    // The number is never stored, so the rest of the card waits for it.
    await typeNumberAndHoldStore(page, dccCard, config);
    await fillHostedSessionCCPartial(page, config, { month: dccCard.month, year: dccCard.year });
    const sessionId = await page.locator(`#${config.paymentMethodSlug}_session_id`).inputValue();

    // A new postcode renders the payment box again.
    const rendered = page.waitForResponse(/wc-ajax=update_order_review/);
    await page.locator('#billing_postcode').clear();
    await page.locator('#billing_postcode').pressSequentially('33127');
    await page.keyboard.press('Tab');
    expect(await (await rendered).text(), 'fields for the same session').toContain(sessionId);
    await page.unrouteAll({ behavior: 'ignoreErrors' });

    await waitForUnblock(page);
    await fillHostedSessionCC(page, dccCard, config);
    await expect(page.locator(`#${config.paymentMethodSlug}_currency_conversion`), 'the offer')
      .toContainText(PAYER_CURRENCY, { timeout: 30_000 });
  });

  // === DCC-036: The browser puts back the picked card without telling the page ===

  test('DCC-036 - Back on the pay page offers for the card that is picked', async ({ page }) => {
    // A second saved card, with an offer in another currency.
    await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.visaFrictionless,
      loginAs: returning,
      useNewToken: true,
      saveCard: true,
      requireDccOffer: true,
    });
    const { orderId, orderKey, paymentUrl } = await createPendingOrder({
      productId: config.products.physical,
      customerId: await findCustomerIdByEmail(returning.email),
      email: returning.email,
      billing,
    });
    await page.goto(paymentUrl || `/checkout/order-pay/${orderId}/?pay_for_order=true&key=${orderKey}`);
    await selectPaymentMethod(page, config);

    const savedCards = page.locator('li.woocommerce-SavedPaymentMethods-token');
    await expect(savedCards).toHaveCount(2);
    const notDefault = savedCards.filter({ has: page.locator('input:not(:checked)') });
    const [currency, otherCurrency] = /1271/.test(await notDefault.innerText()) ? ['EUR', 'GBP'] : ['GBP', 'EUR'];
    const quoteArea = page.locator(`#${config.paymentMethodSlug}_currency_conversion`);
    await expect(quoteArea).toContainText(otherCurrency, { timeout: 30_000 });
    const picked = await notDefault.locator('input').getAttribute('id');
    await notDefault.locator('label').click();
    await expect(quoteArea).toContainText(currency, { timeout: 30_000 });

    await page.goto('/my-account/');
    await page.goBack();
    await expect(page.locator(`#${picked}`), 'the browser keeps the picked card').toBeChecked();
    await expect(quoteArea, "the picked card's offer").toContainText(currency, { timeout: 30_000 });
    expect(await answerDccOffer(page, config, 'accept')).toBe(true);
    await clickPlaceOrder(page);
    await page.waitForURL(/order-received/, { timeout: 60000 });
    await assertDccOrderMeta(String(orderId), config, { payerCurrency: currency });
  });

  // === DCC-039, DCC-040: The browser puts back a new card without telling the page ===

  for (const { id, title, signedIn } of [
    { id: 'DCC-039', title: 'Back on the pay page opens the card form again', signedIn: false },
    { id: 'DCC-040', title: 'Back on the pay page shows the new card form over saved cards', signedIn: true },
  ]) {
    test(`${id} - ${title}`, async ({ page }) => {
      // Own settings: this must hold when run alone or retried.
      await switchCheckoutMode('classic');
      await configureGateway(config, { ...DCC_ON });
      if (signedIn) await frontendLogin(page, returning.email, returning.password);
      const { orderId, orderKey, paymentUrl } = await createPendingOrder({
        productId: config.products.physical,
        ...(signedIn ? { customerId: await findCustomerIdByEmail(returning.email) } : {}),
        email: signedIn ? returning.email : uniqueEmail(),
        billing,
      });
      await page.goto(paymentUrl || `/checkout/order-pay/${orderId}/?pay_for_order=true&key=${orderKey}`);
      const method = page.locator(`#payment_method_${config.paymentMethodSlug}`);
      if (!signedIn) await expect(method, 'another payment method is the default').not.toBeChecked();
      await selectPaymentMethod(page, config, signedIn);

      await page.goto('/my-account/');
      await page.goBack();
      await expect(method, 'the browser keeps the payment method').toBeChecked();
      if (signedIn) {
        await expect(page.locator(`#wc-${config.paymentMethodSlug}-payment-token-new`), 'the browser keeps the new card').toBeChecked();
      }
      await expect(page.locator(`.${config.paymentMethodSlug}-payment-form`), 'the card form').toBeVisible();
      await fillHostedSessionCC(page, dccCard, config);
      await requireDccOffer(page, config);
      expect(await answerDccOffer(page, config, 'accept')).toBe(true);
      await clickPlaceOrder(page);
      await page.waitForURL(/order-received/, { timeout: 60000 });
      await assertDccOrderMeta(String(orderId), config, { payerCurrency: PAYER_CURRENCY });
    });
  }

  // === DCC-005: Setting off ⇒ no quote at all ===

  // === DCC-027: Saved card with no offer still reports NOT_AVAILABLE ===

  test('DCC-027 - Saved card without an offer sends NOT_AVAILABLE', async ({ page }) => {
    /**
     * A quote with no offer still carries a requestId, and Mastercard requires
     * the payment to return it with uptake NOT_AVAILABLE. The entered-card path
     * always did; the saved-card path (ajax_dcc_quote) used to drop a quote
     * with no offerText, so the PAY carried no currencyConversion at all.
     */
    // Own settings: this must hold when run alone or retried.
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...DCC_ON });

    const noOfferEmail = uniqueEmail();
    const account = { email: noOfferEmail, password: billing.password };

    // cards.mastercard quotes with a requestId but no offer (the "Unavailable"
    // shape requireDccOffer warns about). First purchase saves it; the
    // entered-card path is the control.
    const first = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.mastercard,
      billing: { ...billing, email: noOfferEmail },
      createAccount: billing.password,
      saveCard: true,
    });
    await assertDccUptakeLog({ ...first, uptake: 'NOT_AVAILABLE' });

    // Second purchase pays with that saved card: the case this is about.
    const ctx = await checkoutHostedSession(page, config, {
      productId: config.products.physical,
      card: cards.mastercard,
      loginAs: account,
      savedTokenIndex: 1,
    });
    await assertDccQuoteInquiryLog({ payDate: ctx.payDate, logOffset: ctx.logOffset });
    await assertDccUptakeLog({ ...ctx, uptake: 'NOT_AVAILABLE' });
  });

  test('DCC-005 - No quote when the setting is off', async ({ page, adminPage, emailPage }) => {
    await configureGateway(config, { ...DCC_ON, currency_conversion: 'no' });

    try {
      await addToCartAndCheckout(page, config.products.physical);
      await fillBilling(page, billing);
      await selectPaymentMethod(page, config);
      await fillHostedSessionCC(page, dccCard, config);

      // display_dcc_info_area / dcc_after_payment_method_fields only render when
      // the addon is enabled, so with the setting off the container is absent
      // entirely — not merely empty.
      await expect(
        page.locator(`#${config.paymentMethodSlug}_currency_conversion`),
        'DCC info area should not render when the setting is off',
      ).toHaveCount(0);
      await assertNoDccQuote(page, config);

      // And the checkout still completes — turning DCC off must not break paying.
      const total = await extractOrderTotal(page);
      await clickPlaceOrder(page);
      const received = await collectOrderReceivedData(page);
      await assertOrderReceived(
        page,
        { displayName: config.displayName, expectedTotal: total },
        received,
      );

      await assertDccOrderMeta(received.orderNumber, config, {
        payerCurrency: PAYER_CURRENCY,
        expectAbsent: true,
      });
    } finally {
      // currency_conversion is site-global. Leaking 'no' would silently gut every
      // DCC case above on the next run, and they would pass by asserting nothing.
      await configureGateway(config, { ...DCC_ON });
    }
  });

  // === DCC-006: Subscription cart ⇒ no quote ===

  test('DCC-006 - No quote for a subscription cart', async ({ page }) => {
    test.skip(!config.products.subscription, 'PRODUCT_SUBSCRIPTION not configured');

    await configureGateway(config, { ...DCC_ON, subscription: 'yes' });

    /**
     * Whether the DCC addon wired itself into this page.
     *
     * `dccEnabled` is added only by add_dcc_script_data, and that filter is
     * registered inside init_dcc_hooks — the method that returns early for a
     * subscription cart (DynamicCurrencyConversion.php:109). So its presence is
     * exactly "init_dcc_hooks ran", which is the thing this case is about.
     */
    const dccWired = () =>
      page.evaluate(() => (window as any).core_gateway_params?.dccEnabled);

    // Positive control first, on an ordinary cart. Without it, the assertion
    // below would also pass if the global were renamed, DCC were off site-wide,
    // or the script simply never loaded — i.e. it would prove nothing.
    await addToCartAndCheckout(page, config.products.physical);
    await fillBilling(page, billing);
    await selectPaymentMethod(page, config);
    // Truthy, not `=== true`: wp_localize_script serialises PHP booleans, so this
    // arrives as the string "1" (and would be "" if DCC were wired but disabled).
    expect(await dccWired(), 'DCC should be wired up on an ordinary cart').toBeTruthy();

    // Now the subscription. Deliberately no card entry: a subscription cart does
    // not reliably mount the MPGS iframes (the same problem suite 14 documents
    // for MC-061), and entering a card is not needed to prove the addon never
    // engaged. The setting is still ON here, unlike DCC-005 — same silence, a
    // different reason for it.
    await addToCartAndCheckout(page, config.products.subscription);
    await selectPaymentMethod(page, config);
    // Undefined, i.e. the key is absent entirely, which means the filter was never
    // registered. A merely *disabled* addon would still add the key with an empty
    // value, so this distinguishes "init_dcc_hooks bailed" from "DCC is off".
    expect(
      await dccWired(),
      'a subscription cart must not wire up DCC — init_dcc_hooks bails on it',
    ).toBeUndefined();

    await assertNoDccQuote(page, config);
  });

  // The currency-specific cards, classic side. Shared with suite 22 — see
  // tests/_shared/dcc-card-cases.ts.
  describeDccCardCases('classic', 13);
});
