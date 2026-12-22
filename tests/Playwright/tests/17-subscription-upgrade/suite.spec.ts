import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures/test';
import {
  switchCheckoutMode, configureGateway, getLogs, getOrder, getProduct, getSubscription, getCustomerSubscriptions, findCustomerIdByEmail, addSubscriptionItem,
  type LogEntry,
} from '../../helpers/wc-api';
import { frontendLogin } from '../../helpers/wp-login';
import { checkoutHostedSession, type CheckoutContext } from '../../helpers/flows';
import { assertCaptureLogTrail, assertAgreementLog, verifySubscription } from '../../helpers/assertions';
import {
  assertSubscriptionProduct,
  checkoutSubscription,
  assertSubscriptionRenews,
  subscriptionAgreementId,
  type SubscriptionCheckout,
} from '../../helpers/subscriptions';
import config from '../../plugin-config';
import { cards } from '../../fixtures/cards';
import { billing } from '../../fixtures/billing';

/**
 * Covers a subscription switched to another plan, and renewed after.
 *
 * A plan switch is the customer agreeing to new terms, so it establishes a new
 * agreement - one payment, one 3DS challenge, like the first checkout - and the
 * renewals after it run under that agreement, referencing the switch's gateway
 * order. The old agreement is never sent again for that subscription (MC-075:
 * one that keeps other plans keeps its agreement).
 *
 * Opening an agreement is TO_BE_STORED even though the saved card is reused:
 * the gateway reads storedOnFile per agreement, and rejects STORED with an
 * agreement.id as a cardholder-initiated "subsequent payment".
 *
 * Needs WooCommerce Subscriptions "Switching" on for variable subscriptions, a
 * variable subscription with two plans configured as
 * PRODUCT_SUBSCRIPTION_BASIC / PRODUCT_SUBSCRIPTION_PREMIUM (variation ids; on
 * the staging sites 1613 S/Red $200 and 1609 L/Red $300 of product 1607), and
 * upgrades set to prorate. Without the plans the suite skips.
 *
 * MC-074 also needs a third variation on the same variable product, its "plan"
 * attribute set to exactly "Yearly" and billed every 1 year; without it MC-074
 * skips.
 *
 * MC-076 needs a fourth variation, plan "Free", billed monthly at $0; without
 * it MC-076 skips.
 *
 * MC-075 needs that Yearly plan too, and PRODUCT_SUBSCRIPTION (the plain
 * subscription product) billed every 1 month like Basic, so the two plans renew
 * together until the switch; without either it skips.
 */

/**
 * A Mastercard challenge card, not visaChallenge: on TESTSAUCAL101 a stored Visa
 * gets an ACTIVE VTS scheme token, and a VERIFY after 3DS on it (the $0
 * downgrade, MC-067) is rejected - "The details provided in field
 * sourceOfFunds.provided.card.number do not match the details used for the 3DS
 * Authentication". Mastercard scheme tokens stay PROVISIONING there. Raised with
 * Mastercard (2026-09-30), with the DCC-on-stored-token failure of the same kind.
 */
const CARD = cards.mastercardMxnChallenge;

const SETTINGS = {
  _3d_secure: 'yes',
  saved_cards: 'yes',
  transaction_mode: 'PURCHASE',
  checkout_mode: 'hosted_session',
  // Pinned off: site-global, and an unanswered DCC offer blocks place-order
  // (see suite 01).
  currency_conversion: 'no',
} as const;

/** Fail unless the subscription is now on the plan variation `variationId`. */
async function assertOnPlan(subscriptionId: string, variationId: number): Promise<void> {
  const { line_items: items } = await getSubscription(subscriptionId);
  expect(items.map((i: any) => i.variation_id), 'the subscription is on the switched-to plan').toContain(variationId);
}

/** The agreement a plan switch establishes. */
function switchAgreementId(subscriptionId: string, switchOrderNumber: string): string {
  return `${subscriptionAgreementId(config.paymentMethodSlug, subscriptionId)}-switch-${switchOrderNumber}`;
}

