import assert from "node:assert/strict";
import { onSignToken, screenPreviewUrl } from "../lib/onsign-embed.ts";

const embed = "https://app.onsign.tv/embed/saved-player_1/?fixture=1";
assert.equal(screenPreviewUrl(embed), embed);
assert.equal(onSignToken(embed), "saved-player_1");
assert.equal(screenPreviewUrl("https://other-provider.example/preview"), "https://other-provider.example/preview");
for (const link of [
  null, "invalid", "javascript:alert(1)", "http://app.onsign.tv/embed/token",
  "https://name:password@app.onsign.tv/embed/token", "https://app.onsign.tv:8443/embed/token",
  "wss://app.onsign.tv/livews", "https://app.onsign.tv/livews", "https://app.onsign.tv./livews",
  "https://api.onsign.tv/livews", "https://app.onsign.tv/embed/", "https://app.onsign.tv/embed/abc/extra",
]) assert.equal(screenPreviewUrl(link), null);
assert.equal(onSignToken("https://app.onsign.tv.example/embed/token"), null);
console.log("PASS unchanged public OnSign embed URLs, other HTTPS providers and blocked direct endpoints.");
