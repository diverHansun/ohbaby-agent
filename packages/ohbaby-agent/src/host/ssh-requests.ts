import { z } from "zod";
import {
  isUiWorkspaceSelection,
  type UiWorkspaceSelection,
  type UiSshRequest,
} from "ohbaby-sdk";
const id = z.string().min(1).max(2048);
const operationId = id;
const sessionId = id;
const directory = z.string().min(1).max(32768);
const target = {
  host: z.string().min(1).max(512),
  user: z.string().min(1).max(512).optional(),
  port: z.number().int().min(1).max(65535).optional(),
};
const password = z
  .string()
  .min(1)
  .max(1023)
  .refine((s) => Buffer.byteLength(s) <= 1023 && !/[\r\n\0]/.test(s))
  .optional();
const login = { password, rememberPassword: z.boolean().optional() };
const edit = {
  sessionId,
  accessVersion: z.number().int().nonnegative().safe(),
};
const browse = {
  action: z.literal("browse"),
  directory: directory.optional(),
  ...login,
};
const draft = { ...browse, draftId: id, deviceId: id.optional() };
const watch = {
  action: z.literal("watch"),
  retry: z.literal(true).optional(),
  revision: z.number().int().nonnegative().safe().optional(),
};
const request = z.union([
  z.object({ ...watch, sessionId }).strict(),
  z.object({ ...watch, terminalDraftId: id }).strict(),
  z
    .object({
      ...watch,
      draft: z.custom<UiWorkspaceSelection>(isUiWorkspaceSelection),
    })
    .strict(),
  z.object({ action: z.enum(["list", "aliases"]) }).strict(),
  z
    .object({ action: z.literal("setHidden"), id, hidden: z.boolean() })
    .strict(),
  z
    .object({
      action: z.literal("save"),
      ...target,
      id: id.optional(),
    })
    .strict(),
  z.object({ action: z.enum(["delete", "forgetPassword"]), id }).strict(),
  z
    .object({
      action: z.literal("test"),
      ...target,
      ...login,
    })
    .strict(),
  z.object({ action: z.literal("login"), sessionId, ...login }).strict(),
  z.object({ ...draft, ...target }).strict(),
  z.object({ ...draft, groupId: id }).strict(),
  z.object({ ...browse, sessionId }).strict(),
  z
    .object({
      action: z.literal("continue"),
      operationId,
      trust: z.literal(true).optional(),
      ...login,
    })
    .strict(),
  z
    .object({
      action: z.enum(["listDirectory", "confirm"]),
      operationId,
      directory,
    })
    .strict(),
  z.object({ action: z.literal("cancel"), operationId }).strict(),
  z.object({ action: z.literal("restoreAccess"), ...edit }).strict(),
  z
    .object({
      action: z.literal("update"),
      ...edit,
      expectedIds: z.array(id),
      directories: z.array(
        z.union([
          z.object({ id }).strict(),
          z.object({ selectionId: id }).strict(),
        ]),
      ),
    })
    .strict(),
]);
export class SshRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly stage: "workspace" | "browse" = "workspace",
  ) {
    super(message);
  }
}
export function parseSshRequest(body: unknown): UiSshRequest {
  const parsed = request.safeParse(body);
  if (!parsed.success)
    throw new SshRequestError("INVALID_SSH_REQUEST", "Invalid SSH request");
  return parsed.data;
}
