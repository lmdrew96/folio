import { beforeAll, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { bearerToken, verifyClerkToken, websocketToken, type AuthConfig } from "./auth";

const config: AuthConfig = {
  issuer: "https://clerk.example.test",
  authorizedParties: ["https://folio.example.test"],
};

let privateKey: CryptoKey;
let keys: JWTVerifyGetKey;
let otherPrivateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }] });
  otherPrivateKey = (await generateKeyPair("RS256")).privateKey;
});

const sign = (
  claims: Record<string, unknown>,
  { key = privateKey, expiresIn = "60s" }: { key?: CryptoKey; expiresIn?: string } = {},
): Promise<string> =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);

describe("verifyClerkToken", () => {
  it("returns the user id for a valid token", async () => {
    const token = await sign({ sub: "user_1", iss: config.issuer, azp: "https://folio.example.test" });
    expect(await verifyClerkToken(token, config, keys)).toBe("user_1");
  });

  it("accepts a token without azp", async () => {
    const token = await sign({ sub: "user_1", iss: config.issuer });
    expect(await verifyClerkToken(token, config, keys)).toBe("user_1");
  });

  it("refuses a token minted by another origin", async () => {
    const token = await sign({ sub: "user_1", iss: config.issuer, azp: "https://evil.example.test" });
    expect(await verifyClerkToken(token, config, keys)).toBeNull();
  });

  it("refuses a token from another issuer", async () => {
    const token = await sign({ sub: "user_1", iss: "https://other.example.test" });
    expect(await verifyClerkToken(token, config, keys)).toBeNull();
  });

  it("refuses an expired token", async () => {
    const token = await sign({ sub: "user_1", iss: config.issuer }, { expiresIn: "-1m" });
    expect(await verifyClerkToken(token, config, keys)).toBeNull();
  });

  it("refuses a token signed with someone else's key", async () => {
    const token = await sign({ sub: "user_1", iss: config.issuer }, { key: otherPrivateKey });
    expect(await verifyClerkToken(token, config, keys)).toBeNull();
  });

  it("refuses garbage", async () => {
    expect(await verifyClerkToken("not-a-jwt", config, keys)).toBeNull();
  });

  it("refuses a token with no subject", async () => {
    const token = await sign({ iss: config.issuer });
    expect(await verifyClerkToken(token, config, keys)).toBeNull();
  });
});

describe("token extraction", () => {
  it("reads a bearer token", () => {
    const request = new Request("https://x.test", { headers: { Authorization: "Bearer abc.def.ghi" } });
    expect(bearerToken(request)).toBe("abc.def.ghi");
    expect(bearerToken(new Request("https://x.test"))).toBeNull();
  });

  it("reads the token from the folio subprotocol only", () => {
    const ok = new Request("https://x.test", { headers: { "Sec-WebSocket-Protocol": "folio, abc.def.ghi" } });
    expect(websocketToken(ok)).toBe("abc.def.ghi");
    const wrong = new Request("https://x.test", { headers: { "Sec-WebSocket-Protocol": "chat, abc.def.ghi" } });
    expect(websocketToken(wrong)).toBeNull();
    const bare = new Request("https://x.test", { headers: { "Sec-WebSocket-Protocol": "folio" } });
    expect(websocketToken(bare)).toBeNull();
  });
});
