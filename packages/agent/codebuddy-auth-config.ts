export type CodeBuddySite = "internal" | "external";
export type CodeBuddyCredentialEnvVar = "CODEBUDDY_API_KEY" | "CODEBUDDY_AUTH_TOKEN";

export const CODEBUDDY_API_KEY_PORTAL_URLS: Readonly<Record<CodeBuddySite, string>> = {
  internal: "https://www.codebuddy.cn/profile/keys",
  external: "https://www.codebuddy.ai/profile/keys",
};

export function getCodeBuddyApiKeyPortalUrl(site: CodeBuddySite = "internal"): string {
  return CODEBUDDY_API_KEY_PORTAL_URLS[site] ?? CODEBUDDY_API_KEY_PORTAL_URLS.internal;
}

export function readCodeBuddySiteFromEnv(
  env: Record<string, string | undefined> | undefined,
  fallback: CodeBuddySite = "internal",
): CodeBuddySite {
  const raw = env?.CODEBUDDY_INTERNET_ENVIRONMENT?.trim().toLowerCase();
  if (raw === "external") return "external";
  if (raw === "internal") return "internal";
  return fallback;
}

/**
 * Matches CodeBuddy CLI's own static API key detection (`ck_` / `pt_` prefixes ->
 * `CODEBUDDY_API_KEY`; all other bearer/auth tokens -> `CODEBUDDY_AUTH_TOKEN`).
 */
export function detectCodeBuddyCredentialEnvVar(token: string): CodeBuddyCredentialEnvVar {
  const clean = token.trim();
  return clean.startsWith("ck_") || clean.startsWith("pt_")
    ? "CODEBUDDY_API_KEY"
    : "CODEBUDDY_AUTH_TOKEN";
}

export type ParsedCodeBuddyCredential =
  | {
    ok: true;
    envVar: CodeBuddyCredentialEnvVar;
    token: string;
    site: CodeBuddySite;
    envPatch: Record<string, string | null>;
  }
  | { ok: false; error: string };

/**
 * Normalizes a pasted WorkBuddy / CodeBuddy credential so users can paste either a
 * raw key/token, a `Bearer ...` header, or a shell export line (`export CODEBUDDY_API_KEY=...`)
 * and automatically get the right env var + site routing (`CODEBUDDY_INTERNET_ENVIRONMENT`).
 */
export function parseCodeBuddyCredentialInput(
  rawInput: string,
  site: CodeBuddySite = "internal",
  preferredEnvVar?: CodeBuddyCredentialEnvVar,
): ParsedCodeBuddyCredential {
  let cleaned = rawInput.trim();
  if (!cleaned) {
    return { ok: false, error: "请粘贴 WorkBuddy API Key 或 Auth Token。" };
  }

  let explicitEnvVar: CodeBuddyCredentialEnvVar | undefined;
  const exportMatch = cleaned.match(
    /^(?:export\s+|set\s+|\$env:)?(CODEBUDDY_API_KEY|CODEBUDDY_AUTH_TOKEN)\s*=\s*(.+)$/i,
  );
  if (exportMatch) {
    explicitEnvVar = exportMatch[1]!.toUpperCase() as CodeBuddyCredentialEnvVar;
    cleaned = exportMatch[2]!.trim();
  }

  if (
    (cleaned.startsWith("\"") && cleaned.endsWith("\""))
    || (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned.replace(/^Bearer\s+/i, "").trim();

  if (!cleaned) {
    return { ok: false, error: "请粘贴有效的 WorkBuddy API Key 或 Auth Token。" };
  }
  if (/[\u0000-\u001f\u007f\r\n]/.test(cleaned)) {
    return { ok: false, error: "密钥不能包含换行符或控制字符，请只粘贴单行凭据。" };
  }
  if (/\s/.test(cleaned)) {
    return { ok: false, error: "密钥不能包含空格，请确认只复制了 API Key 或 Token 本身。" };
  }

  const envVar = explicitEnvVar ?? preferredEnvVar ?? detectCodeBuddyCredentialEnvVar(cleaned);
  const otherEnvVar: CodeBuddyCredentialEnvVar = envVar === "CODEBUDDY_API_KEY"
    ? "CODEBUDDY_AUTH_TOKEN"
    : "CODEBUDDY_API_KEY";

  return {
    ok: true,
    envVar,
    token: cleaned,
    site,
    envPatch: {
      [envVar]: cleaned,
      [otherEnvVar]: null,
      CODEBUDDY_INTERNET_ENVIRONMENT: site,
    },
  };
}
