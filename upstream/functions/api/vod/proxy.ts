import {
  buildForbiddenResponse,
  evaluateSameOriginGuard,
  isAllowedOrigin,
} from "../../_shared/apiGuard";
import { handleVodProxyRequest } from "../../_shared/vodProxy";
import {
  canFallbackToVodProxySignature,
  getVodProxySigningSecret,
  verifyVodProxySignature,
} from "../../_shared/vodProxySign";

export const onRequestGet: PagesFunction = async (context) => {
  const reqUrl = new URL(context.request.url);
  const manifestOnlyEnforced = true;
  const signingSecret = getVodProxySigningSecret(
    context.env as Record<string, any>
  );
  const preAuth = (context.data as Record<string, any> | undefined)
    ?.vodProxyAuth as { allowedCorsOrigin?: string; verified?: boolean } | undefined;

  let allowedCorsOrigin = preAuth?.allowedCorsOrigin || reqUrl.origin;
  if (!preAuth?.verified) {
    const fetchDest = (context.request.headers.get("Sec-Fetch-Dest") || "").toLowerCase();
    const fetchMode = (context.request.headers.get("Sec-Fetch-Mode") || "").toLowerCase();
    const guard = evaluateSameOriginGuard(context.request, reqUrl, true);
    if (!guard.allowed) {
      if (
        !canFallbackToVodProxySignature(context.request, reqUrl, isAllowedOrigin)
      ) {
        return buildForbiddenResponse(reqUrl, "guard-forbidden");
      }
      allowedCorsOrigin = reqUrl.origin;
    } else {
      allowedCorsOrigin = guard.corsOrigin;
    }

    if (fetchDest === "document" || fetchMode === "navigate") {
      const navErr = buildForbiddenResponse(
        reqUrl,
        "document-navigation-forbidden",
        allowedCorsOrigin
      );
      navErr.headers.set("X-Content-Type-Options", "nosniff");
      navErr.headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
      return navErr;
    }

    if (signingSecret) {
      const signedOk = await verifyVodProxySignature(
        reqUrl,
        signingSecret,
        manifestOnlyEnforced
      );
      if (!signedOk) {
        return buildForbiddenResponse(reqUrl, "guard-forbidden", allowedCorsOrigin);
      }
    } else if (!guard.allowed) {
      return buildForbiddenResponse(reqUrl, "guard-forbidden", allowedCorsOrigin);
    }
  }

  return handleVodProxyRequest({
    targetUrl: reqUrl.searchParams.get("url") || "",
    reqOrigin: reqUrl.origin,
    allowedCorsOrigin,
    rangeHeader: context.request.headers.get("Range"),
    mode: "manifest",
    manifestOnlyEnforced,
    signingSecret,
  });
};
