const { chromium } = require('playwright');
const fs = require('fs');
const { setTimeout: sleep } = require('timers/promises');

// The attendance site sometimes freezes for a few minutes, at any step.
// Waits between tries, in seconds. Five tries cover roughly ten minutes.
const RETRY_WAITS = [30, 60, 120, 180];

class LoginRejectedError extends Error {}

// The site greys out the button as soon as it is clicked, before the server has
// saved anything. So reload the dashboard and trust only what the server sends back.
async function confirmClockedIn(page, dashboardUrl) {
  const attempts = 3;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await page.goto(dashboardUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.locator('#clock_in, #clock_out').first().waitFor({ state: 'visible', timeout: 15000 });

      const clockIn = page.locator('#clock_in');
      const canStillClockIn = (await clockIn.count()) > 0 && (await clockIn.isEnabled());
      if (!canStillClockIn) return true;

      console.log(`[clockin] Check ${attempt}/${attempts}: "#clock_in" is still active after reload.`);
    } catch (err) {
      console.log(`[clockin] Check ${attempt}/${attempts} could not read the dashboard: ${err.message.split('\n')[0]}`);
    }

    if (attempt < attempts) await page.waitForTimeout(3000);
  }

  return false;
}

async function logIn(page) {
  console.log('[clockin] Navigating to login page...');
  // 'domcontentloaded' so we don't get stuck on slow background scripts
  await page.goto('https://people.forthlogic.com/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('#email', { timeout: 20000 });

  console.log('[clockin] Submitting login form...');
  await page.fill('#email', process.env.WORK_EMAIL);
  await page.fill('#password', process.env.WORK_PASSWORD);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }),
    page.click('button[type="submit"]', { timeout: 30000 })
  ]);

  // Back on the login form means the site refused the details. Trying again could lock the account.
  if (await page.locator('#email').isVisible()) {
    throw new LoginRejectedError('The site did not accept the login. Check WORK_EMAIL and WORK_PASSWORD.');
  }
}

// One full try. It reads the button before clicking, so if an earlier click was
// saved but the site froze before answering, this try does not click again.
async function tryClockIn(page, progress) {
  await logIn(page);

  console.log('[clockin] Checking "#clock_in" button state...');
  await page.locator('#clock_in, #clock_out').first().waitFor({ state: 'visible', timeout: 20000 });
  const clockInButton = page.locator('#clock_in');
  const canClockIn = (await clockInButton.count()) > 0 && (await clockInButton.isEnabled());

  if (canClockIn) {
    console.log('[clockin] Button is active. Clicking "#clock_in" button...');
    const dashboardUrl = page.url();
    progress.clicked = true;
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => console.log('[clockin] No page change after the click, checking anyway...')),
      clockInButton.click({ timeout: 20000 })
    ]);

    console.log('[clockin] Reloading the dashboard to confirm...');
    if (!(await confirmClockedIn(page, dashboardUrl))) {
      throw new Error('Clicked "#clock_in" but the dashboard does not show you as clocked in.');
    }
  }

  console.log('[clockin] Taking verification screenshot...');
  await page.screenshot({ path: 'screenshot.png', fullPage: true });

  return progress.clicked ? 'SUCCESS' : 'ALREADY_CLOCKED_IN';
}

async function runClockIn() {
  console.log('[clockin] Launching stealth browser...');

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      // Spoof a legitimate desktop Chrome user agent at the browser level
      '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    ]
  });

  const tries = RETRY_WAITS.length + 1;
  const progress = { clicked: false };

  try {
    for (let attempt = 1; attempt <= tries; attempt++) {
      console.log(`[clockin] Try ${attempt}/${tries}`);

      // Fresh session each time, set up as a standard Windows 10 desktop
      const context = await browser.newContext({
        viewport: { width: 1280, height: 720 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        locale: 'en-US',
        timezoneId: 'Asia/Karachi'
      });

      try {
        const state = await tryClockIn(await context.newPage(), progress);
        console.log(`[clockin] Confirmed by the dashboard: ${state}`);
        if (process.env.GITHUB_OUTPUT) {
          fs.appendFileSync(process.env.GITHUB_OUTPUT, `CLOCKIN_STATE=${state}\n`);
        }
        return;
      } catch (err) {
        console.error(`[clockin] Try ${attempt}/${tries} failed:`, err);
        if (err instanceof LoginRejectedError || attempt === tries) throw err;
      } finally {
        await context.close();
      }

      const wait = RETRY_WAITS[attempt - 1];
      console.log(`[clockin] Waiting ${wait}s before trying again...`);
      await sleep(wait * 1000);
    }
  } finally {
    await browser.close();
  }
}

runClockIn().catch(() => {
  console.error('[clockin] Giving up. Please clock in by hand.');
  process.exitCode = 1;
});