/** The terms a plan's agreement must carry: its frequency, shortest cycle and recurring amount. */
interface PlanTerms { frequency: string; maxDays: number; amount: number }

const FREQUENCIES: Record<string, [string, number]> = {
  day: ['DAILY', 1], week: ['WEEKLY', 7], month: ['MONTHLY', 28], year: ['YEARLY', 365],
};

/**
 * The amount is the subscription's recurring total once the switch is applied,
 * not the plan's price, so tax and recurring shipping count as the gateway's do.
 */
async function planTerms(variationId: number, subscriptionId: string): Promise<PlanTerms> {
  const product = await getProduct(variationId);
  const meta = (key: string) => product.meta_data?.find((m: any) => m.key === key)?.value;
  const interval = Number(meta('_subscription_period_interval') || 1);
  const [frequency, days] = FREQUENCIES[meta('_subscription_period')] ?? ['OTHER', 366];
  return { frequency: interval === 1 ? frequency : 'OTHER', maxDays: days * interval, amount: Number((await getSubscription(subscriptionId)).total) };
}

/** The variation of the switchable product whose plan is `plan`, or 0. */
async function planVariation(plan: string): Promise<number> {
  if (!config.products.subscriptionBasic) return 0;
  const parent = await getProduct((await getProduct(config.products.subscriptionBasic)).parent_id);
  for (const id of parent.variations ?? []) {
    const variation = await getProduct(id);
    if (variation.attributes?.some((a: any) => a.option === plan)) return id;
  }
  return 0;
}

/**
 * The switch's AUTHENTICATE_PAYER establishes its agreement with the full terms
 * (expiry, minimum gap), as the first checkout's does - the new plan's terms,
 * not the old one's: WooCommerce Subscriptions applies a switch only once it is
 * paid. A $0 switch's VERIFY is at the new plan's recurring amount.
 */
async function assertAgreementEstablished(ctx: CheckoutContext, agreementId: string, plan?: PlanTerms): Promise<void> {
  const logs: LogEntry[] = (await getLogs(ctx.payDate, '', ctx.logOffset)).logs[0]?.content ?? [];
  const auth = logs.find((l) => l.request?.body?.apiOperation === 'AUTHENTICATE_PAYER'
    && l.request?.url?.includes(ctx.transactionId));
  expect(auth, 'the switch must go through payer authentication').toBeTruthy();
  const agreement = auth!.request.body.agreement;
  expect(agreement?.id, 'the switch establishes its own agreement').toBe(agreementId);
  expect(agreement?.type).toBe('RECURRING');
  expect(agreement?.expiryDate, 'establishing terms: an expiry').toBeTruthy();
  expect(agreement?.minimumDaysBetweenPayments, 'establishing terms: a minimum gap').toBeGreaterThanOrEqual(1);
  if (!plan) return;

  expect(agreement?.paymentFrequency, 'the new plan\'s frequency').toBe(plan.frequency);
  expect(agreement!.minimumDaysBetweenPayments!, 'no longer than the new plan\'s shortest cycle (28 days a month, 365 a year)')
    .toBeLessThanOrEqual(plan.maxDays);
  const verify = logs.find((l) => l.request?.body?.apiOperation === 'VERIFY'
    && l.request?.body?.agreement?.id === agreementId);
  if (verify) {
    expect(Number(verify.request.body.order?.amount), 'VERIFY at the new plan\'s recurring amount').toBe(plan.amount);
  }
}

/**
 * Switch the subscription to the plan variation `variationId` from My Account
 * and land on checkout. Each of the variation's attributes is picked by its
 * label, so any attribute set works (Plan, or Size + Color).
 */
