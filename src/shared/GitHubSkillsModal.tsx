import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CuratedSkillRepo,
  RemoteSkillBrowseResult,
  RemoteSkillCatalogEntry,
} from "../../packages/agent/protocol";
import { Button, Modal } from "../../packages/ui/index.js";
import type { SkillPackageInfo } from "./SkillPackageModal";
import "./github-skills-modal.css";

interface GitHubSkillsModalProps {
  open: boolean;
  mode: "catalog" | "partner";
  boundSkillIds?: readonly string[];
  onClose: () => void;
  onInstalled: (skill: SkillPackageInfo) => void;
  onBindExisting?: (skillId: string) => void;
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "无法读取远程仓库，请检查网络或地址后重试。";
}

export function GitHubSkillsModal({
  open,
  mode,
  boundSkillIds = [],
  onClose,
  onInstalled,
  onBindExisting,
}: GitHubSkillsModalProps) {
  const [curatedRepos, setCuratedRepos] = useState<CuratedSkillRepo[]>([]);
  const [activeRepoId, setActiveRepoId] = useState<string>("");
  const [customUrl, setCustomUrl] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [browseResult, setBrowseResult] = useState<RemoteSkillBrowseResult | null>(null);
  const [installingKey, setInstallingKey] = useState<string | null>(null);

  const sessionCacheRef = useRef<Map<string, RemoteSkillBrowseResult>>(new Map());
  const boundSet = useMemo(() => new Set(boundSkillIds), [boundSkillIds]);

  const loadRepo = useCallback(async (
    repoUrl: string,
    opts?: { refName?: string; subpath?: string; forceRefresh?: boolean; cacheKey?: string },
  ) => {
    const key = opts?.cacheKey ?? `${repoUrl}@@${opts?.refName ?? ""}@@${opts?.subpath ?? ""}`;
    if (!opts?.forceRefresh) {
      const cached = sessionCacheRef.current.get(key);
      if (cached) {
        setBrowseResult(cached);
        setError("");
        return;
      }
    }
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const res = await invoke<RemoteSkillBrowseResult>("agent_skills_remote_browse", {
        repoUrl,
        refName: opts?.refName ?? null,
        subpath: opts?.subpath ?? null,
        forceRefresh: opts?.forceRefresh ?? true,
      });
      sessionCacheRef.current.set(key, res);
      setBrowseResult(res);
    } catch (err) {
      setBrowseResult(null);
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError("");
    setNotice("");
    setQuery("");
    void invoke<CuratedSkillRepo[]>("agent_skills_curated_sources").then((repos) => {
      if (cancelled) return;
      const list = Array.isArray(repos) ? repos : [];
      setCuratedRepos(list);
      if (list.length > 0 && !activeRepoId) {
        const first = list[0]!;
        setActiveRepoId(first.id);
        void loadRepo(first.repoUrl, {
          refName: first.ref,
          subpath: first.skillsRoot,
          forceRefresh: false,
          cacheKey: first.id,
        });
      }
    }).catch((err) => {
      if (!cancelled) setError(errorText(err));
    });
    return () => { cancelled = true; };
  }, [open, activeRepoId, loadRepo]);

  const activeCurated = useMemo(
    () => curatedRepos.find((r) => r.id === activeRepoId),
    [curatedRepos, activeRepoId],
  );

  const handleSelectCurated = (repo: CuratedSkillRepo) => {
    setActiveRepoId(repo.id);
    setCustomUrl("");
    setQuery("");
    void loadRepo(repo.repoUrl, {
      refName: repo.ref,
      subpath: repo.skillsRoot,
      forceRefresh: false,
      cacheKey: repo.id,
    });
  };

  const handleLoadCustomUrl = () => {
    const trimmed = customUrl.trim();
    if (!trimmed) return;
    setActiveRepoId("custom");
    setQuery("");
    void loadRepo(trimmed, { forceRefresh: true, cacheKey: `custom:${trimmed}` });
  };

  const handleRefreshCurrent = () => {
    if (activeCurated) {
      void loadRepo(activeCurated.repoUrl, {
        refName: activeCurated.ref,
        subpath: activeCurated.skillsRoot,
        forceRefresh: true,
        cacheKey: activeCurated.id,
      });
    } else if (customUrl.trim()) {
      void loadRepo(customUrl.trim(), { forceRefresh: true, cacheKey: `custom:${customUrl.trim()}` });
    }
  };

  const handleInstallItem = async (item: RemoteSkillCatalogEntry) => {
    const key = `${item.repoUrl}:${item.subpath}`;
    if (installingKey) return;
    setInstallingKey(key);
    setError("");
    setNotice("");
    try {
      const saved = await invoke<SkillPackageInfo | { conflict: { id: string; name: string } }>(
        "agent_skill_install_remote",
        {
          repoUrl: item.repoUrl,
          refName: item.ref,
          subpath: item.subpath,
          replace: true,
          license: item.license ?? activeCurated?.license ?? null,
        },
      );
      if ("conflict" in saved) {
        setError(`技能标识冲突：${saved.conflict.id}`);
        return;
      }
      onInstalled(saved);
      // Update local browse state immediately so UI reflects installed & up-to-date
      setBrowseResult((prev) => {
        if (!prev) return prev;
        const next: RemoteSkillBrowseResult = {
          ...prev,
          items: prev.items.map((entry) => (
            entry.id === item.id
              ? { ...entry, installed: true, updateAvailable: false, localModified: false }
              : entry
          )),
        };
        if (activeCurated) sessionCacheRef.current.set(activeCurated.id, next);
        return next;
      });
      const filesNote = saved.fileCount && saved.fileCount > 1 ? `（共 ${saved.fileCount} 个文件）` : "";
      setNotice(`已${item.installed ? "同步更新" : "安装"}「${saved.name}」${filesNote}。`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setInstallingKey(null);
    }
  };

  const filteredItems = useMemo(() => {
    const items = browseResult?.items ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => (
      item.id.toLowerCase().includes(q)
      || item.name.toLowerCase().includes(q)
      || item.description.toLowerCase().includes(q)
      || item.subpath.toLowerCase().includes(q)
    ));
  }, [browseResult, query]);

  if (!open) return null;

  return (
    <Modal
      open
      className="gh-skills-modal"
      title="从 GitHub 技能库安装"
      description="直接拉取完整技能文件夹并追踪上游 Git Tree SHA，后续可实时感知更新并一键同步。"
      onCancel={() => !installingKey && onClose()}
      actions={(
        <div className="gh-skills-footer">
          <span className="gh-skills-footer-hint">
            基于轻量 Git 索引同步，不受 GitHub API 60 次/小时限流影响
          </span>
          <Button variant="capsule" disabled={Boolean(installingKey)} onClick={onClose}>
            完成
          </Button>
        </div>
      )}
    >
      <div className="gh-skills-body">
        <form
          className="gh-skills-url-bar"
          onSubmit={(e) => {
            e.preventDefault();
            handleLoadCustomUrl();
          }}
        >
          <input
            type="text"
            className="keyline-input gh-skills-url-input"
            value={customUrl}
            placeholder="粘贴任意 GitHub 仓库或子目录链接（如 owner/repo 或 github.com/.../tree/main/skills/xxx）"
            onChange={(e) => setCustomUrl(e.target.value)}
          />
          <Button
            type="submit"
            variant="capsule"
            disabled={loading || !customUrl.trim()}
          >
            加载仓库
          </Button>
        </form>

        <div className="gh-skills-tabs" role="tablist" aria-label="精选 GitHub 技能仓库">
          {curatedRepos.map((repo) => {
            const active = activeRepoId === repo.id;
            return (
              <button
                key={repo.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={active ? "gh-skills-tab is-active" : "gh-skills-tab"}
                disabled={loading}
                onClick={() => handleSelectCurated(repo)}
              >
                {repo.label}
              </button>
            );
          })}
        </div>

        <div className="gh-skills-toolbar">
          <input
            type="text"
            className="keyline-input gh-skills-search"
            value={query}
            placeholder="按名称、标识或简介筛选…"
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            variant="text"
            disabled={loading}
            onClick={handleRefreshCurrent}
          >
            {loading ? "拉取中…" : "刷新目录"}
          </Button>
        </div>

        {activeCurated && (
          <div className="gh-skills-repo-meta">
            <span className="gh-skills-repo-slug">{activeCurated.repoSlug}</span>
            <span className="gh-skills-repo-desc">{activeCurated.description}</span>
            <span className="gh-skills-repo-license">{activeCurated.license}</span>
          </div>
        )}

        {error && <p className="gh-skills-error" role="alert">{error}</p>}
        {notice && <p className="gh-skills-notice" role="status">{notice}</p>}

        <div className="gh-skills-list">
          {loading ? (
            <p className="gh-skills-empty">正在从 GitHub 同步技能目录索引（仅拉取目录树与 SKILL.md）…</p>
          ) : !browseResult || filteredItems.length === 0 ? (
            <p className="gh-skills-empty">
              {browseResult
                ? "当前筛选条件下未找到技能包。"
                : "选择一个精选源，或在上方粘贴 GitHub 仓库地址后点击「加载仓库」。"}
            </p>
          ) : (
            filteredItems.map((item) => {
              const key = `${item.repoUrl}:${item.subpath}`;
              const busy = installingKey === key;
              const isBound = mode === "partner" && boundSet.has(item.id);

              return (
                <div key={key} className="gh-skills-row">
                  <div className="gh-skills-copy">
                    <div className="gh-skills-title-line">
                      <span className="gh-skills-name">{item.name}</span>
                      <span className="gh-skills-badge gh-skills-badge-mono">{item.id}</span>
                      {item.updateAvailable && (
                        <span className="gh-skills-badge gh-skills-badge-update">有更新</span>
                      )}
                      {item.installed && !item.updateAvailable && (
                        <span className="gh-skills-badge gh-skills-badge-ok">已安装</span>
                      )}
                      {item.localModified && (
                        <span className="gh-skills-badge gh-skills-badge-warn">本地已改</span>
                      )}
                    </div>
                    <span className="gh-skills-desc" title={item.description}>{item.description}</span>
                    <span className="gh-skills-subpath" title={`${item.repoSlug ?? item.repoUrl}/${item.subpath}`}>
                      {item.subpath || "/"}
                    </span>
                  </div>
                  <div className="gh-skills-row-actions">
                    {item.updateAvailable ? (
                      <Button
                        variant="filled"
                        size="small"
                        disabled={Boolean(installingKey)}
                        onClick={() => { void handleInstallItem(item); }}
                      >
                        {busy ? "同步中…" : "同步更新"}
                      </Button>
                    ) : item.installed && mode === "partner" ? (
                      <Button
                        variant={isBound ? "text" : "capsule"}
                        size="small"
                        disabled={Boolean(installingKey) || isBound}
                        onClick={() => onBindExisting?.(item.id)}
                      >
                        {isBound ? "已绑定" : "直接绑定"}
                      </Button>
                    ) : (
                      <Button
                        variant={item.installed ? "text" : "capsule"}
                        size="small"
                        disabled={Boolean(installingKey)}
                        onClick={() => { void handleInstallItem(item); }}
                      >
                        {busy
                          ? "安装中…"
                          : item.installed
                            ? "重新拉取"
                            : mode === "partner"
                              ? "安装并绑定"
                              : "安装"}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}
