import { describe, expect, it } from "vitest";
import { remoteFailure } from "./diagnostics.js";
import {
  ExecError,
  validateHello,
  encodeFrame,
  FrameDecoder,
  ResponseState,
  SEND_BYTES,
  type Reply,
} from "./protocol.js";

function body(bytes: Uint8Array): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

describe("Exec wire frames", () => {
  it("accepts fragmented UTF-8 and multiple coalesced replies", () => {
    const decoder = new FrameDecoder();
    const frames: Reply[] = [];
    const message = { type: "result", id: 12, value: { path: "/π/猫" } };
    const encoded = encodeFrame(message);
    expect(encoded.readUInt32BE()).toBe(
      Buffer.byteLength(JSON.stringify(message)),
    );
    for (const byte of encoded) {
      decoder.push(Uint8Array.of(byte), (value) => {
        frames.push(value);
      });
    }
    decoder.push(
      Buffer.concat([encodeFrame({ type: "ping" }), encoded]),
      (value) => {
        frames.push(value);
      },
    );
    expect(frames).toEqual([message, { type: "ping" }, message]);
  });

  it("bounds outgoing frames including their headers, separately from the 1 MiB receive limit", () => {
    const value = { type: "result", id: 1, value: { content: "" } };
    const envelope = JSON.stringify(value).length;
    value.value.content = "x".repeat(SEND_BYTES - envelope - 4);
    expect(encodeFrame(value)).toHaveLength(SEND_BYTES);
    value.value.content += "x";
    expect(() => encodeFrame(value)).toThrow(/budget/);
    value.value.content = "x".repeat(1024 * 1024 - envelope);
    const decoder = new FrameDecoder();
    decoder.push(body(Buffer.from(JSON.stringify(value))), (reply) => {
      expect(reply).toEqual(value);
    });
    expect(() => {
      decoder.push(Buffer.from([0, 16, 0, 1]), () => undefined);
    }).toThrow();
  });

  it.each([
    Buffer.alloc(4),
    body(Buffer.from("{")),
    body(Buffer.from("[1]")),
    body(Buffer.from('{"type":"ping","id":2}')),
    body(Buffer.from([0x22, 0xff, 0x22])),
    encodeFrame({ type: "cancel", id: 2 }),
    encodeFrame({ type: "result", id: Number.MAX_SAFE_INTEGER + 1, value: {} }),
    encodeFrame({ type: "error", id: 0, code: "INVALID", message: "x" }),
    encodeFrame({ type: "event", id: 1, kind: "stdout", data: [] }),
  ])(
    "rejects malformed or wrong-direction replies without scanning for another header %#",
    (bad) => {
      const frames: Reply[] = [];
      expect(() => {
        new FrameDecoder().push(
          Buffer.concat([bad, encodeFrame({ type: "ping" })]),
          (frame) => {
            frames.push(frame);
          },
        );
      }).toThrow();
      expect(frames).toHaveLength(0);
    },
  );

  it("requires contiguous chunks, a complete version and a matching byte count", () => {
    const state = new ResponseState("fs.read", "bytes");
    state.event("fileChunk", { offset: 42, base64: "YQ==" });
    expect(() => {
      state.event("fileChunk", { offset: 42, base64: "YQ==" });
    }).toThrow();
    expect(() => {
      state.event("fileChunk", { offset: 43, base64: "YQ" });
    }).toThrow();
    const result = {
      startByte: 42,
      sizeBytes: 1,
      eof: true,
      version: ["1", "2", "43", "3", "4"],
    };
    expect(() => {
      state.result({ ...result, version: [1, 2, 43, 3, 4] });
    }).toThrow();
    expect(() => {
      state.result({ ...result, sizeBytes: 2 });
    }).toThrow();
    state.result(result);
  });

  it("checks command output and exit independently before the receipt", () => {
    const state = new ResponseState("exec", undefined);
    const exit = { exitCode: 1, signal: null };
    const value = {
      ...exit,
      cleanup: "confirmed",
      outputComplete: true,
      terminatedChildren: false,
    };
    state.event("outputClosed", { outputComplete: true });
    expect(() => {
      state.event("stdout", { base64: "YQ==" });
    }).toThrow();
    expect(() => {
      state.result(value);
    }).toThrow();
    state.event("exit", exit);
    expect(() => {
      state.event("exit", exit);
    }).toThrow();
    expect(() => {
      state.result({ ...value, exitCode: 0 });
    }).toThrow();
    state.result(value);
  });
});

it("keeps the workspace available without using an ambiguous scratch root", () => {
  const target = {
    executorVersion: "1",
    platform: "win32",
    arch: "x64",
  } as const;
  const info = {
    ...target,
    protocol: 1,
    home: "C:\\user",
    shellPath: null,
    caseSensitive: false,
    cleanupMode: "none",
    capabilities: [],
    heartbeatMs: 1000,
  };
  expect(validateHello(info, target).ohbabyHome).toBeUndefined();
  const ohbabyHome = "D:\\data dir";
  expect(
    validateHello({ ...info, ohbabyHome: ohbabyHome + "\\" }, target)
      .ohbabyHome,
  ).toBe(ohbabyHome);
  expect(validateHello({ ...info, ohbabyHome }, target).ohbabyHome).toBe(
    ohbabyHome,
  );
  for (const value of [
    "\\\\server\\share\\.ohbaby",
    "\\\\?\\UNC\\server\\share\\.ohbaby",
    "relative",
    "C:drive",
    "/wrong",
    "D:\\base\\..\\other",
    "D:\\x\0",
  ]) {
    expect(validateHello({ ...info, ohbabyHome: value }, target)).toEqual(info);
  }
  expect(() => validateHello({ ...info, ohbabyHome: 123 }, target)).toThrow();
});

