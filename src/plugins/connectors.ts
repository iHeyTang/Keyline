import { feishuPlugin } from "./feishu/ConnectionFields";

export const connectorPlugins = [feishuPlugin];
export const connectorLogos: Record<string, string> = Object.fromEntries(connectorPlugins.map(p => [p.platform, p.logo]));
export const connectorPlugin = (platform: string) => connectorPlugins.find(p => p.platform === platform);
