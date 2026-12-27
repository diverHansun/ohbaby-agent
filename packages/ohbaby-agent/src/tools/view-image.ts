import type { Tool } from "../core/tool-scheduler/index.js";
import { isLinuxSystemPath } from "../execution/snapshot.js";
import { imageLimitsFor, prepareImage } from "../services/prepare-image.js";
import { writeSessionMedia } from "../services/session-media.js";
import { requireEnvironment } from "./utils/context.js";
import { withFileAccess, type FileReadOptions } from "./utils/file-access.js";
import { getStringParam } from "./utils/params.js";
import { FILE_PATH_SCHEMA } from "./utils/text-files.js";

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
        const environment = requireEnvironment(context);
        const path = await environment.resolvePathForExisting(
          getStringParam(params, "file_path"),
        );
        if (
          isLinuxSystemPath(
            environment.platform ??
              (environment.fs.id === "local" ? process.platform : ""),
            path,
          )
        )
          throw new Error("ViewImage cannot read Linux system files.");
        const identity =
          environment.expectedReadIdentity?.(path) ??
          environment.approvedRead?.identity;
        const bytes = await environment.fs.readBounded({
          filePath: path,
          limit: 64 * 1024 * 1024,
          label: "Image input",
          signal: context.signal,
          ...(identity && { noFollow: true, expectedDeviceInode: identity }),
        });
        const image = await prepareImage(
          Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          imageLimitsFor(context.mediaProtocol),
        );
        context.signal.throwIfAborted();
        const snapshot = await writeSessionMedia(
          environment,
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
