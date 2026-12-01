import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { withSmsOptOutFooter } from "../lib/notifications/smsFormatting";
import { twimlResponse } from "../lib/notifications/twilioWebhook";

async function main() {
  const require = createRequire(path.resolve("scripts/validate-sms-consent-provider-hooks.ts"));
  // Install before loading production modules so accidental default-DB imports fail closed.
  const loader = require("node:module") as {
    _load(id: string, parent: unknown, isMain: boolean): unknown;
  };
  const originalLoad = loader._load;
  const originalFetch = globalThis.fetch;
  let mockedFetchCalls = 0;
  loader._load = function (id, parent, isMain) {
    const normalized = id.replace(/\\/g, "/");
    if (normalized === "@/lib/prisma" || /(^|\/)prisma(?:\.[cm]?[jt]s)?$/.test(normalized) ||
        normalized === "pg" || normalized.startsWith("@prisma/adapter-")) {
      throw new Error("database_import_forbidden_in_provider_validation");
    }
    return originalLoad.call(this, id, parent, isMain);
  };
  globalThis.fetch = async () => { throw new Error("unmocked_fetch_forbidden"); };

  try {
    const { createDeliveryNotificationProvider, DeliveryNotificationProviderError } =
      require("../lib/notifications/deliveryNotificationProviders.ts") as
        typeof import("../lib/notifications/deliveryNotificationProviders");
    const { recordTwilioSmsOptOutFailure } = require("../lib/notifications/smsConsentSync.ts") as
      typeof import("../lib/notifications/smsConsentSync");
    const provider = createDeliveryNotificationProvider({
      NODE_ENV: "test",
      TWILIO_ACCOUNT_SID: "test-account",
      TWILIO_AUTH_TOKEN: "test-token",
      TWILIO_FROM_NUMBER: "+12025550100",
    });
    const input = {
      to: "+12025550101",
      body: "Mock SMS",
      statusCallbackUrl: "https://example.invalid/status",
    };
    function respond(body: string, status: number) {
      globalThis.fetch = async (url, init) => {
        mockedFetchCalls++;
        assert.equal(String(url), "https://api.twilio.com/2010-04-01/Accounts/test-account/Messages.json");
        assert.equal(init?.method, "POST");
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("To"), input.to);
        assert.equal(form.get("Body"), withSmsOptOutFooter(input.body));
        assert.equal(form.get("StatusCallback"), input.statusCallbackUrl);
        return new Response(body, { status });
      };
    }

    const cases: Array<[string, string]> = [
      [JSON.stringify({ code: 21610, message: "Recipient opted out" }), "21610"],
      [JSON.stringify({ code: "21610" }), "21610"],
      [JSON.stringify({ error_code: 21610 }), "21610"],
      [JSON.stringify({ code: 30003 }), "30003"],
      ["upstream gateway unavailable", "SEND_FAILED"],
      ["null", "SEND_FAILED"],
      [JSON.stringify({ code: { value: 21610 } }), "SEND_FAILED"],
      [JSON.stringify({ message: "21610 appears only in unstructured text" }), "SEND_FAILED"],
    ];
    let ignoredFailures = 0;
    for (const [body, expectedCode] of cases) {
      respond(body, 400);
      const previousCalls = mockedFetchCalls;
      let rejection: InstanceType<typeof DeliveryNotificationProviderError> | undefined;
      await assert.rejects(provider.sendSms(input), (error: unknown) => {
        assert.ok(error instanceof DeliveryNotificationProviderError);
        rejection = error;
        assert.equal(error.provider, "twilio");
        assert.equal(error.providerCode, expectedCode);
        assert.equal(error.httpStatus, 400);
        assert.equal(error.externalMessageId, null);
        return true;
      });
      assert.equal(mockedFetchCalls, previousCalls + 1);
      assert.ok(rejection);
      if (expectedCode !== "21610") {
        // No client: a non-21610 failure must not even resolve the default database.
        assert.deepEqual(await recordTwilioSmsOptOutFailure({
          phone: input.to,
          providerCode: rejection.providerCode,
          eventKey: `failure:mock-${ignoredFailures}`,
        }), { ignored: true });
        ignoredFailures++;
        assert.equal(mockedFetchCalls, previousCalls + 1);
      }
    }

    const terminalCases: Array<[Record<string, unknown>, string]> = [
      [{ sid: "SM-failed", status: "failed", error_code: 21610 }, "21610"],
      [{ sid: "SM-undelivered", status: "undelivered", error_code: "21610" }, "21610"],
      [{ sid: "SM-error", status: "queued", error_code: 21610 }, "21610"],
      [{ sid: "SM-status-only", status: "FAILED", error_code: null }, "FAILED"],
      [{ sid: "SM-other-error", status: "undelivered", error_code: 30003 }, "30003"],
    ];
    for (const [payload, expectedCode] of terminalCases) {
      respond(JSON.stringify(payload), 201);
      await assert.rejects(provider.sendSms(input), (error: unknown) => {
        assert.ok(error instanceof DeliveryNotificationProviderError);
        assert.equal(error.providerCode, expectedCode);
        assert.equal(error.httpStatus, 201);
        assert.equal(error.externalMessageId, payload.sid);
        assert.equal(error.deliveryFailed, true);
        return true;
      });
    }

    respond(JSON.stringify({ sid: "SM-mock", status: "queued" }), 201);
    const accepted = await provider.sendSms(input);
    assert.equal(accepted.externalMessageId, "SM-mock");
    assert.equal(accepted.providerCode, "queued");
    const networkError = new Error("mock_network_failure");
    globalThis.fetch = async () => { mockedFetchCalls++; throw networkError; };
    await assert.rejects(provider.sendSms(input), error => error === networkError);
    assert.equal(mockedFetchCalls, cases.length + terminalCases.length + 2);

    for (const body of ["Mock SMS", "Mock SMS Reply STOP to opt out.",
      "Mock SMS\n\nReply STOP to opt out.\n\nReply STOP to opt out."]) {
      input.body = body;
      respond(JSON.stringify({ sid: "SM-mock", status: "queued" }), 201);
      await provider.sendSms(input);
      const xml = await twimlResponse(body).text();
      assert(xml.endsWith("\n\nReply STOP to opt out.</Message></Response>"));
      assert.equal(xml.split("Reply STOP to opt out.").length - 1, 1);
    }
    for (const body of [null, undefined, "", "   "]) {
      assert.equal(await twimlResponse(body).text(), "<Response></Response>",
        "provider-managed STOP/START/HELP and empty replies remain silent");
    }
    const escapedReply = twimlResponse("MLD: A & B <order>", 500);
    assert.equal(escapedReply.status, 500);
    assert((await escapedReply.text()).includes("A &amp; B &lt;order&gt;\n\nReply STOP to opt out."));

    console.log(JSON.stringify({ ok: true, rejectionCases: cases.length, ignoredFailures,
      terminalSuccessResponseCases: terminalCases.length,
      successfulSendVerified: true, networkErrorPreserved: true, mockedFetchCalls,
      providerFooterCases: 3, twimlFooterCases: 3, emptyTwiMLPreserved: true,
      liveNetworkCalls: 0, databaseWrites: 0 }, null, 2));
  } finally {
    globalThis.fetch = originalFetch;
    loader._load = originalLoad;
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
