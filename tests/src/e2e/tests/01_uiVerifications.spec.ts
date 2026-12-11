/* eslint-disable @typescript-eslint/no-floating-promises */
import test, { expect, type Page, type Request, type Response } from "@playwright/test";
import { getConfig } from "../setup/envConfig";
import { getConstants, getFaucetEnvPage } from "../setup/utils";
import { pino } from "pino";

const logger = pino({
  transport: {
    target: "pino-pretty",
  },
});

const DRIP_OUTCOME_TIMEOUT_MS = 30_000;

// Enough to tell the app from a proxy or CDN in front of it. Request headers are left out: the page
// sends the Turnstile bypass secret on every request.
const DIAGNOSTIC_RESPONSE_HEADERS = ["content-type", "server", "via", "cf-ray"];

const isDripPost = (request: Request): boolean =>
  request.method() === "POST" && new URL(request.url()).pathname.endsWith("/drips");

const describeResponse = async (response: Response) => {
  const headers = await response.allHeaders();
  const body = await response.text().catch((error: unknown) => `<unreadable: ${String(error)}>`);
  return {
    outcome: "response",
    status: response.status(),
    headers: Object.fromEntries(
      DIAGNOSTIC_RESPONSE_HEADERS.flatMap((name) =>
        headers[name] === undefined ? [] : [[name, headers[name]]],
      ),
    ),
    bodyStart: body.slice(0, 500),
  };
};

// The UI turns any drip response it cannot parse into one generic message, so the step's failure
// alone cannot say whether the faucet, a proxy in front of it, or the network answered. Record which.
const recordDripOutcome = (page: Page): Promise<object> =>
  Promise.race([
    page
      .waitForResponse((response) => isDripPost(response.request()), {
        timeout: DRIP_OUTCOME_TIMEOUT_MS,
      })
      .then(describeResponse),
    page
      .waitForEvent("requestfailed", {
        predicate: isDripPost,
        timeout: DRIP_OUTCOME_TIMEOUT_MS,
      })
      .then((request) => ({ outcome: "request failed", error: request.failure()?.errorText })),
  ]).catch((error: unknown) => ({ outcome: "no drip request observed", error: String(error) }));

test.describe("UI Verifications.", () => {
  test("Basic UI checks @PM-8163", async ({ page }) => {
    const envConfig = getConfig();
    const constants = getConstants(envConfig.networkId);

    const FAUCET_URL = envConfig.faucetUi;
    const WALLET_ADDRESS = envConfig.wallet.address;
    const faucet = await page.context().newPage();
    const faucetMainPage = getFaucetEnvPage(envConfig.networkId, faucet);
    faucet.setExtraHTTPHeaders({
      "x-turnstile-token": process.env.TURNSTILE_HEADER ?? "",
    });

    await faucet.goto(FAUCET_URL);

    await test.step("Request Tokens button is disabled by default", async () => {
      logger.info("Request tokens button is disabled by default");
      await expect(faucetMainPage.requestTokensButton).toBeDisabled();
    });

    await test.step("Request Tokens button is enabled only when Wallet Address is filled with captcha passed", async () => {
      logger.info("Request Tokens button is enabled only when Wallet Address is filled");
      await faucetMainPage.addressInput.fill(WALLET_ADDRESS);
      await expect(faucetMainPage.requestTokensButton).toBeEnabled({ timeout: 20_000 });
    });

    await test.step("Impossible to request funds for an invalid wallet address", async () => {
      logger.info("Impossible to request funds for an invalid wallet address");
      await faucet.reload();

      await expect(faucetMainPage.requestTokensButton).toHaveText(constants.BUTTON_LABEL_INITIAL);
      await expect(faucetMainPage.notificationText).not.toBeVisible();

      const dripOutcome = recordDripOutcome(faucet);
      await faucetMainPage.requestTokens("test");
      logger.info(await dripOutcome, "Drip request outcome for an invalid address");

      await expect(faucet.getByText(constants.ERROR_INVALID_ADDRESS)).toBeVisible({
        timeout: 30_000,
      });
    });

    await test.step("Social networks icons contain valid links", async () => {
      logger.info("Social networks icons contain valid links");
      const youtubeLink = await faucetMainPage.youtubeIcon.getAttribute("href");
      const xLink = await faucetMainPage.xIcon.getAttribute("href");
      const inLink = await faucetMainPage.inIcon.getAttribute("href");

      expect(youtubeLink).toBe(constants.LINK_YOUTUBE);
      expect(xLink).toBe(constants.LINK_X);
      expect(inLink).toBe(constants.LINK_IN);
    });
  });
});
