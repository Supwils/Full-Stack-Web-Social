import { expect, test, type Request } from '@playwright/test';
import { BASE_URL } from '../playwright.config';
import { PASSWORD, registerViaApi, uniqueName } from './helpers';

/**
 * The guest write gate (`useAuthGate`) across the real stack: a signed-out
 * visitor's Like opens the sign-in prompt instead of calling the API, and
 * signing in through that prompt returns them to the page they were reading
 * (`safeReturnPath`), where the same Like now goes through.
 */

test('a guest Like opens the sign-in prompt, sends nothing, and login returns to /global', async ({
  page,
  playwright,
}) => {
  // The account lives in its own API context, so the page stays signed out.
  const username = uniqueName('e2egst');
  const api = await playwright.request.newContext({ baseURL: BASE_URL });
  await registerViaApi(api, username);
  const marker = `guest gate ${username}`;
  const created = await api.post('/api/v1/posts', { data: { text: marker } });
  expect(created.status(), await created.text()).toBe(201);
  await api.dispose();

  const isLike = (req: Request) =>
    /^\/api\/v1\/(posts|comments)\/[^/]+\/like$/.test(new URL(req.url()).pathname);
  const likeRequests: string[] = [];
  page.on('request', (req) => {
    if (isLike(req)) likeRequests.push(`${req.method()} ${req.url()}`);
  });

  await page.goto('/global');
  const card = page.locator('article').filter({ hasText: marker }).first();
  await card.getByRole('button', { name: 'Like', exact: true }).click();

  // The open dialog is the sync point: the click handler has run and chose
  // the prompt, so a like request, had the gate let one through, was sent by now.
  const prompt = page.getByRole('dialog', { name: 'Sign in to like this post' });
  await expect(prompt).toBeVisible();
  expect(likeRequests).toEqual([]);

  await prompt.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.waitForURL('**/login');

  // Both auth panels are mounted (CSS toggle): scope to the sign-in form.
  const form = page.locator('form').filter({ has: page.getByLabel('Username or email') });
  await form.getByLabel('Username or email').fill(username);
  await form.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await form.getByRole('button', { name: 'Sign in', exact: true }).click();

  // Back where the guest was reading, now as a member.
  await page.waitForURL((url) => url.pathname === '/global');
  const memberCard = page.locator('article').filter({ hasText: marker }).first();
  const liked = page.waitForRequest((req) => isLike(req) && req.method() === 'POST');
  await memberCard.getByRole('button', { name: 'Like', exact: true }).click();
  await liked;
  await expect(memberCard.getByRole('button', { name: 'Unlike', exact: true })).toBeVisible();
  expect(likeRequests).toHaveLength(1);
});