async function switchPlan(page: Page, subscriptionId: string, variationId: number): Promise<void> {
  const { attributes } = await getProduct(variationId);
  await page.goto(`/my-account/view-subscription/${subscriptionId}/`);
  const switchLink = page.locator('a.wcs-switch-link, a[href*="switch-subscription"]').first();
  await expect(switchLink, 'no "Upgrade or Downgrade" link: is Switching on?').toBeVisible();
  await switchLink.click();

  for (const { name, option } of attributes as { name: string; option: string }[]) {
    await page.locator('table.variations').getByLabel(name, { exact: true }).selectOption({ label: option });
  }
  // The variation form resolves the plan in JS first; until then the button
  // is only class-disabled and WooCommerce swallows the click.
  await expect(page.locator('input.variation_id')).not.toHaveValue(/^0?$/);
  await expect(page.locator('button.single_add_to_cart_button')).not.toHaveClass(/disabled/);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'load' }),
    page.locator('button.single_add_to_cart_button').click(),
  ]);
}

test.describe.serial('Subscription Upgrade', () => {
  let baseline: SubscriptionCheckout | undefined;
  /** Set only if the paid upgrade ran; gates what depends on it. */
  let switched: CheckoutContext | undefined;
  /** Set only if the $0 downgrade ran. */
  let downgraded: CheckoutContext | undefined;

  test.beforeAll(async () => {
    test.skip(
      !config.products.subscriptionBasic || !config.products.subscriptionPremium,
      'PRODUCT_SUBSCRIPTION_BASIC / _PREMIUM not configured: no plans to switch between',
    );
    await assertSubscriptionProduct(config.products.subscriptionBasic);
    await assertSubscriptionProduct(config.products.subscriptionPremium);
  });

  // === MC-060: the subscription the switches are performed against ===

  test('MC-060 - Subscription with challenge', async ({ page, adminPage, emailPage }) => {
    await switchCheckoutMode('classic');
    await configureGateway(config, { ...SETTINGS });

    baseline = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: CARD, threeDS: 'always', productId: config.products.subscriptionBasic,
    });
  });

  // === MC-064: Upgrade, paying the prorated difference ===

  test('MC-064 - Upgrade subscription', async ({ page }) => {
    expect(baseline, 'MC-060 must have run first').toBeTruthy();
    const { ctx: opened, email, password } = baseline!;

    await frontendLogin(page, email, password);
    await switchPlan(page, opened.subscriptionId!, config.products.subscriptionPremium);

    switched = await checkoutHostedSession(page, config, {
      checkoutUrl: '/checkout/',
      billing: { ...billing, email },
      // The card saved on MC-060, offered pre-selected.
      card: CARD,
      savedTokenIndex: 1,
      threeDS: 'maybe',
    });

    // One payment, one authentication, establishing the switch's agreement.
    await assertCaptureLogTrail({
      ...switched,
      expectSessionPost: false, expectToken: false, expectCardDetailsFetch: false,
    });
    const agreementId = switchAgreementId(opened.subscriptionId!, switched.orderNumber);
    await assertAgreementLog({
      payDate: switched.payDate,
      logOffset: switched.logOffset,
      transactionId: switched.transactionId,
      apiOperation: 'PAY',
      agreementId,
      agreementType: 'RECURRING',
      storedOnFile: 'TO_BE_STORED',
    });
    await assertAgreementEstablished(switched, agreementId, await planTerms(config.products.subscriptionPremium, opened.subscriptionId!));

    await assertOnPlan(opened.subscriptionId!, config.products.subscriptionPremium);
    await verifySubscription(page, opened.subscriptionId!, { expectedStatus: 'Active', displayName: config.displayName });
  });

  // === MC-064: the renewal runs under the switch's agreement ===

  test('MC-064 - Renewal of upgrade', async ({ adminPage }) => {
    test.skip(!switched, 'MC-064 did not switch the subscription, so there is nothing to renew.');
    const subscriptionId = baseline!.ctx.subscriptionId!;
    const renewalNumber = await assertSubscriptionRenews(adminPage, config, baseline!.ctx, {
      id: switchAgreementId(subscriptionId, switched!.orderNumber),
      referenceOrderId: switched!.transactionId,
    });

    // The renewal bills the new plan's price, not the old one's or the switch's prorated amount.
    const [renewal, premium] = await Promise.all([
      getOrder(renewalNumber), getProduct(config.products.subscriptionPremium),
    ]);
    expect(Number(renewal.line_items[0]?.subtotal), 'the renewal charges the upgraded plan price')
      .toBeCloseTo(Number(premium.price), 2);
  });

  // === MC-067: A switch that costs nothing still goes through the gateway ===

  test('MC-067 - Downgrade without charge establishes a new agreement', async ({ page }) => {
    test.skip(!switched, 'MC-064 did not switch the subscription, so there is nothing to downgrade.');
    const { ctx: opened, email, password } = baseline!;

    // Upgrades prorate, downgrades do not: back to Basic costs nothing now.
    await frontendLogin(page, email, password);
    await switchPlan(page, opened.subscriptionId!, config.products.subscriptionBasic);

    downgraded = await checkoutHostedSession(page, config, {
      checkoutUrl: '/checkout/',
      billing: { ...billing, email },
      card: CARD,
      savedTokenIndex: 1,
      threeDS: 'maybe',
    });

    // Nothing is charged: a VERIFY under the new agreement, authenticated at the
    // recurring amount (AUTHENTICATE_PAYER rejects 0).
    const agreementId = switchAgreementId(opened.subscriptionId!, downgraded.orderNumber);
    await assertAgreementLog({
      payDate: downgraded.payDate,
      logOffset: downgraded.logOffset,
      transactionId: downgraded.transactionId,
      apiOperation: 'VERIFY',
      agreementId,
      agreementType: 'RECURRING',
      storedOnFile: 'TO_BE_STORED',
    });
    await assertAgreementEstablished(downgraded, agreementId, await planTerms(config.products.subscriptionBasic, opened.subscriptionId!));

    await assertOnPlan(opened.subscriptionId!, config.products.subscriptionBasic);
  });

  test('MC-067 - Renewal after downgrade', async ({ adminPage }) => {
    test.skip(!downgraded, 'MC-067 did not downgrade the subscription, so there is nothing to renew.');
    const subscriptionId = baseline!.ctx.subscriptionId!;
    await assertSubscriptionRenews(adminPage, config, baseline!.ctx, {
      id: switchAgreementId(subscriptionId, downgraded!.orderNumber),
      referenceOrderId: downgraded!.transactionId,
    });
  });
});

