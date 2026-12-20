import { chatFields, accountFields } from "./ProviderFields";
import { onProviderChange, providers } from "./provider-ui";

let chats: ReturnType<typeof chatFields>[] = [];
let accounts: ReturnType<typeof accountFields>[] = [];
onProviderChange(() => {
  chats = [];
  accounts = [];
  for (const entry of providers()) {
    const spec = entry.ui.endpoint;
    if (spec?.account) accounts.push(accountFields(entry,spec));
    else if (spec) chats.push(chatFields(entry,spec));
  }
});
export const connectorPlugin = (platform:string) => chats.find(p=>p.platform===platform);
export const accountPlugin = (platform:string) => accounts.find(p=>p.platform===platform);
