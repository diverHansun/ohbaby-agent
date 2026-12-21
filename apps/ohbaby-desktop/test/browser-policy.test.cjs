const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  address,
  allowedUrl,
  isRuntimePort,
  viewBounds,
} = require("../src/browser-policy.cjs");
const root = new URL("http://127.0.0.1:4096/");

test("web addresses and local previews normalize without a search provider", () => {
  for (const [input, expected] of [
    ["example.org/path?q=1", "https://example.org/path?q=1"],
    [" localhost:3000 ", "http://localhost:3000/"],
    ["localhost:443", "http://localhost:443/"],
    ["127.0.0.1:5000", "http://127.0.0.1:5000/"],
    ["[::1]:9000", "http://[::1]:9000/"],
    ["https://localhost:8000", "https://localhost:8000/"],
    ["http://some.test:8080/#preview", "http://some.test:8080/#preview"],
  ])
    assert.equal(address(input, root), expected);
});

test("reject protocols, embedded credentials, and all host aliases of the runtime port", () => {
  for (const value of [
    "file:///C:/data",
    "javascript:alert(1)",
    "data:text/html,hi",
    "chrome://settings",
    "https://name:pass@host/",
    "http://[::1]:4096/",
    "127.0.0.1:4096",
    "https://changed.test:4096/",
    "//example.org",
    "",
    null,
    {},
  ]) {
    assert.equal(address(value, root), null, String(value));
    assert.equal(allowedUrl(value, root), null, String(value));
  }
  assert.ok(isRuntimePort(new URL("ws://localhost:4096/secret"), root));
  const standard = new URL("http://127.0.0.1:80/");
  assert.ok(isRuntimePort(new URL("http://localhost/"), standard));
  assert.ok(isRuntimePort(new URL("ws://alias.test/"), standard));
  assert.ok(!isRuntimePort(new URL("https://example.org/"), standard));
});

test("native view scales, clamps to window bounds, and hides zero or invalid rectangles", () => {
  assert.deepEqual(
    viewBounds(
      { x: 100.2, y: 100, width: 800, height: 900 },
      1.25,
      [1000, 700],
    ),
    { x: 125, y: 125, width: 875, height: 575 },
  );
  assert.deepEqual(
    viewBounds({ x: -30, y: 80, width: 200, height: 100 }, 1, [1000, 700]),
    { x: 0, y: 80, width: 170, height: 100 },
  );
  for (const width of [0, -1, NaN, Infinity, "9"])
    assert.equal(
      viewBounds({ x: 100, y: 70, width, height: 100 }, 1, [1000, 700]),
      null,
    );
});
