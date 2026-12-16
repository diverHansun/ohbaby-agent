import { describe, expect, it } from "vitest";
import { modelConnectInputFromBody } from "./request-helpers.js";
import { createOpenApiDocument } from "../../app/openapi.js";

const connection = {
  provider: "fixture",
  model: "fixture",
  baseUrl: "https://fixture.test",
  interfaceProvider: "openai-compatible",
};

describe("model token override contract", () => {
  it("preserves explicit null clears and omitted values at the HTTP boundary", () => {
    expect(
      modelConnectInputFromBody({
        ...connection,
        contextWindowTokens: null,
        maxOutputTokens: null,
      }),
    ).toEqual({
      ...connection,
      contextWindowTokens: null,
      maxOutputTokens: null,
    });
    expect(modelConnectInputFromBody(connection)).toEqual(connection);
  });
  it.each([0, -1, 1.5, "", "100"])(
    "rejects malformed numeric override %j",
    (value) => {
      expect(
        modelConnectInputFromBody({
          ...connection,
          contextWindowTokens: value,
        }),
      ).toBeUndefined();
      expect(
        modelConnectInputFromBody({ ...connection, maxOutputTokens: value }),
      ).toBeUndefined();
    },
  );
  it("documents nullable patch/connect overrides and distinct effective read fields", () => {
    const document = createOpenApiDocument("test") as {
      components: {
        schemas: Record<
          string,
          { required?: string[]; properties: Record<string, unknown> }
        >;
      };
    };
    const schemas = document.components.schemas;
    expect(schemas.SettingsModelCreate.properties.contextWindowTokens).toEqual({
      type: "integer",
      minimum: 1,
    });
    expect(
      schemas.SettingsModelPatch.properties.contextWindowTokens,
    ).toMatchObject({ type: ["integer", "null"], minimum: 1 });
    expect(schemas.SettingsModelPatch.properties.maxOutputTokens).toMatchObject(
      { type: ["integer", "null"], minimum: 1 },
    );
    expect(
      schemas.ConnectModelInput.properties.contextWindowTokens,
    ).toMatchObject({ type: ["integer", "null"] });
    expect(schemas.SettingsModel.required).toEqual(
      expect.arrayContaining([
        "effectiveContextWindowTokens",
        "effectiveMaxOutputTokens",
        "contextDiscovery",
      ]),
    );
    expect(schemas.SettingsModel.required).not.toContain("contextWindowTokens");
    expect(schemas.ReasoningCapabilityView.properties).not.toHaveProperty(
      "stale",
    );
  });
});

describe("connect reasoning", () => {
  it("keeps a model-level reasoning change", () => {
    const reasoning = { enabled: false };
    expect(modelConnectInputFromBody({ ...connection, reasoning })).toEqual({
      ...connection,
      reasoning,
    });
  });

  it.each([
    null,
    { enabled: "false" },
    { effort: " OFF " },
    { wire: "openai" },
  ])("rejects invalid reasoning %j", (reasoning) => {
    expect(
      modelConnectInputFromBody({ ...connection, reasoning }),
    ).toBeUndefined();
  });

  it("documents optional, non-null connect reasoning", () => {
    const document = createOpenApiDocument("test");
    expect(document).toHaveProperty(
      "components.schemas.ConnectModelInput.properties.reasoning",
      { $ref: "#/components/schemas/ReasoningConfig" },
    );
  });

  it("documents the ignored session toggle on both prompt routes and session settings", () => {
    const document = createOpenApiDocument("test");
    for (const route of ["/v1/prompts", "/v1/prompts/images"]) {
      expect(document).toHaveProperty(
        [
          "paths",
          route,
          "post",
          "requestBody",
          "content",
          "application/json",
          "schema",
          "properties",
          "reasoning",
          "description",
        ],
        expect.stringContaining("enabled is ignored"),
      );
    }
    expect(document).toHaveProperty(
      ["paths", "/v1/sessions/{id}/reasoning", "patch", "description"],
      expect.stringContaining("enabled is ignored"),
    );
  });
});

it("documents paired Undo confirmation fields and a revision-only preview", () => {
  const document = createOpenApiDocument("test");
  const body = (suffix: string): string[] => [
    "paths",
    "/v1/sessions/{id}/rewind/undo" + suffix,
    "post",
    "requestBody",
    "content",
    "application/json",
    "schema",
  ];
  expect(document).toHaveProperty([...body(""), "dependentRequired"], {
    planHash: ["confirmed"],
    confirmed: ["planHash"],
  });
  expect(document).toHaveProperty(
    [...body("/preview"), "required"],
    ["revision"],
  );
  expect(document).toHaveProperty(
    [...body("/preview"), "additionalProperties"],
    false,
  );
});