// === MC-074: A switch to another billing period establishes that period's terms ===

/**
 * WooCommerce Subscriptions applies a switch only once its order is paid, so the
 * agreement a switch opens used to carry the old plan's frequency, minimum gap
 * and amount: a yearly-to-monthly switch said YEARLY, 365 days (ClickUp
 * 1dfmcez67f7). Each switch here must establish the new plan's terms.
 */
test.describe.serial('Subscription Switch between Billing Periods', () => {
  let yearly = 0;
  let baseline: SubscriptionCheckout | undefined;
  /** Set only if the switch to monthly ran. */
  let toMonthly: CheckoutContext | undefined;

  test.beforeAll(async () => {
    await configureGateway(config, { ...SETTINGS });
    yearly = await planVariation('Yearly');
  });

  test('MC-074 - Yearly to monthly establishes a monthly agreement', async ({ page, adminPage, emailPage }) => {
    test.skip(!yearly || !config.products.subscriptionBasic, 'No "Yearly" plan (plan attribute "Yearly", billed yearly) on the Basic product: nothing to switch between.');
    await switchCheckoutMode('classic');
    baseline = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: CARD, threeDS: 'always', productId: yearly, paymentFrequency: 'YEARLY',
    });
    const { ctx: opened, email, password } = baseline;

    await frontendLogin(page, email, password);
    await switchPlan(page, opened.subscriptionId!, config.products.subscriptionBasic);
    toMonthly = await checkoutHostedSession(page, config, {
      checkoutUrl: '/checkout/',
      billing: { ...billing, email },
      card: CARD,
      savedTokenIndex: 1,
      threeDS: 'maybe',
    });

    const agreementId = switchAgreementId(opened.subscriptionId!, toMonthly.orderNumber);
    await assertAgreementEstablished(toMonthly, agreementId, await planTerms(config.products.subscriptionBasic, opened.subscriptionId!));
  });

  test('MC-074 - Renewal after the switch to monthly', async ({ adminPage }) => {
    test.skip(!toMonthly, 'The switch to monthly did not run, so there is nothing to renew.');
    await assertSubscriptionRenews(adminPage, config, baseline!.ctx, {
      id: switchAgreementId(baseline!.ctx.subscriptionId!, toMonthly!.orderNumber),
      referenceOrderId: toMonthly!.transactionId,
    });
  });

  test('MC-074 - Monthly back to yearly establishes a yearly agreement', async ({ page }) => {
    test.skip(!toMonthly, 'The switch to monthly did not run, so there is nothing to switch back.');
    const { ctx: opened, email, password } = baseline!;
    await frontendLogin(page, email, password);
    await switchPlan(page, opened.subscriptionId!, yearly);
    const toYearly = await checkoutHostedSession(page, config, {
      checkoutUrl: '/checkout/',
      billing: { ...billing, email },
      card: CARD,
      savedTokenIndex: 1,
      threeDS: 'maybe',
    });

    const agreementId = switchAgreementId(opened.subscriptionId!, toYearly.orderNumber);
    await assertAgreementEstablished(toYearly, agreementId, await planTerms(yearly, opened.subscriptionId!));
  });
});