describe("fs.readSnapshot receipts", () => {
  const receipt = {
    startByte: 0,
    sizeBytes: 6,
    scannedBytes: 6,
    stopReason: "eof",
  };
  function temperature(): ResponseState {
    const state = new ResponseState("fs.readSnapshot", undefined);
    state.event("fileChunk", { offset: 0, base64: "NDUw" });
    state.event("fileChunk", { offset: 3, base64: "MDAK" });
    return state;
  }
  it("does not use a static version to validate six dynamic bytes", () => {
    temperature().result(receipt);
    const empty = new ResponseState("fs.readSnapshot", undefined);
    empty.result({ ...receipt, sizeBytes: 0, scannedBytes: 0 });
    const partial = new ResponseState("fs.readSnapshot", undefined);
    partial.event("fileChunk", { offset: 10, base64: "YQo=" });
    partial.result({
      startByte: 10,
      sizeBytes: 2,
      scannedBytes: 20,
      stopReason: "lineLimit",
    });
    expect(() => {
      new ResponseState("fs.read", "lines").result(receipt);
    }).toThrow();
  });
  it.each([
    { startByte: 1 },
    { sizeBytes: 5 },
    { scannedBytes: 5 },
    { scannedBytes: 7 },
    { scannedBytes: 1.1 },
    { scannedBytes: 64 * 1024 * 1024 + 1, stopReason: "byteLimit" },
    { stopReason: "lineLimit" },
    { stopReason: "byteLimit" },
    { stopReason: "cancelled" },
    { version: ["0", "1", "6", "2", "3"] },
    { eof: true },
    { cursor: "a" },
  ])("rejects inconsistent snapshot receipt %#", (change) => {
    expect(() => {
      temperature().result({ ...receipt, ...change });
    }).toThrow();
  });
  it.each([
    { offset: -1, base64: "YQ==" },
    { offset: 64 * 1024 * 1024, base64: "YQ==" },
    { offset: 0, base64: "" },
    { offset: 0, base64: "YQ" },
    { offset: 0, base64: Buffer.alloc(50 * 1024 + 1).toString("base64") },
  ])("rejects invalid chunk %# before delivery", (data) => {
    expect(() => {
      new ResponseState("fs.readSnapshot", undefined).event("fileChunk", data);
    }).toThrow();
  });
  it("rejects gaps, duplicates and empty truncation", () => {
    for (const offset of [5, 7])
      expect(() => {
        temperature().event("fileChunk", { offset, base64: "YQ==" });
      }).toThrow();
    expect(() => {
      new ResponseState("fs.readSnapshot", undefined).result({
        ...receipt,
        sizeBytes: 0,
        stopReason: "lineLimit",
      });
    }).toThrow();
  });
});

it("S4 distinguishes an unsupported Windows parent from a missing executor capability", () => {
  const error = new ExecError("PARENT_IDENTITY_UNAVAILABLE", "private", true);
  const message = remoteFailure(error, "w1", "write", "execution");
  expect(message).toContain("local NTFS");
  expect(message).not.toMatch(/private|upgrade/iu);
});

it("S2 describes changed read targets without suggesting an edit", () => {
  const changed = new ExecError("VERSION_CONFLICT", "private", true);
  for (const name of ["read", "view_image", "list", "glob", "grep"]) {
    const message = remoteFailure(changed, "w1", name, "execution");
    expect(message).toContain("remote target changed");
    expect(message).not.toMatch(/private|editing/u);
  }
  expect(remoteFailure(changed, "w1", "edit", "execution")).toContain(
    "before editing",
  );
});

it("P3 accepts either the state of a resolved path or one failure", () => {
  const version = ["1", "2", "3", "4", "5"];
  const error = { code: "ENOENT", message: "gone", origin: "future" };
  const parse = (value: Record<string, unknown>): Record<string, unknown> => {
    new ResponseState("fs.pathStat", "targetPath").result(value);
    return value;
  };
  expect(parse({ path: "/a", kind: "file", version }).error).toBeUndefined();
  // An unknown origin is dropped instead of being trusted.
  expect(parse({ path: "/a", error }).error).toEqual({
    code: "ENOENT",
    message: "gone",
  });
  for (const value of [
    {},
    { path: "/a" },
    { path: "/a", kind: "file" },
    { path: "/a", version },
    { path: "/a", kind: "missing", version },
    { path: "/a", kind: "file", version: ["1"] },
    { path: "/a", kind: "file", version, error },
    { path: "/a", error: null },
    { path: "/a", error: { message: "no code" } },
    { error },
    { kind: "file", version },
  ])
    expect(() => parse(value)).toThrow();
  expect(() => {
    new ResponseState("fs.pathStat", "targetPath").event("fileChunk", {});
  }).toThrow();
});

it("P2 accepts one unambiguous result for every requested target", () => {
  const state = (): ResponseState =>
    new ResponseState("fs.targetPaths", undefined, 2);
  const error = { code: "EACCES", message: "denied", origin: "future" };
  state().result({ results: [{ path: "/a", extra: 1 }, { error }] });
  for (const results of [
    undefined,
    [],
    [{ path: "/a" }],
    [{ path: "/a" }, { path: "/b" }, { path: "/c" }],
    [{ path: "/a" }, {}],
    [{ path: "/a" }, { path: "/b", error }],
    [{ path: "/a" }, { path: 1 }],
    [{ path: "/a" }, { error: { message: "no code" } }],
  ])
    expect(() => {
      state().result({ results });
    }).toThrow();
  expect(() => {
    state().event("entries", {});
  }).toThrow();
});
