import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import {
  SHARE_VIEW_INLINE_IMAGE_MIMES,
  type SharedViewAssetMetaDto,
  type SharedViewReadResult,
  type ShareViewAssetRef,
} from "../shared/share-view";
import { cloudBridge } from "../web/cloud-bridge";
import { WebAuthGate } from "../web/WebAuthGate";
import { ShareViewerContent } from "./ShareViewerContent";

export { ShareViewerContent } from "./ShareViewerContent";

export type ParsedShareRoute =
  | { kind: "public"; publicToken: string }
  | { kind: "space"; spaceId: string; shareId: string }
  | { kind: "invalid" };

export function parseShareRoute(pathname: string): ParsedShareRoute {
  const clean = pathname.replace(/\/+$/, "");
  const pubMatch = /^\/share\/([a-zA-Z0-9_-]{8,128})$/.exec(clean);
  if (pubMatch) {
    return { kind: "public", publicToken: decodeURIComponent(pubMatch[1]!) };
  }
  const spaceMatch = /^\/s\/([^/]+)\/share\/([a-zA-Z0-9_-]{4,128})$/.exec(clean);
  if (spaceMatch) {
    return {
      kind: "space",
      spaceId: decodeURIComponent(spaceMatch[1]!),
      shareId: decodeURIComponent(spaceMatch[2]!),
    };
  }
  return { kind: "invalid" };
}

