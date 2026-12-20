// Regression: Cloudflare Workers throw "Illegal invocation" if the global
// fetch is called as a method of another object (this.fetchFn(...)).
// Node does not, so this stub reproduces the Workers behaviour.

import { afterEach, describe, expect, it, vi } from "vitest";
import { MetaClient } from "../src/meta";
import { TelegramNotifier } from "../src/telegram";

function workersLikeFetch(body: unknown) {
  return function (this: unknown) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return Promise.resolve(Response.json(body));
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("default fetch works under Workers' binding rules", () => {
  it("MetaClient", async () => {
    vi.stubGlobal("fetch", workersLikeFetch({ id: "act_1", name: "A", currency: "NGN" }));
    await expect(new MetaClient("t").getAccountInfo("act_1")).resolves.toMatchObject({ name: "A" });
  });

  it("TelegramNotifier", async () => {
    vi.stubGlobal("fetch", workersLikeFetch({ ok: true }));
    await expect(new TelegramNotifier("bot-token").send("123", "hi")).resolves.toBeUndefined();
  });
});
