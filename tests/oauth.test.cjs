const assert = require("node:assert/strict");
const { createHash, webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

test("OAuth Connect sends an S256 challenge matching the token verifier", async () => {
  const origin = "https://mcp.example";
  const redirectUri = "https://extension.chromiumapp.org/oauth";
  let servers = [{ id: "server", url: `${origin}/mcp`, authMethod: "oauth" }];
  let handleMessage;
  let challenge;
  runInNewContext(readFileSync(join(__dirname, "../background.js"), "utf8"), {
    URL,
    URLSearchParams,
    TextEncoder,
    btoa,
    crypto: webcrypto,
    chrome: {
      runtime: { onMessage: { addListener: (listener) => { handleMessage = listener; } } },
      storage: {
        local: {
          get: async () => ({ servers: structuredClone(servers) }),
          set: async (value) => { servers = structuredClone(value.servers); },
        },
      },
      identity: {
        getRedirectURL: () => redirectUri,
        async launchWebAuthFlow({ url }) {
          const params = new URL(url).searchParams;
          challenge = params.get("code_challenge");
          if (!challenge || params.get("code_challenge_method") !== "S256") {
            throw new Error("Authorization page could not be loaded.");
          }
          const callback = new URL(redirectUri);
          callback.searchParams.set("state", params.get("state"));
          callback.searchParams.set("code", "test-code");
          return callback.href;
        },
      },
    },
    async fetch(url, options) {
      switch (new URL(url).pathname) {
        case "/.well-known/oauth-authorization-server":
          return Response.json({
            authorization_endpoint: `${origin}/oauth/authorize`,
            registration_endpoint: `${origin}/oauth/register`,
            token_endpoint: `${origin}/oauth/token`,
          });
        case "/oauth/register":
          return Response.json({ client_id: "test-client" });
        case "/oauth/token": {
          const verifier = options.body.get("code_verifier");
          assert.match(verifier, /^[A-Za-z0-9._~-]{43,128}$/);
          assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
          return Response.json({ access_token: "test-token" });
        }
        default:
          throw new Error(`Unexpected fetch: ${url}`);
      }
    },
  });

  const result = await new Promise((resolve) => {
    handleMessage({ type: "toolsmith:connect", serverId: "server" }, {}, resolve);
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(servers[0].oauth.accessToken, "test-token");
});