export function ShareViewerApp() {
  const { tr } = useI18n();
  const route = useMemo(() => parseShareRoute(window.location.pathname), []);
  const bridgeSnap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);

  const [loading, setLoading] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [errorState, setErrorState] = useState<{ status: number; message: string } | null>(null);
  const [shareData, setShareData] = useState<SharedViewReadResult | null>(null);
  const [assetUrlById, setAssetUrlById] = useState<Map<string, string>>(() => new Map());

  // Initialize cloud bridge only when viewing a team snapshot
  useEffect(() => {
    if (route.kind === "space") {
      void cloudBridge.init();
    }
  }, [route.kind]);

  // Load snapshot JSON
  useEffect(() => {
    if (route.kind === "invalid") {
      setLoading(false);
      setErrorState({ status: 404, message: tr("分享链接格式无效。", "Invalid share URL.") });
      return;
    }

    let cancelled = false;
    setLoading(true);
    setErrorState(null);

    void (async () => {
      try {
        if (route.kind === "public") {
          const res = await fetch(`/v1/shares/public/${encodeURIComponent(route.publicToken)}`, {
            headers: { Accept: "application/json" },
          });
          const json = (await res.json().catch(() => ({}))) as Partial<SharedViewReadResult> & { message?: string };
          if (cancelled) return;
          if (!res.ok || !json.share || !json.payload) {
            setShareData(null);
            setErrorState({
              status: res.status,
              message: json.message || tr("该分享快照不存在、已撤回或已过期。", "This shared snapshot was not found, revoked, or expired."),
            });
            return;
          }
          setShareData({
            share: json.share,
            payload: json.payload,
            assets: json.assets ?? [],
          });
          document.title = `${json.share.title} · Keyline`;
          return;
        }

        // Team (space) share requires authenticated cloud session
        if (!bridgeSnap.session) {
          setAuthRequired(true);
          setShareData(null);
          setLoading(false);
          return;
        }
        setAuthRequired(false);
        try {
          const res = await cloudBridge.authedJson<SharedViewReadResult & { ok?: boolean }>(
            `/v1/spaces/${encodeURIComponent(route.spaceId)}/shares/${encodeURIComponent(route.shareId)}`,
          );
          if (cancelled) return;
          setShareData({
            share: res.share,
            payload: res.payload,
            assets: res.assets ?? [],
          });
          document.title = `${res.share.title} · Keyline`;
        } catch (err) {
          if (cancelled) return;
          const status = (err as { status?: number } | null)?.status ?? 500;
          if (status === 401) {
            setAuthRequired(true);
            setShareData(null);
            return;
          }
          setShareData(null);
          setErrorState({
            status,
            message: err instanceof Error ? err.message : tr("团队共享视图不存在或您暂无权限查看。", "Shared view not found or access denied."),
          });
        }
      } catch (err) {
        if (cancelled) return;
        setErrorState({
          status: 500,
          message: err instanceof Error ? err.message : tr("加载分享快照失败。", "Failed to load shared snapshot."),
        });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [route, bridgeSnap.session?.user.id, tr]);

  // Resolve asset URLs (public uses direct URL; private team shares fetch authenticated blobs for inline images)
  useEffect(() => {
    const assets: SharedViewAssetMetaDto[] = shareData?.assets ?? [];
    if (assets.length === 0) {
      setAssetUrlById(new Map());
      return;
    }

    if (route.kind === "public") {
      const next = new Map<string, string>();
      for (const a of assets) next.set(a.assetId, a.url);
      setAssetUrlById(next);
      return;
    }

    // Team share: fetch image assets with Bearer token -> object URLs so <img> tags render seamlessly
    let cancelled = false;
    const createdBlobUrls: string[] = [];
    const token = bridgeSnap.session?.accessToken;
    const next = new Map<string, string>();
    for (const a of assets) next.set(a.assetId, a.url);
    setAssetUrlById(new Map(next));

    if (!token) return;

    void Promise.all(
      assets
        .filter((a) => SHARE_VIEW_INLINE_IMAGE_MIMES.has(a.mimeType))
        .map(async (a) => {
          try {
            const resp = await fetch(a.url, {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (!resp.ok || cancelled) return;
            const blob = await resp.blob();
            if (cancelled) return;
            const objUrl = URL.createObjectURL(blob);
            createdBlobUrls.push(objUrl);
            next.set(a.assetId, objUrl);
          } catch {
            // Keep fallback URL
          }
        }),
    ).then(() => {
      if (!cancelled) setAssetUrlById(new Map(next));
    });

    return () => {
      cancelled = true;
      for (const u of createdBlobUrls) URL.revokeObjectURL(u);
    };
  }, [shareData, route.kind, bridgeSnap.session?.accessToken]);

  // Apply author theme hint once on initial load if user hasn't explicitly toggled
  useEffect(() => {
    const hint = shareData?.payload.themeHint?.appearance;
    if (hint === "dark" || hint === "light") {
      document.documentElement.dataset.keylineAppearance = hint;
    }
  }, [shareData?.payload.themeHint?.appearance]);

  const handleDownloadAsset = useCallback((asset: ShareViewAssetRef) => {
    const meta = shareData?.assets.find((a) => a.assetId === asset.assetId);
    const rawUrl = meta?.url ?? assetUrlById.get(asset.assetId);
    if (!rawUrl) return;

    if (route.kind === "public") {
      const a = document.createElement("a");
      a.href = rawUrl;
      a.download = asset.name;
      a.rel = "noopener noreferrer";
      a.click();
      return;
    }

    const token = bridgeSnap.session?.accessToken;
    if (!token) return;
    void fetch(rawUrl, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => {
        if (!res.ok) throw new Error("download failed");
        return res.blob();
      })
      .then((blob) => {
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objUrl;
        a.download = asset.name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
      })
      .catch(() => {});
  }, [assetUrlById, bridgeSnap.session?.accessToken, route.kind, shareData?.assets]);

  if (route.kind === "space" && authRequired) {
    return (
      <div className="kl-share-shell">
        <WebAuthGate meta={bridgeSnap.meta} kickedReason={bridgeSnap.kickedReason} isMobileWeb={false} />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="kl-share-shell">
        <div className="kl-share-state-center">
          <div className="kl-share-state-card">
            <h1>{tr("正在加载共享视图…", "Loading shared view…")}</h1>
            <p>{tr("正在验证访问权限并准备只读快照。", "Verifying access and preparing read-only snapshot.")}</p>
          </div>
        </div>
      </div>
    );
  }

  if (errorState || !shareData) {
    return (
      <div className="kl-share-shell">
        <div className="kl-share-state-center">
          <div className="kl-share-state-card">
            <h1>
              {errorState?.status === 404
                ? tr("分享视图不存在或已失效", "Shared view not found or expired")
                : tr("暂时无法加载共享视图", "Unable to load shared view")}
            </h1>
            <p>{errorState?.message || tr("该快照可能已被撤回、关闭公开访问或您尚未加入对应团队。", "This snapshot may have been revoked, made private, or requires team membership.")}</p>
            <div className="kl-share-state-actions">
              {route.kind === "space" && bridgeSnap.session && (
                <Button variant="glass" size="small" onClick={() => void cloudBridge.logout()}>
                  {tr("切换账号", "Switch account")}
                </Button>
              )}
              <Button variant="capsule" size="small" onClick={() => { window.location.href = "/"; }}>
                {tr("返回 Keyline", "Back to Keyline")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <ShareViewerContent
      data={shareData}
      assetUrlById={assetUrlById}
      onDownloadAsset={handleDownloadAsset}
    />
  );
}
