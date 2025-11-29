/**
 * Corpus Review Webhook Handler
 *
 * Handles Stripe webhooks to:
 * 1. Create Keygen licenses on successful checkout
 * 2. Update license status on subscription changes
 * 3. Send license key emails via Resend
 */

export interface Env {
  STRIPE_WEBHOOK_SECRET: string;
  KEYGEN_ACCOUNT_ID: string;
  KEYGEN_PRODUCT_TOKEN: string;
  KEYGEN_INDIVIDUAL_POLICY_ID: string;
  RESEND_API_KEY: string;
  KEYGEN_API_BASE: string;
}

interface StripeEvent {
  id: string;
  type: string;
  data: {
    object: StripeCheckoutSession | StripeSubscription;
  };
}

interface StripeCheckoutSession {
  id: string;
  customer: string;
  customer_email: string;
  customer_details?: {
    email: string;
    name?: string;
  };
  subscription: string;
  metadata?: Record<string, string>;
}

interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  metadata?: Record<string, string>;
}

interface KeygenLicense {
  data: {
    id: string;
    attributes: {
      key: string;
      status: string;
      expiry: string | null;
    };
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Only accept POST requests
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }

    const url = new URL(request.url);

    // Route: /stripe - Stripe webhook endpoint
    if (url.pathname === '/stripe' || url.pathname === '/stripe/') {
      return handleStripeWebhook(request, env);
    }

    // Health check
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok', service: 'corpus-review-webhooks' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not found', { status: 404 });
  },
};

async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  const signature = request.headers.get('stripe-signature');
  if (!signature) {
    console.error('Missing stripe-signature header');
    return new Response('Missing signature', { status: 400 });
  }

  const body = await request.text();

  // Verify webhook signature
  let event: StripeEvent;
  try {
    event = await verifyStripeSignature(body, signature, env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Signature verification failed:', err);
    return new Response('Invalid signature', { status: 400 });
  }

  console.log(`Received Stripe event: ${event.type} (${event.id})`);

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutComplete(event.data.object as StripeCheckoutSession, env);
        break;

      case 'customer.subscription.updated':
        await handleSubscriptionUpdate(event.data.object as StripeSubscription, env);
        break;

      case 'customer.subscription.deleted':
        await handleSubscriptionDeleted(event.data.object as StripeSubscription, env);
        break;

      case 'invoice.payment_failed':
        console.log('Payment failed - customer will be notified by Stripe');
        // Stripe handles payment failure notifications
        // License will be suspended when subscription is updated/deleted
        break;

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    return new Response(JSON.stringify({ received: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    console.error('Error handling webhook:', err);
    return new Response('Webhook handler error', { status: 500 });
  }
}

async function handleCheckoutComplete(session: StripeCheckoutSession, env: Env): Promise<void> {
  const email = session.customer_details?.email || session.customer_email;
  const name = session.customer_details?.name;
  const customerId = session.customer;
  const subscriptionId = session.subscription;

  if (!email) {
    console.error('No email found in checkout session');
    throw new Error('No customer email');
  }

  console.log(`Creating license for ${email} (customer: ${customerId}, subscription: ${subscriptionId})`);

  // Create Keygen license
  const license = await createKeygenLicense(email, customerId, subscriptionId, name, env);

  console.log(`License created: ${license.data.id} (key: ${license.data.attributes.key.substring(0, 8)}...)`);

  // Send license key via email
  await sendLicenseEmail(email, license.data.attributes.key, name, env);

  console.log(`License email sent to ${email}`);
}

async function handleSubscriptionUpdate(subscription: StripeSubscription, env: Env): Promise<void> {
  const subscriptionId = subscription.id;
  const status = subscription.status;

  console.log(`Subscription ${subscriptionId} updated to status: ${status}`);

  // Find license by subscription ID and update status
  const license = await findLicenseBySubscription(subscriptionId, env);
  if (!license) {
    console.log(`No license found for subscription ${subscriptionId}`);
    return;
  }

  // Map Stripe status to Keygen status
  let keygenAction: 'suspend' | 'reinstate' | null = null;

  if (status === 'active') {
    keygenAction = 'reinstate';
  } else if (status === 'past_due' || status === 'unpaid' || status === 'canceled') {
    keygenAction = 'suspend';
  }

  if (keygenAction) {
    await updateLicenseStatus(license.id, keygenAction, env);
    console.log(`License ${license.id} ${keygenAction}d`);
  }
}

async function handleSubscriptionDeleted(subscription: StripeSubscription, env: Env): Promise<void> {
  const subscriptionId = subscription.id;

  console.log(`Subscription ${subscriptionId} deleted - suspending license`);

  const license = await findLicenseBySubscription(subscriptionId, env);
  if (!license) {
    console.log(`No license found for subscription ${subscriptionId}`);
    return;
  }

  await updateLicenseStatus(license.id, 'suspend', env);
  console.log(`License ${license.id} suspended`);
}

// ============ Keygen API Functions ============

async function createKeygenLicense(
  email: string,
  stripeCustomerId: string,
  stripeSubscriptionId: string,
  name: string | undefined,
  env: Env
): Promise<KeygenLicense> {
  const response = await fetch(
    `${env.KEYGEN_API_BASE}/accounts/${env.KEYGEN_ACCOUNT_ID}/licenses`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.KEYGEN_PRODUCT_TOKEN}`,
        'Content-Type': 'application/vnd.api+json',
        'Accept': 'application/vnd.api+json',
      },
      body: JSON.stringify({
        data: {
          type: 'licenses',
          attributes: {
            metadata: {
              email: email,
              name: name || '',
              stripeCustomerId: stripeCustomerId,
              stripeSubscriptionId: stripeSubscriptionId,
            },
          },
          relationships: {
            policy: {
              data: {
                type: 'policies',
                id: env.KEYGEN_INDIVIDUAL_POLICY_ID,
              },
            },
          },
        },
      }),
    }
  );

  if (!response.ok) {
    const error = await response.text();
    console.error('Keygen license creation failed:', error);
    throw new Error(`Failed to create Keygen license: ${response.status}`);
  }

  return response.json();
}

async function findLicenseBySubscription(
  subscriptionId: string,
  env: Env
): Promise<{ id: string } | null> {
  // Search for license with this subscription ID in metadata
  const response = await fetch(
    `${env.KEYGEN_API_BASE}/accounts/${env.KEYGEN_ACCOUNT_ID}/licenses?metadata[stripeSubscriptionId]=${subscriptionId}`,
    {
      headers: {
        'Authorization': `Bearer ${env.KEYGEN_PRODUCT_TOKEN}`,
        'Accept': 'application/vnd.api+json',
      },
    }
  );

  if (!response.ok) {
    console.error('Failed to search licenses:', await response.text());
    return null;
  }

  const result = await response.json() as { data: Array<{ id: string }> };
  return result.data.length > 0 ? result.data[0] : null;
}

async function updateLicenseStatus(
  licenseId: string,
  action: 'suspend' | 'reinstate',
  env: Env
): Promise<void> {
  const response = await fetch(
    `${env.KEYGEN_API_BASE}/accounts/${env.KEYGEN_ACCOUNT_ID}/licenses/${licenseId}/actions/${action}`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.KEYGEN_PRODUCT_TOKEN}`,
        'Accept': 'application/vnd.api+json',
      },
    }
  );

  if (!response.ok) {
    const error = await response.text();
    console.error(`Failed to ${action} license:`, error);
    throw new Error(`Failed to ${action} license: ${response.status}`);
  }
}

