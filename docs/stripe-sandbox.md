# Stripe sandbox activation

The owner-only Deployment health screen can create hosted Stripe test-mode checkout sessions for the three existing indicative VisTa plans. No live key or live event is accepted. The amount and billing cycle come from the server plan catalogue; annual amounts use the full twelve-month total. This is not a commercial offer.

## Configuration

Use an isolated Stripe sandbox or test mode on the Ambidexters LLC account. Obtain a server-only test secret or restricted test key with Checkout Sessions creation access. Register a test webhook at https://vista.ambidexters.com/api/billing/test-webhook for checkout.session.completed and relevant subscription and invoice events. Save the test key as VISTA_STRIPE_TEST_SECRET_KEY and that endpoint's signing secret as VISTA_STRIPE_TEST_WEBHOOK_SECRET in Vercel Production, Sensitive. Set VISTA_STRIPE_TEST_ENABLED=1 only after preview checks pass and the test credentials are installed. The operator organisation ID must already be set. No live key, real card, or actual customer account should be used.

## Acceptance

Sign in as the provider organisation owner. In Deployment health, select each test plan/cycle and start Stripe sandbox checkout. Verify price, interval and test-mode markings. Use only Stripe test payment details. Confirm the webhook delivery response and server receipt; the endpoint verifies the raw body signature, rejects stale or live events, and logs only event ID/type. It does not fulfill subscriptions or grant access. Test invalid signatures, canceled checkout, failed payment, retries and duplicates.

## Commercial release blockers

Before creating live products or accepting payment: confirm pricing, tax treatment, billing entity, refund/cancellation terms, service capacity, limits and customer privacy notice. Implement durable checkout/customer/subscription mappings, signed webhook idempotency and reconciliation, trial and subscription lifecycle, payment failure and cancellation, billing portal, project/seat limits and atomic usage reservations. Stripe's account activation alone does not implement these. Keep public pricing enquiries unchanged until commercial acceptance. No live keys or real charges are permitted in this implementation.
