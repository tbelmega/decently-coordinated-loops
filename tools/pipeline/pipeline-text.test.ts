import { describe, expect, test } from "bun:test";
import { MAX_PART, parseHandling, redact, splitParts } from "./pipeline-text.ts";

describe("redact", () => {
  test.each([
    ["key AKIAABCDEFGHIJKLMNOP used", "key [redacted] used"],
    ["slack xoxb-1234-5678-abcdefghij here", "slack [redacted] here"],
    ["Authorization: Bearer abc.def-ghi_123456", "Authorization: [redacted]"],
    ["sent Bearer abc.def-ghi_123456 twice", "sent Bearer [redacted] twice"],
    ["password=hunter2 next", "password=[redacted]"],
    ["API_KEY: sk-live-abcdef", "API_KEY: [redacted]"],
    ["clone https://user:pa55@github.com/x/y", "clone https://[redacted]@github.com/x/y"],
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "token [redacted]"],
    ['{"password":"example-password-123","ok":1}', '{"password":[redacted]'],
    ['{"token": "synthetic-private-token"}', '{"token": [redacted]'],
    ["{'secret': 'a\\'b'}", "{'secret': [redacted]"],
    ['client_secret="x y z" rest', 'client_secret=[redacted]'],
    ["log https://example-token-123@ci.example/log", "log https://[redacted]@ci.example/log"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "[redacted]"],
  ])("%s", (input, output) => {
    expect(redact(input)).toBe(output);
  });

  test("leaves commit SHAs, test names and plain words alone", () => {
    const text = "expected 3 got 4 in booking.test.ts at 0123456789abcdef0123456789abcdef01234567; the token budget";
    expect(redact(text)).toBe(text);
  });
});

describe("splitParts", () => {
  test("a short text is one part with its marker", () => {
    expect(splitParts("hello", "m x")).toEqual(["hello\nm x"]);
  });

  test("a long text splits at paragraph boundaries into at most three parts, each within the limit", () => {
    const paragraph = "word ".repeat(300).trim();
    const text = Array.from({ length: 20 }, (_, i) => `${i}: ${paragraph}`).join("\n\n");
    const parts = splitParts(text, "pipeline-watch a-b handoff");
    expect(parts.length).toBe(3);
    parts.forEach((part, index) => {
      expect(part.length).toBeLessThanOrEqual(MAX_PART);
      expect(part.split("\n").at(-1)).toBe(`pipeline-watch a-b handoff ${index + 1}/3`);
    });
    expect(parts[2]).toContain("(summary shortened)");
    expect(parts[0]!.startsWith("0: word")).toBe(true);
  });

  test("a single overlong line is cut, not dropped", () => {
    const parts = splitParts("x".repeat(MAX_PART * 2), "m");
    expect(parts.length).toBe(3);
    expect(parts.every((part) => part.length <= MAX_PART)).toBe(true);
    expect(parts.join("").split("x").length - 1).toBe(MAX_PART * 2);
  });
});

describe("redact, shapes around the plain ones", () => {
  const cases: [string, string][] = [
    ["a prefixed env name", "DB_PASSWORD=LEAK"],
    ["a cloud secret key", "AWS_SECRET_ACCESS_KEY=LEAK"],
    ["a camel-case field", '{"accessToken":"LEAK"}'],
    ["a quoted value cut off before its end", 'password="LEAK cut off'],
    ["JSON escaped inside a string", '{\\"password\\":\\"LEAK\\"}'],
    ["a bare value with punctuation", "password=abc,LEAK"],
    ["a URL password containing @", "https://u:p@LEAK@host/x"],
    ["a private key block cut off before its end", "-----BEGIN PRIVATE KEY-----\nLEAK\ncut"],
    ["basic authorization", "Authorization: Basic LEAKLEAKLEAK"],
    ["another authorization scheme", "authorization: token LEAK"],
    ["a cookie", "Set-Cookie: session=LEAK; Path=/"],
    ["an escaped quote inside serialized JSON", JSON.stringify({ message: JSON.stringify({ password: 'prefix" LEAK' }) })],
    ["twice serialized JSON", JSON.stringify(JSON.stringify({ password: 'prefix" tail LEAK' }))],
    ["a quoted value over several lines", 'password="prefix\nLEAK\nLEAK" rest'],
    ["a quoted value over several lines, cut off", 'password="prefix\nLEAK'],
    ["a triple-quoted value", 'password = """\nLEAK\n"""'],
    ["a YAML block value", "password: |\n  LEAK\n\n  LEAK\nnext: ok"],
    ["a value on the next line", '"password":\n  "LEAK"'],
    ["a JSON value after CRLF", '{\r\n  "password":\r\n    "LEAK"\r\n}'],
    ["a bare value after CRLF", "password:\r\n  LEAK"],
    ["a value after blank lines", "password:\n\n  LEAK"],
    ["a value after CRLF blank lines", '"password":\r\n\r\n  "LEAK"'],
    ["a newline before the colon", '{\n  "password"\n  : "LEAK"\n}'],
    ["a CRLF before the colon", '{\r\n  "password"\r\n  : "LEAK"\r\n}'],
    ["a continued line", "password=abc\\\nLEAK"],
    ["a CRLF continued line", "password=abc\\\r\nLEAK"],
    ["a CRLF YAML block value", "password: |\r\n  LEAK\r\n\r\n  LEAK\r\nnext: ok"],
    ["a passphrase with spaces", "password: correct horse LEAK"],
    ["a command-line flag", "deploy --db-password LEAK --verbose"],
    ["a list", '"tokens": ["LEAK", "LEAK"]'],
    ["a list over several lines", '"tokens": [\n  "LEAK",\n  "LEAK"\n]'],
    ["a nested list over several lines", '"tokens": [\n  ["a"],\n  ["LEAK"]\n]'],
  ];
  for (const [name, text] of cases) test(name, () => expect(redact(text)).not.toContain("LEAK"));

  test("the lines around a credential stay", () => {
    expect(redact('before\npassword="x"\nafter')).toBe("before\npassword=[redacted]\nafter");
    expect(redact("token: |\n  x\n  y\nnext: ok")).toBe("token: [redacted]\nnext: ok");
  });

  test("redacting twice changes nothing more", () => {
    for (const [, text] of cases) expect(redact(redact(text))).toBe(redact(text));
  });

  test("words that only resemble a field stay", () => {
    for (const text of ["token_count 5", "the secret is out", "a basic misunderstanding", "passwordless: yes"]) expect(redact(text)).toBe(text);
  });
});

describe("parseHandling", () => {
  const item = (section: string) => `---\ntitle: x\n---\n\nBody.\n\n${section}\n\n## Log\n- 2026-12-11: Filed.\n`;

  test("fixing", () => {
    expect(parseHandling(item("## Pipeline handling\ndecision: fixing"))).toEqual({ decision: "fixing", summary: "" });
  });

  test("hand-off with its summary up to the next heading", () => {
    const parsed = parseHandling(item("## Pipeline handling\ndecision: handoff\n\nWhat failed: unit tests.\n\n```\nexpected 3\n```"));
    expect(parsed).toEqual({ decision: "handoff", summary: "What failed: unit tests.\n\n```\nexpected 3\n```" });
  });

  test("absent or malformed sections are null", () => {
    expect(parseHandling(item(""))).toBeNull();
    expect(parseHandling(item("## Pipeline handling\ndecision: maybe"))).toBeNull();
    expect(parseHandling(item("## Pipeline handling\n\ndecision: fixing"))).toBeNull();
  });
});
