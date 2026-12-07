import type { Tool } from "../core/tool-scheduler/index.js";
import { imageLimitsFor, prepareImage } from "../services/prepare-image.js";
import { writeSessionMedia } from "../services/session-media.js";
import { resolvePathForExisting } from "./utils/context.js";
import { withFileAccess, type FileReadOptions } from "./utils/file-access.js";
import { getStringParam } from "./utils/params.js";
import { FILE_PATH_SCHEMA, readBoundedFile } from "./utils/text-files.js";

export function createViewImageTool(options: FileReadOptions = {}): Tool {
  return withFileAccess(
    {
      name: "view_image",
      description:
        "View a local PNG, JPEG, WebP or GIF, including an image snapshot from this session. Requires a model with vision. Animated images return the first frame. Use resize details internally unless the user asks.",
      parametersJsonSchema: {
        type: "object",
        properties: { file_path: FILE_PATH_SCHEMA },
        required: ["file_path"],
        additionalProperties: false,
      },
      source: "builtin",
      category: "readonly",
      annotations: { readOnlyHint: true },
      async execute(params, context) {
        if (context.mediaCapabilities?.image === "unsupported")
          throw new Error("The current model does not support image input.");
        const path = await resolvePathForExisting(
          context,
          getStringParam(params, "file_path"),
        );
        const identity = context.environment?.expectedReadIdentity?.(path);
        const bytes = await readBoundedFile(
          path,
          64 * 1024 * 1024,
          "Image input",
          context.signal,
          undefined,
          identity && { noFollow: true, expectedDeviceInode: identity },
        );
        const image = await prepareImage(
          bytes,
          imageLimitsFor(context.mediaProtocol),
        );
        context.signal.throwIfAborted();
        const snapshot = await writeSessionMedia(
          context.environment,
          image.bytes,
          image.mimeType,
        );
        return {
          output: [path, image.note].filter(Boolean).join("\n"),
          media: [snapshot],
        };
      },
    },
    "read",
    options,
  );
}