/**
 * A subscription holding two plans - the gateway does not let a checkout open
 * two, so an admin added the second - one of them switched to another billing
 * period: WooCommerce Subscriptions moves the switched plan to a new
 * subscription, and the switch's payment establishes the agreement of that new
 * one only. The old subscription must keep the agreement it already has, and
 * the new one must renew under the agreement the switch established; the
 * switch used to move the old one to an agreement nobody established, and left
 * the new one on another.
 */
test.describe.serial('Subscription Switch of one Plan of Two', () => {
  let yearly = 0;
  let baseline: SubscriptionCheckout | undefined;
  let switched: CheckoutContext | undefined;
  let newSubscriptionId = '';

  test.beforeAll(async () => {
    await configureGateway(config, { ...SETTINGS });
    yearly = await planVariation('Yearly');
  });

  test('MC-075 - Switching one plan of two to yearly establishes the new subscription\'s agreement', async ({ page, adminPage, emailPage }) => {
    // Two full checkouts: over the default 240s on a site that also loads PayPal's card fields.
    test.setTimeout(360_000);
    test.skip(!yearly || !config.products.subscriptionBasic, 'No "Yearly" plan (plan attribute "Yearly", billed yearly) on the Basic product: nothing to switch to.');
    const second = await getProduct(config.products.subscription).catch(() => undefined);
    const secondMeta = (key: string) => second?.meta_data?.find((m: any) => m.key === key)?.value;
    test.skip(secondMeta('_subscription_period') !== 'month' || Number(secondMeta('_subscription_period_interval') || 1) !== 1,
      'PRODUCT_SUBSCRIPTION is not billed every 1 month like Basic, so the two plans would not renew together.');
    await switchCheckoutMode('classic');
    baseline = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: CARD, threeDS: 'always', productId: config.products.subscriptionBasic,
    });
    const { ctx: opened, email } = baseline;
    await addSubscriptionItem(opened.subscriptionId!, config.products.subscription);
    expect((await getSubscription(opened.subscriptionId!)).line_items?.length, 'one subscription, two plans').toBe(2);

    await switchPlan(page, opened.subscriptionId!, yearly);
    switched = await checkoutHostedSession(page, config, {
      checkoutUrl: '/checkout/',
      billing: { ...billing, email },
      card: CARD,
      savedTokenIndex: 1,
      threeDS: 'maybe',
    });

    const subscriptions = await getCustomerSubscriptions(await findCustomerIdByEmail(email));
    const created = subscriptions.find((s: any) => String(s.id) !== opened.subscriptionId);
    expect(created, 'the switch moved the yearly plan to a new subscription').toBeTruthy();
    newSubscriptionId = String(created.id);
    await assertAgreementEstablished(switched, switchAgreementId(newSubscriptionId, switched.orderNumber),
      await planTerms(yearly, newSubscriptionId));
  });

  test('MC-075 - The old subscription renews under its own agreement', async ({ adminPage }) => {
    test.skip(!switched, 'The switch did not run, so there is nothing to renew.');
    await assertSubscriptionRenews(adminPage, config, baseline!.ctx);
  });

  test('MC-075 - The new subscription renews under the switch\'s agreement', async ({ adminPage }) => {
    test.skip(!switched || !newSubscriptionId, 'The switch did not run, so there is nothing to renew.');
    await assertSubscriptionRenews(adminPage, config, { ...switched!, subscriptionId: newSubscriptionId }, {
      id: switchAgreementId(newSubscriptionId, switched!.orderNumber),
      referenceOrderId: switched!.transactionId,
    });
  });
});