// ============ Email Functions ============

async function sendLicenseEmail(
  email: string,
  licenseKey: string,
  name: string | undefined,
  env: Env
): Promise<void> {
  const greeting = name ? `Hi ${name},` : 'Hi,';

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: 'Corpus Review <noreply@corpusreview.com>',
      to: email,
      subject: 'Your Corpus Review License Key',
      html: `
<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; }
    .container { max-width: 600px; margin: 0 auto; padding: 20px; }
    .header { text-align: center; margin-bottom: 30px; }
    .license-box { background: #f8f9fa; border: 1px solid #e9ecef; border-radius: 8px; padding: 20px; margin: 20px 0; text-align: center; }
    .license-key { font-family: monospace; font-size: 18px; color: #2563eb; word-break: break-all; }
    .steps { background: #fff; border: 1px solid #e9ecef; border-radius: 8px; padding: 20px; margin: 20px 0; }
    .steps ol { margin: 0; padding-left: 20px; }
    .steps li { margin: 10px 0; }
    .footer { margin-top: 30px; padding-top: 20px; border-top: 1px solid #e9ecef; font-size: 14px; color: #6b7280; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1 style="color: #1f2937; margin-bottom: 10px;">Thank you for purchasing Corpus Review!</h1>
    </div>

    <p>${greeting}</p>

    <p>Your license has been activated. Here's your license key:</p>

    <div class="license-box">
      <div class="license-key">${licenseKey}</div>
    </div>

    <div class="steps">
      <h3 style="margin-top: 0;">How to activate:</h3>
      <ol>
        <li>Open Corpus Review</li>
        <li>Click <strong>"Activate License"</strong></li>
        <li>Paste the license key above</li>
        <li>Click <strong>"Activate"</strong></li>
      </ol>
    </div>

    <p>Your license is valid for one year and can be activated on one machine. If you need to transfer it to a different machine, you can deactivate it first from the app settings.</p>

    <p>If you have any questions, just reply to this email.</p>

    <div class="footer">
      <p>Digital Extensions LLC<br>
      <a href="https://corpusreview.com">corpusreview.com</a></p>
    </div>
  </div>
</body>
</html>
      `,
      text: `${greeting}

Thank you for purchasing Corpus Review!

Your license key is:
${licenseKey}

How to activate:
1. Open Corpus Review
2. Click "Activate License"
3. Paste the license key above
4. Click "Activate"

Your license is valid for one year and can be activated on one machine.

If you have any questions, just reply to this email.

Digital Extensions LLC
https://corpusreview.com
      `,
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    console.error('Failed to send email:', error);
    throw new Error(`Failed to send email: ${response.status}`);
  }
}

// ============ Stripe Signature Verification ============

async function verifyStripeSignature(
  payload: string,
  signature: string,
  secret: string
): Promise<StripeEvent> {
  // Parse the signature header
  const parts = signature.split(',');
  const sigMap: Record<string, string> = {};

  for (const part of parts) {
    const [key, value] = part.split('=');
    sigMap[key] = value;
  }

  const timestamp = sigMap['t'];
  const v1Signature = sigMap['v1'];

  if (!timestamp || !v1Signature) {
    throw new Error('Invalid signature format');
  }

  // Check timestamp (reject if older than 5 minutes)
  const timestampAge = Math.floor(Date.now() / 1000) - parseInt(timestamp, 10);
  if (timestampAge > 300) {
    throw new Error('Signature timestamp too old');
  }

  // Compute expected signature
  const signedPayload = `${timestamp}.${payload}`;
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signatureBuffer = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(signedPayload)
  );

  const expectedSignature = Array.from(new Uint8Array(signatureBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  // Constant-time comparison
  if (!timingSafeEqual(v1Signature, expectedSignature)) {
    throw new Error('Signature mismatch');
  }

  return JSON.parse(payload);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}
