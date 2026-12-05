import { describe, expect, test } from "bun:test";
import { dkimAligned, domainOf, identityKey, normaliseListId, normaliseSubject, parseHeaderBlock, parseUnsubscribe } from "../src/core/headers.ts";
import { GmailMessageId } from "../src/core/types.ts";

describe("parseHeaderBlock", () => {
  test("unfolds continuation lines and keeps repeated headers in order", () => {
    const h = parseHeaderBlock("List-Id: Shop\r\n <shop.example>\r\nAuthentication-Results: top; dkim=pass\r\nAuthentication-Results: forged\r\n\r\n");
    expect(h.get("list-id")).toEqual(["Shop <shop.example>"]);
    expect(h.get("authentication-results")).toEqual(["top; dkim=pass", "forged"]);
  });
});

describe("parseUnsubscribe", () => {
  test("one-click needs both an https target and the Post header", () => {
    expect(parseUnsubscribe("<https://a.example/u>, <mailto:u@a.example>", "List-Unsubscribe=One-Click")).toEqual({ oneClick: true, web: true, mailto: true });
    expect(parseUnsubscribe("<https://a.example/u>", null)).toEqual({ oneClick: false, web: true, mailto: false });
    expect(parseUnsubscribe("<mailto:u@a.example>", "List-Unsubscribe=One-Click")).toEqual({ oneClick: false, web: false, mailto: true });
    expect(parseUnsubscribe("<http://a.example/u>", "List-Unsubscribe=One-Click")).toEqual({ oneClick: false, web: true, mailto: false });
  });
  test("no header, no methods", () => {
    expect(parseUnsubscribe(null, null)).toEqual({ oneClick: false, web: false, mailto: false });
  });
});

describe("dkimAligned", () => {
  const pass = (d: string) => `mx.test.example; dkim=pass header.d=${d} header.s=s1; spf=pass`;
  test("pass with the From domain is aligned", () => expect(dkimAligned(pass("shop.example"), "shop.example")).toBe(true));
  test("a subdomain either way is aligned", () => {
    expect(dkimAligned(pass("shop.example"), "news.shop.example")).toBe(true);
    expect(dkimAligned(pass("mail.shop.example"), "shop.example")).toBe(true);
  });
  test("pass for another domain is not aligned", () => expect(dkimAligned(pass("mailer-esp.example"), "bakery.example")).toBe(false));
  test("a domain that only ends the same is not aligned", () => expect(dkimAligned(pass("shop.example"), "notshop.example")).toBe(false));
  test("fail, none and missing are not aligned", () => {
    expect(dkimAligned("mx; dkim=fail header.d=shop.example", "shop.example")).toBe(false);
    expect(dkimAligned("mx; dkim=none; spf=fail", "shop.example")).toBe(false);
    expect(dkimAligned(null, "shop.example")).toBe(false);
  });
  test("header.i is used when header.d is absent", () => expect(dkimAligned("mx; dkim=pass header.i=@shop.example", "shop.example")).toBe(true));
});

test("normaliseSubject groups a series", () => {
  expect(normaliseSubject("Re: Fwd: Tech Digest #12:  what happened")).toBe("tech digest ##: what happened");
  expect(normaliseSubject("Tech Digest #7: what happened")).toBe("tech digest ##: what happened");
  expect(normaliseSubject("Odp: Zniżka 20%")).toBe("zniżka #%");
  expect(normaliseSubject("   ")).toBeNull();
  expect(normaliseSubject(null)).toBeNull();
});

test("normaliseListId, domainOf", () => {
  expect(normaliseListId("Shop Weekly <Shop.List.Example>")).toBe("shop.list.example");
  expect(normaliseListId("<project.codehost.example>")).toBe("project.codehost.example");
  expect(normaliseListId(null)).toBeNull();
  expect(domainOf("News@Shop.Example")).toBe("shop.example");
  expect(domainOf("broken")).toBeNull();
});

test("identityKey prefers the Gmail id", () => {
  expect(identityKey(GmailMessageId("123"), "INBOX", "9", 4)).toBe("gm:123");
  expect(identityKey(null, "INBOX", "9", 4)).toBe("uid:INBOX:9:4");
});

describe("dkimAligned reads structure, not text", () => {
  const bank = "bank.example";
  test("a comment containing ';' does not hide the result (OpenDKIM format)", () => {
    expect(dkimAligned("mail.example.org; dkim=pass (2048-bit key; unprotected) header.d=shop.example header.i=@shop.example header.a=rsa-sha256", "shop.example")).toBe(true);
  });
  test("spaces around '=' are allowed", () => expect(dkimAligned("mx; dkim = pass header.d = bank.example", bank)).toBe(true));
  test("a signer domain is never read as a prefix of a longer one", () => {
    expect(dkimAligned("mx; dkim=pass header.d=bank.example_evil.attacker.example", bank)).toBe(false);
    expect(dkimAligned("mx; dkim=pass header.d=bank.exampleé.attacker.example", bank)).toBe(false);
  });
  test("header.i uses the last '@'", () => {
    expect(dkimAligned('mx; dkim=pass header.i="x@bank.example"@attacker.example', bank)).toBe(false);
    expect(dkimAligned("mx; dkim=pass header.i=x@bank.example@attacker.example", bank)).toBe(false);
  });
  test("a result inside a quoted string or a comment is not a result", () => {
    expect(dkimAligned('mx; spf=pass smtp.mailfrom="a; dkim=pass header.d=bank.example"@attacker.example; dkim=none', bank)).toBe(false);
    expect(dkimAligned("mx; dkim=fail (bad sig; dkim=pass header.d=bank.example) header.d=attacker.example", bank)).toBe(false);
  });
  test("header.d inside a comment, a reason or another property name does not count", () => {
    expect(dkimAligned("mx; dkim=pass (header.d=bank.example) header.d=attacker.example", bank)).toBe(false);
    expect(dkimAligned('mx; dkim=pass reason="header.d=bank.example" header.d=attacker.example', bank)).toBe(false);
    expect(dkimAligned("mx; dkim=pass x-header.d=bank.example header.d=attacker.example", bank)).toBe(false);
  });
  test("header.d wins over header.i", () => expect(dkimAligned("mx; dkim=pass header.i=@bank.example header.d=attacker.example", bank)).toBe(false));
  test("a single-label signer never aligns", () => expect(dkimAligned("mx; dkim=pass header.d=com", "bank.com")).toBe(false));
  test("a trailing dot is the same domain", () => expect(dkimAligned("mx; dkim=pass header.d=bank.example.", bank)).toBe(true));
  test("a malformed header is trusted for nothing", () => expect(dkimAligned('mx; dkim=pass header.d=bank.example (unclosed', bank)).toBe(false));
  test("any passing aligned signature among several is enough", () => {
    expect(dkimAligned("mx; dkim=pass header.d=esp.example; dkim=pass header.d=bank.example; spf=fail", bank)).toBe(true);
  });
});