/**
 * A switch to a plan that costs nothing, now or at renewal: the switch still
 * goes through the gateway (every switch establishes an agreement, through
 * payer authentication), and its VERIFY is at the new recurring amount, 0, not
 * the old plan's total. The gateway accepts it, and the subscription must end
 * up on the free plan.
 */
test.describe.serial('Subscription Switch to a Free Plan', () => {
  let free = 0;

  test.beforeAll(async () => {
    await configureGateway(config, { ...SETTINGS });
    free = await planVariation('Free');
  });

  test('MC-076 - Switching to a free plan completes at $0', async ({ page, adminPage, emailPage }) => {
    // Two full checkouts: over the default 240s on a site that also loads PayPal's card fields.
    test.setTimeout(360_000);
    test.skip(!free || !config.products.subscriptionBasic, 'No "Free" plan (plan attribute "Free", $0 a month) on the Basic product: nothing to switch to.');
    await switchCheckoutMode('classic');
    const { ctx: opened, email } = await checkoutSubscription({ page, adminPage, emailPage }, config, {
      card: CARD, threeDS: 'always', productId: config.products.subscriptionBasic,
    });

    await switchPlan(page, opened.subscriptionId!, free);
    const freeSwitch = await checkoutHostedSession(page, config, {
      checkoutUrl: '/checkout/',
      billing: { ...billing, email },
      card: CARD,
      savedTokenIndex: 1,
      threeDS: 'maybe',
    });

    // Through the gateway, under the switch's agreement, at 0 - not the old plan's total.
    const agreementId = switchAgreementId(opened.subscriptionId!, freeSwitch.orderNumber);
    await assertAgreementLog({
      payDate: freeSwitch.payDate,
      logOffset: freeSwitch.logOffset,
      transactionId: freeSwitch.transactionId,
      apiOperation: 'VERIFY',
      agreementId,
      agreementType: 'RECURRING',
      storedOnFile: 'TO_BE_STORED',
    });
    const terms = await planTerms(free, opened.subscriptionId!);
    expect(terms.amount, 'the free plan renews at nothing').toBe(0);
    await assertAgreementEstablished(freeSwitch, agreementId, terms);

    const switched = await getSubscription(opened.subscriptionId!);
    expect(switched.status, 'the subscription stays active').toBe('active');
    expect(switched.line_items?.map((i: any) => i.variation_id), 'on the free plan').toEqual([free]);
    expect(Number(switched.total), 'renewing at nothing').toBe(0);
  });
});
