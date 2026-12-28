import type {
  RuntimeAuthSpec,
  RuntimeKind,
  RuntimeModelOption,
  RuntimePackageSpec,
  RuntimePreset,
  RuntimeProviderRecord,
} from "./protocol.ts";

export type RuntimeRegion = "global" | "china";

export const GEMINI_CLI_FALLBACK_MODELS: readonly RuntimeModelOption[] = [
  { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", description: "1M 上下文 · 支持推理 · 图像" },
  { id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", description: "1M 上下文 · 图像" },
  { id: "gemini-2.5-flash-lite", displayName: "Gemini 2.5 Flash Lite", description: "1M 上下文 · 极速" },
  { id: "gemini-2.0-flash", displayName: "Gemini 2.0 Flash", description: "1M 上下文 · 图像" },
];

export interface RuntimeOAuthIsolationSpec {
  /** Official config/state home environment variable for this CLI (e.g. CODEX_HOME, CLAUDE_CONFIG_DIR). */
  envVar: string;
  /** Additional companion env vars isolated into subdirectories under the profile root (e.g. XDG_DATA_HOME). */
  extraEnvVars?: readonly { envVar: string; subdir: string }[];
  /** Optional initial seed files created when initializing an isolated slot directory. */
  seedFiles?: readonly { relativePath: string; content: string }[];
  /** Human-readable explanation of how isolation works. */
  hint: string;
}

export interface RuntimeApiKeyPresetSpec {
  label: string;
  apiKeyEnvVar: string;
  baseUrlEnvVar?: string;
  baseUrlPlaceholder?: string;
}

export interface RuntimeMultiSlotSpec {
  /** Whether configuring multiple slots for this engine is supported. */
  supported: boolean;
  /** Explanation shown when `supported === false`. */
  unsupportedReason?: string;
  /** Official isolated OAuth profile directory spec; omit when OAuth cannot be cleanly isolated. */
  oauthIsolation?: RuntimeOAuthIsolationSpec;
  /** Recommended API Key / endpoint env var presets for quick setup. */
  apiKeyPresets?: readonly RuntimeApiKeyPresetSpec[];
  /** Explanation shown when OAuth isolation is unavailable (API Key / custom env still allowed). */
  oauthUnsupportedNote?: string;
}

export interface RuntimeCatalogEntry {
  id: string;
  searchAliases?: readonly string[];
  preset: Exclude<RuntimePreset, "acp" | "custom">;
  name: string;
  shortName: string;
  vendor: string;
  region: RuntimeRegion;
  kind: RuntimeKind;
  command: string;
  fallbackCommands?: readonly string[];
  description: string;
  installHint: string;
  packageSpec?: RuntimePackageSpec;
  authSpec?: RuntimeAuthSpec;
  multiSlotSpec?: RuntimeMultiSlotSpec;
  usagePageUrl?: string;
  supportsResume: boolean;
  supportsMcp: boolean;
  modelPlaceholder: string;
  modelSuggestions: readonly string[];
  modelHint: string;
}

export const KEYLINE_RUNTIME_ID = "rt:keyline";
export const KEYLINE_AI_MODEL = "deepseek-flash";
export const KEYLINE_RUNTIME = {
  id: KEYLINE_RUNTIME_ID,
  preset: "keyline",
  name: "Keyline AI",
  shortName: "Keyline AI",
  vendor: "Keyline",
  region: "china",
  // Reuse the existing local adapter storage kind. The built-in adapter never spawns a command.
  kind: "acp_local",
  command: "builtin:keyline",
  description: "内置引擎，使用 Keyline 账号额度。",
  installHint: "已内置，登录 Keyline 账号即可使用已开通的服务。",
  multiSlotSpec: { supported: false, unsupportedReason: "使用当前 Keyline 账号的额度。" },
  supportsResume: true,
  supportsMcp: true,
  modelPlaceholder: "云端默认",
  modelSuggestions: [],
  modelHint: "选择账号可用的模型。",
} as const satisfies RuntimeCatalogEntry;

export const ALL_RUNTIME_PRESETS: readonly RuntimePreset[] = [
  "keyline",
  "codex",
  "claude",
  "gemini",
  "agy",
  "dsh",
  "grok",
  "cursor",
  "copilot",
  "opencode",
  "hermes",
  "openclaw",
  "kiro",
  "goose",
  "cline",
  "auggie",
  "droid",
  "amp",
  "pi",
  "crush",
  "aider",
  "qwen",
  "kimi",
  "codebuddy",
  "doubao",
  "trae",
  "qoder",
  "iflow",
  "acp",
  "custom",
];

export const RUNTIME_ENGINE_CATALOG: readonly RuntimeCatalogEntry[] = [
  KEYLINE_RUNTIME,
  // ---- International Mainstream ----
  {
    id: "rt:codex",
    preset: "codex",
    name: "Codex CLI",
    shortName: "Codex",
    vendor: "OpenAI",
    region: "global",
    kind: "cli_process",
    command: "codex",
    description: "OpenAI 官方终端编码引擎，支持 JSONL 流式、多轮续接与 MCP 注入。",
    installHint: "npm i -g @openai/codex",
    packageSpec: { manager: "npm", packageName: "@openai/codex", scriptUrl: "https://chatgpt.com/codex/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["login", "status"],
      loginArgs: ["login"],
      logoutArgs: ["logout"],
      hint: "将直接唤起默认浏览器完成 ChatGPT / OpenAI OAuth 授权，无需打开终端。",
      terminalCommand: "codex login",
    },
    usagePageUrl: "https://chatgpt.com/codex/settings/usage",
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "CODEX_HOME",
        seedFiles: [
          {
            relativePath: "config.toml",
            content: 'cli_auth_credentials_store = "file"\n',
          },
        ],
        hint: "通过官方 CODEX_HOME 环境变量与文件凭据存储隔离登录态与配置，仅用于按伙伴独立绑定（如公司号 / 个人号），不参与同厂商自动轮换。",
      },
      apiKeyPresets: [
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
          baseUrlPlaceholder: "https://api.openai.com/v1",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：gpt-5.4、gpt-5.3-codex（留空沿用 ~/.codex 默认）",
    modelSuggestions: ["gpt-5.4", "gpt-5.3-codex", "o3"],
    modelHint: "运行时自动附加 -m <模型名>，覆盖本机 ~/.codex/config.toml 默认模型。",
  },
  {
    id: "rt:claude",
    preset: "claude",
    name: "Claude Code CLI",
    shortName: "Claude Code",
    vendor: "Anthropic",
    region: "global",
    kind: "cli_process",
    command: "claude",
    description: "Anthropic 官方代理引擎，完整支持 stream-json、会话续接与 MCP 注入。",
    installHint: "npm i -g @anthropic-ai/claude-code",
    packageSpec: { manager: "npm", packageName: "@anthropic-ai/claude-code", scriptUrl: "https://claude.ai/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["auth", "status"],
      loginArgs: ["auth", "login"],
      logoutArgs: ["auth", "logout"],
      fallbackLogoutArgs: ["logout"],
      hint: "将直接唤起默认浏览器完成 Anthropic 账号授权，授权完成后自动生效。",
      terminalCommand: "claude auth login",
    },
    usagePageUrl: "https://claude.ai/settings/usage",
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "CLAUDE_CONFIG_DIR",
        hint: "通过官方 CLAUDE_CONFIG_DIR 环境变量隔离登录授权与配置（macOS 钥匙串按目录自动分槽），仅用于按伙伴独立绑定，不参与同厂商自动轮换。",
      },
      apiKeyPresets: [
        {
          label: "Anthropic / 兼容 API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
          baseUrlPlaceholder: "https://api.anthropic.com",
        },
        {
          label: "Auth Token / 中转端点",
          apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
          baseUrlPlaceholder: "https://your-proxy.example.com",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：sonnet、opus、haiku（留空沿用默认）",
    modelSuggestions: ["sonnet", "opus", "haiku"],
    modelHint: "运行时自动附加 --model <模型名>，支持别名或完整模型 ID。",
  },
  {
    id: "rt:agy",
    searchAliases: ["Gemini", "Gemini CLI", "gemini-cli"],
    preset: "agy",
    name: "Antigravity CLI",
    shortName: "Antigravity",
    vendor: "Google",
    region: "global",
    kind: "cli_process",
    command: "agy",
    description: "Google 接替 Gemini CLI 的命令行引擎，支持会话续接、动态模型目录与 MCP 注入。",
    installHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    packageSpec: { manager: "script", scriptUrl: "https://antigravity.google/cli/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["login", "--status"],
      loginArgs: ["login"],
      logoutArgs: ["logout"],
      hint: "在浏览器中登录 Google 账号，完成后回到 Keyline。",
      terminalCommand: "agy login",
    },
    multiSlotSpec: {
      supported: false,
      unsupportedReason: "Antigravity CLI 使用本机保存的登录状态，暂不支持多账号隔离。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "输入或选择 Antigravity 模型 ID（留空沿用 agy 默认）",
    modelSuggestions: [],
    modelHint: "运行时自动附加 --model <模型名> 覆盖默认模型。",
  },
  {
    id: "rt:grok",
    searchAliases: ["Cursor", "Cursor CLI", "Cursor Agent", "Cursor Agent CLI", "cursor-agent"],
    preset: "grok",
    name: "Grok Build",
    shortName: "Grok Build",
    vendor: "xAI",
    region: "global",
    kind: "acp_local",
    command: "grok",
    description: "原 Cursor CLI。Grok Build 通过 ACP 接入 Keyline，支持模型选择、多轮对话和 MCP 工具。",
    installHint: "curl -fsSL https://x.ai/cli/unified/install.sh | bash",
    packageSpec: { manager: "script", scriptUrl: "https://x.ai/cli/unified/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["--no-auto-update", "whoami", "--format", "json"],
      loginArgs: ["--no-auto-update", "login", "--oauth"],
      logoutArgs: ["--no-auto-update", "logout"],
      hint: "在浏览器中登录 Grok，完成授权后回到 Keyline。",
      terminalCommand: "grok --no-auto-update login --oauth",
    },
    multiSlotSpec: {
      supported: false,
      unsupportedReason: "Grok Build 使用本机默认登录，暂不支持多账号轮换。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "选择 Grok Build 模型或输入模型 ID（留空沿用默认）",
    modelSuggestions: [],
    modelHint: "读取本机 Grok Build 的模型列表，留空沿用默认模型。",
  },
  {
    id: "rt:copilot",
    preset: "copilot",
    name: "GitHub Copilot CLI",
    shortName: "Copilot CLI",
    vendor: "GitHub",
    region: "global",
    kind: "acp_local",
    command: "copilot",
    description: "GitHub 官方 Copilot 命令行代理，通过原生 ACP 协议接入 Keyline MCP 与会话。",
    installHint: "npm i -g @github/copilot",
    packageSpec: { manager: "npm", packageName: "@github/copilot" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["--headless", "--no-auto-update", "--stdio"],
      loginArgs: ["login", "--web-flow"],
      logoutTerminalCommand: "copilot",
      hint: "在浏览器中授权 GitHub Copilot，完成后回到 Keyline。",
      terminalCommand: "copilot login --web-flow",
    },
    usagePageUrl: "https://github.com/settings/copilot",
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "Copilot GitHub Token",
          apiKeyEnvVar: "COPILOT_GITHUB_TOKEN",
        },
        {
          label: "GitHub Token (GH_TOKEN)",
          apiKeyEnvVar: "GH_TOKEN",
        },
      ],
      oauthUnsupportedNote: "Copilot 交互登录绑定系统钥匙串，多账号轮换请为各槽位配置独立的 GitHub Token。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：claude-sonnet-4.5、gpt-5（留空沿用 Copilot 默认）",
    modelSuggestions: ["claude-sonnet-4.5", "gpt-5"],
    modelHint: "通过 ACP 协议运行并透传 Keyline 与外部 MCP 服务。",
  },
  {
    id: "rt:opencode",
    preset: "opencode",
    name: "OpenCode (ACP)",
    shortName: "OpenCode",
    vendor: "OpenCode",
    region: "global",
    kind: "acp_local",
    command: "opencode",
    description: "热门开源多模型终端引擎，通过 opencode acp 原生接入 MCP 与实时模型列表。",
    installHint: "npm i -g @opencode/cli",
    packageSpec: { manager: "npm", packageName: "@opencode/cli" },
    authSpec: {
      mode: "tui_fallback",
      logoutArgs: ["auth", "logout"],
      logoutTerminalCommand: "opencode auth logout",
      hint: "在 OpenCode 中通过 `opencode auth login` 配置你的模型提供商凭据。",
      terminalCommand: "opencode auth login",
    },
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "OPENCODE_CONFIG_DIR",
        extraEnvVars: [{ envVar: "XDG_DATA_HOME", subdir: "data" }],
        hint: "通过官方 OPENCODE_CONFIG_DIR 与 XDG_DATA_HOME 隔离配置与凭据库，仅用于按伙伴独立绑定；如需自动轮换请使用 API Key 槽位。",
      },
      apiKeyPresets: [
        {
          label: "Anthropic API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
        },
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：anthropic/claude-sonnet-4-5、openai/gpt-5（留空沿用默认）",
    modelSuggestions: [],
    modelHint: "通过 opencode acp 协议运行，支持动态探测本机已配置模型。",
  },
  {
    id: "rt:hermes",
    preset: "hermes",
    name: "Hermes Agent",
    shortName: "Hermes",
    vendor: "Nous Research",
    region: "global",
    kind: "acp_local",
    command: "hermes",
    description: "Nous Research 开源多模型自主代理，通过 hermes acp 原生接入会话、工具与 MCP。",
    installHint: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
    packageSpec: { manager: "script", scriptUrl: "https://hermes-agent.nousresearch.com/install.sh" },
    authSpec: {
      mode: "tui_fallback",
      hint: "首次使用请运行 `hermes setup` 或 `hermes model` 配置模型服务商与凭据。",
      terminalCommand: "hermes setup",
    },
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "HERMES_HOME",
        hint: "通过官方 HERMES_HOME 隔离配置文件与登录状态，仅用于按伙伴独立绑定；如需自动轮换请使用 API Key 槽位。",
      },
      apiKeyPresets: [
        {
          label: "OpenRouter API",
          apiKeyEnvVar: "OPENROUTER_API_KEY",
        },
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 ~/.hermes 默认模型配置",
    modelSuggestions: [],
    modelHint: "通过 hermes acp 协议运行，复用本机 Hermes 配置的模型与工具。",
  },
  {
    id: "rt:openclaw",
    preset: "openclaw",
    name: "OpenClaw CLI",
    shortName: "OpenClaw",
    vendor: "OpenClaw",
    region: "global",
    kind: "acp_local",
    command: "openclaw",
    description: "OpenClaw 官方代理网关 CLI，通过 openclaw acp 桥接本机或远端 Gateway 会话与 MCP。",
    installHint: "npm i -g openclaw",
    packageSpec: { manager: "npm", packageName: "openclaw" },
    authSpec: {
      mode: "tui_fallback",
      hint: "首次使用请运行 `openclaw onboard --install-daemon` 完成配置并启动本机 Gateway。",
      terminalCommand: "openclaw onboard --install-daemon",
    },
    multiSlotSpec: {
      supported: true,
      oauthUnsupportedNote: "OpenClaw 通过 Gateway 桥接运行，可使用自定义环境变量或命令路径对接不同 Gateway 端点。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 OpenClaw Gateway 默认模型配置",
    modelSuggestions: [],
    modelHint: "通过 openclaw acp 协议桥接至 OpenClaw Gateway 运行，请先确保 Gateway 已启动。",
  },
  {
    id: "rt:kiro",
    searchAliases: ["Amazon Q Developer CLI"],
    preset: "kiro",
    name: "Kiro CLI",
    shortName: "Kiro",
    vendor: "AWS",
    region: "global",
    kind: "acp_local",
    command: "kiro-cli",
    description: "AWS Kiro 终端开发代理，通过 kiro-cli acp 原生支持 ACP 会话与 MCP。",
    installHint: "curl -fsSL https://cli.kiro.dev/install | bash",
    packageSpec: { manager: "script", scriptUrl: "https://cli.kiro.dev/install" },
    authSpec: {
      mode: "browser_oauth",
      loginArgs: ["login"],
      statusArgs: ["whoami"],
      logoutArgs: ["logout"],
      hint: "在浏览器中完成 Kiro 账号授权。",
      terminalCommand: "kiro-cli login",
    },
    usagePageUrl: "https://kiro.dev/pricing/",
    multiSlotSpec: {
      supported: true,
      oauthUnsupportedNote: "Kiro CLI 浏览器登录态由全局凭据管理，暂不支持独立 OAuth 目录隔离；可通过自定义环境变量配置额外槽位。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Kiro 默认模型",
    modelSuggestions: [],
    modelHint: "通过 kiro-cli acp 协议运行并自动注入 MCP 服务。",
  },
  {
    id: "rt:goose",
    preset: "goose",
    name: "Goose Agent",
    shortName: "Goose",
    vendor: "Block",
    region: "global",
    kind: "acp_local",
    command: "goose",
    description: "Block 开源多模型自主代理，通过 goose acp 原生支持工具扩展与 MCP。",
    installHint: "brew install block-goose-cli",
    packageSpec: { manager: "homebrew", packageName: "block-goose-cli" },
    authSpec: {
      mode: "tui_fallback",
      hint: "运行 `goose configure` 选择并配置模型提供商。",
      terminalCommand: "goose configure",
    },
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "GOOSE_CONFIG_DIR",
        hint: "通过官方 GOOSE_CONFIG_DIR 隔离配置文件与提供商设置，仅用于按伙伴独立绑定；如需自动轮换请使用 API Key 槽位。",
      },
      apiKeyPresets: [
        {
          label: "Anthropic API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
        },
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Goose 本地配置模型",
    modelSuggestions: [],
    modelHint: "通过 goose acp 协议运行，复用本机 Goose provider 与模型配置。",
  },
  {
    id: "rt:cline",
    preset: "cline",
    name: "Cline CLI",
    shortName: "Cline",
    vendor: "Cline",
    region: "global",
    kind: "acp_local",
    command: "cline",
    description: "Cline 官方命令行引擎，通过 cline --acp 支持多代理并发与 MCP 注入。",
    installHint: "npm i -g cline",
    packageSpec: { manager: "npm", packageName: "cline" },
    authSpec: {
      mode: "tui_fallback",
      hint: "Cline 已停止新账号注册。运行 `cline auth` 连接自己的模型服务或本地模型。",
      terminalCommand: "cline auth",
    },
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "CLINE_DIR",
        hint: "通过官方 CLINE_DIR 隔离配置与认证存储目录，仅用于按伙伴独立绑定；如需自动轮换请使用 API Key 槽位。",
      },
      apiKeyPresets: [
        {
          label: "Anthropic API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
        },
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Cline 本地默认模型",
    modelSuggestions: [],
    modelHint: "通过 cline --acp 协议运行并透传 MCP 服务。",
  },
  {
    id: "rt:auggie",
    preset: "auggie",
    name: "Auggie CLI",
    shortName: "Auggie",
    vendor: "Augment",
    region: "global",
    kind: "acp_local",
    command: "auggie",
    description: "Augment Code 上下文工程代理，通过 auggie --acp 原生接入。",
    installHint: "npm i -g @augmentcode/auggie",
    packageSpec: { manager: "npm", packageName: "@augmentcode/auggie" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["auth", "status"],
      loginArgs: ["auth", "login"],
      logoutArgs: ["auth", "logout"],
      fallbackLogoutArgs: ["logout"],
      hint: "在浏览器中完成 Auggie 账号授权。",
      terminalCommand: "auggie auth login",
    },
    multiSlotSpec: {
      supported: true,
      oauthUnsupportedNote: "Auggie 交互登录不支持独立目录隔离，可通过自定义环境变量配置额外槽位。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Auggie 默认模型",
    modelSuggestions: [],
    modelHint: "通过 auggie --acp 协议运行并透传 MCP 服务。",
  },
  {
    id: "rt:droid",
    preset: "droid",
    name: "Factory Droid",
    shortName: "Droid",
    vendor: "Factory",
    region: "global",
    kind: "cli_process",
    command: "droid",
    description: "Factory 官方自主工程 CLI，支持 droid exec 流式 JSON、会话续接与 MCP 注入。",
    installHint: "curl -fsSL https://app.factory.ai/cli | sh",
    packageSpec: { manager: "script", scriptUrl: "https://app.factory.ai/cli" },
    authSpec: {
      mode: "tui_fallback",
      hint: "首次运行 `droid` 完成账号授权。",
      terminalCommand: "droid",
    },
    usagePageUrl: "https://app.factory.ai/settings/billing",
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "Factory API Key",
          apiKeyEnvVar: "FACTORY_API_KEY",
        },
      ],
      oauthUnsupportedNote: "Factory Droid 交互登录不支持独立目录隔离，多账号轮换请配置独立的 FACTORY_API_KEY。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：claude-sonnet-4-5、gpt-5（留空沿用 Droid 默认）",
    modelSuggestions: ["claude-sonnet-4-5", "gpt-5"],
    modelHint: "运行时自动附加 -m <模型名> 覆盖默认模型。",
  },
  {
    id: "rt:amp",
    preset: "amp",
    name: "Amp CLI",
    shortName: "Amp",
    vendor: "Amp Frontier",
    searchAliases: ["Sourcegraph"],
    region: "global",
    kind: "cli_process",
    command: "amp",
    description: "Amp 可以根据任务选择模型，也支持指定模型和连接外部工具。",
    installHint: "npm i -g @ampcode/cli",
    packageSpec: { manager: "npm", packageName: "@ampcode/cli", scriptUrl: "https://ampcode.com/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      loginArgs: ["login"],
      statusArgs: ["account", "list", "--json"],
      logoutArgs: ["logout"],
      hint: "在浏览器中登录 Amp，授权后回到这里。",
      terminalCommand: "amp login",
    },
    usagePageUrl: "https://ampcode.com/settings",
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "Amp API Key",
          apiKeyEnvVar: "AMP_API_KEY",
        },
      ],
      oauthUnsupportedNote: "Amp 浏览器授权不支持独立目录隔离，多账号轮换请配置独立的 AMP_API_KEY。",
    },
    supportsResume: false,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Amp 默认模式与模型",
    modelSuggestions: [],
    modelHint: "可填写“服务商/模型名”，留空让 Amp 自动选择。",
  },
  {
    id: "rt:pi",
    preset: "pi",
    name: "Pi Coding Agent",
    shortName: "Pi Agent",
    vendor: "Earendil Works",
    region: "global",
    kind: "cli_process",
    command: "pi",
    description: "轻量开源的编程助手，支持按次隔离扩展注入 Keyline MCP 与多轮会话续接。",
    installHint: "npm i -g @earendil-works/pi-coding-agent",
    packageSpec: { manager: "npm", packageName: "@earendil-works/pi-coding-agent" },
    authSpec: {
      // Both 'pi auth login' and 'pi auth check' require a provider or model.
      mode: "tui_fallback",
      hint: "在 Pi 中输入 /login，选择模型服务商，再登录账号或填写 API 密钥。",
      terminalCommand: "pi",
    },
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "Anthropic API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
        },
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：anthropic/claude-sonnet-4-5（留空沿用 Pi 默认）",
    modelSuggestions: [],
    modelHint: "运行时自动附加 --model <模型名>，通过按次临时扩展隔离接入 Keyline MCP。",
  },
  {
    id: "rt:crush",
    preset: "crush",
    name: "Crush CLI",
    shortName: "Crush",
    vendor: "Charm",
    region: "global",
    kind: "acp_local",
    command: "crush",
    description: "Charmbracelet 出品的 Go 终端 AI 代理，通过 crush acp 原生支持会话续接与按次隔离 MCP 注入（需 v1.2.0+）。",
    installHint: "npm i -g @charmland/crush",
    packageSpec: { manager: "npm", packageName: "@charmland/crush" },
    authSpec: {
      mode: "tui_fallback",
      hint: "在 Crush 中选择模型服务商，按提示完成登录或填写 API 密钥。",
      terminalCommand: "crush",
    },
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "Anthropic API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
        },
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Crush 本地配置模型",
    modelSuggestions: [],
    modelHint: "通过 crush acp 协议运行并按会话隔离透传 MCP，模型通过 ACP 配置项切换（需 Crush ≥ v1.2.0）。",
  },
  {
    id: "rt:aider",
    preset: "aider",
    name: "Aider CLI",
    shortName: "Aider",
    vendor: "Aider",
    region: "global",
    kind: "cli_process",
    command: "aider",
    description: "经典 Git 原生结对编程 CLI，支持 OpenAI / Claude / DeepSeek / Ollama 等几乎所有模型。",
    installHint: "pip install aider-chat",
    packageSpec: { manager: "pypi", packageName: "aider-chat" },
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "OpenAI / 兼容 API",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_API_BASE",
          baseUrlPlaceholder: "https://api.openai.com/v1",
        },
        {
          label: "Anthropic API",
          apiKeyEnvVar: "ANTHROPIC_API_KEY",
        },
        {
          label: "DeepSeek API",
          apiKeyEnvVar: "DEEPSEEK_API_KEY",
        },
      ],
    },
    supportsResume: false,
    supportsMcp: false,
    modelPlaceholder: "例如：deepseek/deepseek-chat、ollama/qwen2.5-coder（留空沿用默认）",
    modelSuggestions: ["sonnet", "deepseek/deepseek-chat", "openai/gpt-5"],
    modelHint: "运行时自动附加 --model <模型名>，兼容 LiteLLM 全家桶与 Ollama。",
  },

  // ---- China Mainstream (国内主流) ----
  {
    id: "rt:dsh",
    preset: "dsh",
    name: "DeepSeek Harness",
    shortName: "DeepSeek Harness",
    vendor: "DeepSeek",
    region: "china",
    kind: "cli_process",
    command: "dsh",
    description: "DeepSeek 官方 Harness 引擎，支持 headless JSON、会话续接与完整 MCP 注入。",
    installHint: "安装 DeepSeek Harness.app 或配置 dsh 到 PATH",
    packageSpec: { manager: "app" },
    usagePageUrl: "https://platform.deepseek.com/usage",
    multiSlotSpec: {
      supported: false,
      unsupportedReason: "DeepSeek Harness 与桌面客户端凭据联动，暂不支持多账号隔离。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "例如：deepseek-flash、deepseek-v4-pro（留空沿用默认）",
    modelSuggestions: ["deepseek-flash", "deepseek-v4-pro"],
    modelHint: "运行时自动生成临时 --patch 覆盖默认模型并注入 MCP。",
  },
  {
    id: "rt:qwen",
    preset: "qwen",
    name: "Qwen Code CLI",
    shortName: "Qwen Code",
    vendor: "阿里通义",
    region: "china",
    kind: "cli_process",
    command: "qwen",
    description: "阿里通义千问开源代码代理，支持 stream-json、自主执行、多轮续接与 MCP 注入。",
    installHint: "npm i -g @qwen-code/qwen-code",
    packageSpec: { manager: "npm", packageName: "@qwen-code/qwen-code" },
    authSpec: {
      mode: "tui_fallback",
      hint: "打开终端后，用方向键选择登录方式并按回车。已有 Plus 或 Pro 订阅可选 Qwen 账号，已有百炼密钥可选 Alibaba ModelStudio。若已进入对话，输入 /auth 打开菜单。",
      terminalCommand: "qwen",
    },
    usagePageUrl: "https://bailian.console.aliyun.com/",
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "阿里云百炼 / DashScope",
          apiKeyEnvVar: "DASHSCOPE_API_KEY",
        },
        {
          label: "OpenAI 兼容接口",
          apiKeyEnvVar: "OPENAI_API_KEY",
          baseUrlEnvVar: "OPENAI_BASE_URL",
          baseUrlPlaceholder: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        },
      ],
      oauthUnsupportedNote: "Qwen 订阅账号共用本机配置。切换多个账号时可分别配置百炼或 OpenAI 兼容 API Key。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Qwen Code 默认模型",
    modelSuggestions: ["qwen3-coder-plus", "qwen3-coder-flash"],
    modelHint: "可用模型取决于订阅或 API 服务。在 Qwen Code 中输入 /model 可查看当前账号的模型。",
  },
  {
    id: "rt:kimi",
    searchAliases: ["Kimi CLI", "kimi-cli"],
    preset: "kimi",
    name: "Kimi Code CLI",
    shortName: "Kimi Code",
    vendor: "月之暗面",
    region: "china",
    kind: "acp_local",
    command: "kimi",
    description: "月之暗面 Kimi 官方代码代理，通过 kimi acp 原生支持流式推理、会话与 MCP 注入。",
    installHint: "npm install -g @moonshot-ai/kimi-code",
    packageSpec: { manager: "npm", packageName: "@moonshot-ai/kimi-code", scriptUrl: "https://code.kimi.com/kimi-code/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["acp"],
      loginArgs: ["login"],
      logoutArgs: ["logout"],
      hint: "在浏览器中登录 Kimi Code，完成授权后回到 Keyline。使用旧版 Kimi CLI 的用户需要重新登录。",
      terminalCommand: "kimi login",
    },
    usagePageUrl: "https://platform.moonshot.cn/console/account",
    multiSlotSpec: {
      supported: true,
      oauthIsolation: {
        envVar: "KIMI_CODE_HOME",
        hint: "通过官方 KIMI_CODE_HOME 隔离配置文件与登录状态，仅用于按伙伴独立绑定，不参与同厂商自动轮换。",
      },
      apiKeyPresets: [
        {
          label: "Moonshot / Kimi API",
          apiKeyEnvVar: "KIMI_API_KEY",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Kimi Code 的默认模型",
    modelSuggestions: [],
    modelHint: "可填写 Kimi Code 本机配置中的模型别名。",
  },
  {
    id: "rt:codebuddy",
    preset: "codebuddy",
    name: "CodeBuddy / WorkBuddy CLI",
    shortName: "WorkBuddy / CodeBuddy",
    vendor: "腾讯云",
    region: "china",
    kind: "cli_process",
    command: "codebuddy",
    fallbackCommands: ["cbc", "codebuddy-code"],
    description: "腾讯 WorkBuddy 同源官方终端代理（CodeBuddy CLI），账号与积分互通，支持 stream-json、多轮续接与完整 MCP 注入。",
    installHint: "npm i -g @tencent-ai/codebuddy-code",
    packageSpec: { manager: "npm", packageName: "@tencent-ai/codebuddy-code", scriptUrl: "https://www.codebuddy.cn/cli/install.sh" },
    authSpec: {
      mode: "browser_oauth",
      logoutTerminalCommand: "codebuddy",
      hint: "使用 WorkBuddy 账号在浏览器中授权。已登录的 CodeBuddy CLI 会沿用本机账号。",
      terminalCommand: "codebuddy",
    },
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    multiSlotSpec: {
      supported: false,
      unsupportedReason: "CodeBuddy / WorkBuddy 扫码授权绑定本机全局站点会话，暂不支持多账号隔离。",
      apiKeyPresets: [
        {
          label: "CodeBuddy API Key",
          apiKeyEnvVar: "CODEBUDDY_API_KEY",
        },
        {
          label: "CodeBuddy Auth Token",
          apiKeyEnvVar: "CODEBUDDY_AUTH_TOKEN",
        },
      ],
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "选择 WorkBuddy 模型或输入模型 ID（留空沿用默认）",
    modelSuggestions: [],
    modelHint: "从本机 CodeBuddy CLI 读取模型，留空沿用 WorkBuddy 默认模型。",
  },
  {
    id: "rt:doubao",
    preset: "doubao",
    name: "Doubao CLI",
    shortName: "豆包工作",
    vendor: "字节跳动",
    region: "china",
    kind: "cli_process",
    command: "doubao",
    description: "字节跳动豆包工作官方终端代理（Doubao CLI），支持非交互任务执行、会话续接与 Keyline 统一记忆同步。",
    installHint: "npm i -g @bytedance/doubao-cli --foreground-scripts",
    packageSpec: { manager: "npm", packageName: "@bytedance/doubao-cli" },
    authSpec: {
      mode: "device_or_qr",
      statusArgs: ["auth", "status"],
      loginArgs: ["login"],
      qrLoginArgs: ["login", "--qr=png"],
      logoutArgs: ["logout"],
      fallbackLogoutArgs: ["auth", "logout"],
      hint: "将自动生成豆包授权二维码或打开授权页，手机扫码确认即可，无需打开终端。",
      terminalCommand: "doubao login",
    },
    usagePageUrl: "https://www.doubao.com/",
    multiSlotSpec: {
      supported: false,
      unsupportedReason: "豆包工作 CLI 扫码授权绑定本机全局状态，暂不支持多账号隔离。",
    },
    supportsResume: true,
    supportsMcp: false,
    modelPlaceholder: "留空沿用本机豆包 CLI 默认模型配置",
    modelSuggestions: [],
    modelHint: "首次使用请先完成豆包扫码授权，模型可通过 doubao 交互终端 /model 切换。",
  },
  {
    id: "rt:trae",
    searchAliases: ["Trea"],
    preset: "trae",
    name: "TRAE CLI",
    shortName: "TRAE",
    vendor: "字节跳动",
    region: "china",
    kind: "acp_local",
    command: "traecli",
    fallbackCommands: ["traex"],
    description: "字节跳动 Trae 终端代理，通过 traecli acp serve 原生支持 ACP 会话与 MCP。",
    installHint: "curl -fsSL https://trae.cn/trae-cli/install.sh | sh -s -- --keep-existing-commands",
    packageSpec: {
      manager: "script",
      scriptUrl: "https://trae.cn/trae-cli/install.sh",
      installFlags: ["--keep-existing-commands"],
    },
    authSpec: {
      mode: "browser_oauth",
      statusArgs: ["login", "status"],
      loginArgs: ["login", "--personal"],
      logoutArgs: ["logout"],
      logoutTerminalCommand: "traecli",
      hint: "在浏览器中登录 TRAE 个人账号，完成后回到 Keyline。",
      terminalCommand: "traecli login --personal",
    },
    usagePageUrl: "https://www.trae.ai/account-setting",
    multiSlotSpec: {
      supported: false,
      unsupportedReason: "Trae CLI 使用本机保存的登录状态，暂不支持多账号隔离。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Trae 默认模型配置",
    modelSuggestions: [],
    modelHint: "通过 traecli acp serve 协议运行并透传 MCP 服务。",
  },
  {
    id: "rt:qoder",
    preset: "qoder",
    name: "Qoder CLI",
    shortName: "Qoder",
    vendor: "阿里巴巴",
    region: "china",
    kind: "acp_local",
    command: "qodercli",
    description: "阿里巴巴 Qoder 终端开发代理，通过 qodercli --acp 原生支持会话续接与按次隔离 MCP 注入。",
    installHint: "npm i -g @qoder-ai/qodercli",
    packageSpec: { manager: "npm", packageName: "@qoder-ai/qodercli" },
    authSpec: {
      mode: "browser_oauth",
      loginArgs: ["login"],
      statusArgs: ["status", "--output", "json"],
      logoutArgs: ["logout"],
      logoutTerminalCommand: "qodercli",
      hint: "在浏览器中登录 Qoder 账号并授权，完成后回到 Keyline。",
      terminalCommand: "qodercli login",
    },
    multiSlotSpec: {
      supported: true,
      apiKeyPresets: [
        {
          label: "Qoder Personal Access Token",
          apiKeyEnvVar: "QODER_PERSONAL_ACCESS_TOKEN",
        },
      ],
      oauthUnsupportedNote: "多个 Qoder 账号可分别配置个人访问令牌环境变量 QODER_PERSONAL_ACCESS_TOKEN。",
    },
    supportsResume: true,
    supportsMcp: true,
    modelPlaceholder: "留空沿用 Qoder 默认模型",
    modelSuggestions: [],
    modelHint: "可用模型取决于 Qoder 账号，留空沿用账号默认模型；指定模型时随启动参数生效，不改写全局配置。",
  },
];

// Keep retired IDs out of discovery, setup and restored provider lists.
export function isRemovedRuntime(provider: { id?: string; preset?: string }): boolean {
  return /^(gemini|cursor|iflow)$/.test(provider.preset ?? "")
    || /^rt:(gemini|cursor|iflow)(:|$)/.test(provider.id ?? "");
}

export const ACTIVE_RUNTIME_CATALOG = RUNTIME_ENGINE_CATALOG.filter(
  entry => entry.id !== KEYLINE_RUNTIME_ID,
);

/** Historical labels are search terms only. Never resolve an existing ID to its successor. */
export function runtimeCatalogMatches(entry: RuntimeCatalogEntry, query: string): boolean {
  return [entry.shortName, entry.name, entry.vendor, entry.command, entry.preset,
    ...(entry.fallbackCommands ?? []), ...(entry.searchAliases ?? [])]
    .join(" ").toLowerCase().includes(query.trim().toLowerCase());
}

/** Shared by the runtime service and settings so they offer the same install channels. */
export function canAutoInstallRuntime(entry: RuntimeCatalogEntry, windows: boolean): boolean {
  // OpenCode 2 distributes standalone binaries on Windows.
  if (windows && entry.preset === "opencode") return false;
  const spec = entry.packageSpec;
  if (!spec) return false;
  if (spec.manager === "npm" || spec.manager === "pypi") return true;
  if (windows) return false;
  return spec.manager === "homebrew"
    || (spec.manager === "script" && Boolean(spec.scriptUrl?.startsWith("https://")));
}

export const RUNTIME_CATALOG_BY_PRESET: ReadonlyMap<string, RuntimeCatalogEntry> = new Map(
  RUNTIME_ENGINE_CATALOG.map((entry) => [entry.preset, entry]),
);

export const FIRST_USE_TOOLS = ["codebuddy", "doubao", "codex", "claude", "agy", "trae"]
  .map(preset => RUNTIME_CATALOG_BY_PRESET.get(preset)!);

export const RUNTIME_CATALOG_BY_ID: ReadonlyMap<string, RuntimeCatalogEntry> = new Map(
  RUNTIME_ENGINE_CATALOG.map((entry) => [entry.id, entry]),
);

export function getRuntimeMultiSlotSpec(
  target?: RuntimeCatalogEntry | Pick<RuntimeProviderRecord, "id" | "preset" | "name" | "command"> | string | null,
): RuntimeMultiSlotSpec {
  if (!target) {
    return { supported: true };
  }
  if (isRemovedRuntime(typeof target === "string" ? { preset: target } : target)) {
    return { supported: false, unsupportedReason: "此工具已下架，请选择当前支持的引擎。" };
  }
  const entry = typeof target === "string"
    ? RUNTIME_CATALOG_BY_PRESET.get(target.trim().toLowerCase())
    : "shortName" in target
      ? target
      : findRuntimeCatalogEntry(target);
  if (entry?.multiSlotSpec) return entry.multiSlotSpec;
  return { supported: true };
}

export function findRuntimeCatalogEntry(provider?: {
  id?: string;
  preset?: string;
  name?: string;
  command?: string;
} | null): RuntimeCatalogEntry | undefined {
  if (!provider || isRemovedRuntime(provider)) return undefined;
  const preset = provider.preset?.trim().toLowerCase();
  if (preset && RUNTIME_CATALOG_BY_PRESET.has(preset)) {
    return RUNTIME_CATALOG_BY_PRESET.get(preset);
  }
  const id = provider.id?.trim().toLowerCase();
  if (id && RUNTIME_CATALOG_BY_ID.has(id)) {
    return RUNTIME_CATALOG_BY_ID.get(id);
  }
  const cmd = (provider.command ?? "").trim().toLowerCase().replace(/\\/g, "/");
  const cmdBase = cmd.split("/").pop()?.replace(/\.(exe|cmd|bat)$/i, "") ?? "";
  if (cmdBase) {
    const byCmd = RUNTIME_ENGINE_CATALOG.find(
      (entry) => entry.command === cmdBase || entry.fallbackCommands?.includes(cmdBase),
    );
    if (byCmd) return byCmd;
  }
  const nameLower = (provider.name ?? "").trim().toLowerCase();
  if (nameLower) {
    return RUNTIME_ENGINE_CATALOG.find(
      (entry) =>
        (entry.preset !== "keyline" && nameLower.includes(entry.preset))
        || nameLower.includes(entry.shortName.toLowerCase())
        || (entry.preset === "dsh" && nameLower.includes("deepseek"))
        || (entry.preset === "agy" && nameLower.includes("antigravity"))
        || (entry.preset === "codebuddy" && nameLower.includes("workbuddy"))
        || (entry.preset === "doubao" && (nameLower.includes("豆包") || nameLower.includes("doubao"))),
    );
  }
  return undefined;
}

/** A vendor preset groups its credential slots; custom and ACP records are configured independently. */
export function runtimeEngineKey(provider: Pick<RuntimeProviderRecord, "id" | "preset" | "name" | "command">): string {
  const preset = (provider.preset ?? findRuntimeCatalogEntry(provider)?.preset)?.toLowerCase();
  return preset && preset !== "custom" && preset !== "acp" ? `preset:${preset}` : `id:${provider.id}`;
}
