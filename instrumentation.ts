import * as Sentry from '@sentry/nextjs';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
    // Routes load lib/ on their first request, and Next keeps serving when
    // register() throws, so bad config (PAUBOX_API_BASE_URL, half of sign-in) must exit here.
    await Promise.all([
      import('./lib/paubox-api'),
      import('./lib/paubox-sign-in').then((m) => m.checkSignInEnv()),
      import('./lib/vercel').then((m) => m.checkVercelEnv()),
    ]).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

export const onRequestError = Sentry.captureRequestError;
