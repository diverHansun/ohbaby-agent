import {
  modelProfileRouteKey,
  UNKNOWN_MEDIA_CAPABILITIES,
  type MediaCapabilities,
  type ModelOrigin,
} from "ohbaby-llm";

export type MediaKind = keyof MediaCapabilities;

export interface MediaRejectionStore {
  record(origin: ModelOrigin, kind: MediaKind): void;
  effectiveCapabilities(
    origin: ModelOrigin | undefined,
    declared: MediaCapabilities | undefined,
  ): MediaCapabilities | undefined;
}

function routeKey(origin: ModelOrigin): string {
  return modelProfileRouteKey(
    {
      model: origin.model,
      interfaceProvider: origin.protocol,
      baseUrl: origin.endpoint,
    },
    origin.provider,
  );
}

export function createMediaRejectionStore(): MediaRejectionStore {
  const routes = new Map<string, Set<MediaKind>>();
  return {
    record(origin, kind): void {
      const key = routeKey(origin);
      const rejected = routes.get(key) ?? new Set<MediaKind>();
      rejected.add(kind);
      routes.set(key, rejected);
    },
    effectiveCapabilities(origin, declared): MediaCapabilities | undefined {
      const rejected = origin && routes.get(routeKey(origin));
      if (!rejected) return declared;
      const effective = { ...(declared ?? UNKNOWN_MEDIA_CAPABILITIES) };
      for (const kind of rejected) {
        if (effective[kind] === "unknown") effective[kind] = "unsupported";
      }
      return effective;
    },
  };
}
